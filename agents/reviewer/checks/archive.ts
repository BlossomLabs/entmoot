import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, lstatSync, mkdirSync, openSync, type WriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Parser } from 'tar';

export const DEFAULT_MAX_UNPACKED_BYTES = 2 * 1024 ** 3;
/** Upper bound on files in an unpacked image (real base layers have tens of thousands). */
export const MAX_UNPACKED_FILES = 1_000_000;
const TOOL_TIMEOUT_MS = 10 * 60 * 1000;
/** Every tar entry costs at least its header against the budget, so empty-file floods are bounded too. */
const ENTRY_COST = 512;

export class BudgetError extends Error {}

/** Shared cap on bytes written while unpacking one archive (compressed bombs included). */
export class Budget {
  readonly max: number;
  used = 0;
  constructor(max: number) {
    this.max = max;
  }
  take(n: number) {
    this.used += n;
    if (this.used > this.max) throw new BudgetError(`unpacked size exceeds ${this.max} bytes`);
  }
}

const counter = (b: Budget) =>
  new Transform({
    transform(chunk, _enc, cb) {
      try {
        b.take(chunk.length);
        cb(null, chunk);
      } catch (e: any) {
        cb(e);
      }
    },
  });

/** `signal` kills the decompressor when it aborts. */
export type Decompress = (src: string, dest: string, budget: Budget, signal?: AbortSignal) => Promise<void>;

/** `xz -dc` with an argument array; nothing from the archive reaches a shell. Bounded in memory and time. */
export const decompressXzWithBinary: Decompress = async (src, dest, budget, signal) => {
  const child = spawn('xz', ['-dc', '--memlimit-decompress=512MiB', '--', src], { stdio: ['ignore', 'pipe', 'ignore'], timeout: TOOL_TIMEOUT_MS, signal });
  const exited = new Promise<void>((ok, fail) => {
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? ok() : fail(new Error(`xz exited with code ${code}`))));
  });
  exited.catch(() => {}); // surfaced through Promise.all below; avoids an unhandled rejection if the pipeline fails first
  try {
    await Promise.all([pipeline(child.stdout, counter(budget), createWriteStream(dest)), exited]);
  } finally {
    child.kill();
  }
};

/** Returns a path to a plain tar for `archive`, decompressing into `dest` when needed. */
export async function toPlainTar(archive: string, dest: string, budget: Budget, xz: Decompress, signal?: AbortSignal): Promise<string> {
  if (/\.(tar\.xz|txz)$/i.test(archive)) {
    await xz(archive, dest, budget, signal);
    return dest;
  }
  if (/\.(tar\.gz|tgz)$/i.test(archive)) {
    await gunzipTo(archive, dest, budget, signal);
    return dest;
  }
  return archive;
}

export type Sniffed = 'tar' | 'gzip' | 'unsupported' | 'other';

/** What a file is, from its first bytes. `unsupported` is a compression format this tool cannot open (zstd, xz, bzip2). */
export async function sniff(path: string): Promise<Sniffed> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, 512, 0);
    const starts = (...b: number[]) => bytesRead >= b.length && b.every((x, i) => buf[i] === x);
    if (starts(0x1f, 0x8b)) return 'gzip';
    if (starts(0x28, 0xb5, 0x2f, 0xfd) || starts(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00) || starts(0x42, 0x5a, 0x68)) return 'unsupported';
    if (bytesRead >= 262 && buf.subarray(257, 262).toString() === 'ustar') return 'tar';
    return 'other';
  } finally {
    await fh.close();
  }
}

export async function gunzipTo(src: string, dest: string, budget: Budget, signal?: AbortSignal): Promise<void> {
  await pipeline(createReadStream(src), createGunzip(), counter(budget), createWriteStream(dest), signal ? { signal } : {});
}

export type UnpackResult = {
  /** Entry names that tried to leave the destination. Not unpacked. */
  escapes: string[];
  /** Entries not unpacked because they conflict with something already unpacked (file vs directory). */
  conflicts: string[];
  /** Unpacked files (relative, `/`-separated) whose tar mode has an execute bit. Files are written without it. */
  executables: Set<string>;
};

/**
 * Writes the regular files of a tar under `dest`. Symlinks, hardlinks, devices and directories are never
 * created, so no later entry can be redirected through one. Entries are handled synchronously as the parser
 * emits them; every write stream has its handlers attached at creation, and all of them are closed before this
 * returns or throws, so the caller can safely delete `dest`.
 */
export async function unpackTar(tarPath: string, dest: string, budget: Budget, signal?: AbortSignal): Promise<UnpackResult> {
  signal?.throwIfAborted();
  const root = resolve(dest);
  mkdirSync(root, { recursive: true });
  const result: UnpackResult = { escapes: [], conflicts: [], executables: new Set() };
  const open = new Set<WriteStream>();
  const closed: Promise<void>[] = [];
  const written = new Set<string>();
  let failure: Error | undefined;
  let entries = 0;
  let stop: () => void = () => {};
  const stopped = new Promise<void>((ok) => (stop = ok));
  const input = createReadStream(tarPath);
  const parser = new Parser({});

  const fail = (e: unknown) => {
    failure ??= e instanceof Error ? e : new Error(String(e));
    input.destroy();
    for (const ws of open) ws.destroy();
    stop();
  };

  // an abort destroys the input and every write stream, like a failure; all streams are still closed before returning
  const onAbort = () => fail(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  parser.on('error', fail);
  parser.on('warn', (_code: string, message: string) => fail(new Error(`malformed tar: ${message}`)));
  parser.on('end', stop);
  input.on('error', fail);
  parser.on('entry', (entry) => {
    if (failure) return void entry.resume();
    try {
      budget.take(ENTRY_COST);
      if (++entries > MAX_UNPACKED_FILES) throw new Error(`more than ${MAX_UNPACKED_FILES} entries`);
      const target = resolve(root, entry.path);
      if (target !== root && !target.startsWith(root + sep)) {
        result.escapes.push(entry.path);
        return void entry.resume();
      }
      if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'ContiguousFile') return void entry.resume();
      if (target === root) {
        result.conflicts.push(entry.path);
        return void entry.resume();
      }
      if (written.has(target)) {
        result.conflicts.push(entry.path);
        return void entry.resume();
      }
      budget.take(entry.size);
      let fd: number;
      try {
        mkdirSync(dirname(target), { recursive: true }); // throws when a parent is a file
        const st = lstatOrUndefined(target);
        if (st && !st.isFile()) throw new Error('target is not a regular file');
        fd = openSync(target, 'w');
      } catch {
        result.conflicts.push(entry.path);
        return void entry.resume();
      }
      written.add(target);
      if ((entry.mode ?? 0) & 0o111) result.executables.add(relative(root, target).split(sep).join('/'));
      // Create the file now (not when the stream opens) so a later entry sees it and conflicts instead of racing.
      const ws = createWriteStream(target, { fd });
      open.add(ws);
      closed.push(
        new Promise<void>((ok) => {
          ws.on('error', fail);
          ws.on('close', () => {
            open.delete(ws);
            ok();
          });
        }),
      );
      entry.on('error', fail);
      entry.pipe(ws);
    } catch (e) {
      fail(e);
      entry.resume();
    }
  });
  input.pipe(parser as any);
  try {
    await stopped;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  input.destroy();
  await Promise.all(closed);
  if (failure) throw failure;
  return result;
}

function lstatOrUndefined(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

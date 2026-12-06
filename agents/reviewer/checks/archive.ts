import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Parser } from 'tar';

export const DEFAULT_MAX_UNPACKED_BYTES = 2 * 1024 ** 3;

export class BudgetError extends Error {}

/** Shared cap on bytes written while unpacking one archive (compressed bombs included). */
export class Budget {
  used = 0;
  constructor(readonly max: number) {}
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

export type Decompress = (src: string, dest: string, budget: Budget) => Promise<void>;

/** `xz -dc` with an argument array; nothing from the archive reaches a shell. */
export const decompressXzWithBinary: Decompress = async (src, dest, budget) => {
  const child = spawn('xz', ['-dc', '--', src], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<void>((ok, fail) => {
    child.on('error', fail);
    child.on('close', (code) => (code === 0 || child.killed ? ok() : fail(new Error(`xz exited with code ${code}`))));
  });
  try {
    await Promise.all([pipeline(child.stdout, counter(budget), createWriteStream(dest)), exited]);
  } finally {
    child.kill();
  }
};

/** Returns a path to a plain tar for `archive`, decompressing into `dest` when needed. */
export async function toPlainTar(archive: string, dest: string, budget: Budget, xz: Decompress): Promise<string> {
  if (/\.(tar\.xz|txz)$/i.test(archive)) {
    await xz(archive, dest, budget);
    return dest;
  }
  if (/\.(tar\.gz|tgz)$/i.test(archive)) {
    await pipeline(createReadStream(archive), createGunzip(), counter(budget), createWriteStream(dest));
    return dest;
  }
  return archive;
}

/** What a file is, from its first bytes: `tar` (ustar magic), `gzip` or `other`. */
export async function sniff(path: string): Promise<'tar' | 'gzip' | 'other'> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, 512, 0);
    if (bytesRead >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return 'gzip';
    if (bytesRead >= 262 && buf.subarray(257, 262).toString() === 'ustar') return 'tar';
    return 'other';
  } finally {
    await fh.close();
  }
}

export async function gunzipTo(src: string, dest: string, budget: Budget): Promise<void> {
  await pipeline(createReadStream(src), createGunzip(), counter(budget), createWriteStream(dest));
}

/**
 * Writes the regular files of a tar under `dest`. Symlinks, devices and directories are never created, so a
 * later entry cannot be redirected through one. Returns the entry names that tried to leave `dest`.
 */
export async function unpackTar(tarPath: string, dest: string, budget: Budget): Promise<string[]> {
  const root = resolve(dest);
  await mkdir(root, { recursive: true });
  const escapes: string[] = [];
  const writes: Promise<void>[] = [];
  const parser = new Parser({});
  parser.on('entry', (entry) => {
    const target = resolve(root, entry.path);
    if (target !== root && !target.startsWith(root + sep)) {
      escapes.push(entry.path);
      entry.resume();
      return;
    }
    if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'ContiguousFile') {
      entry.resume();
      return;
    }
    try {
      budget.take(entry.size);
    } catch (e) {
      parser.emit('error', e);
      return;
    }
    writes.push(mkdir(dirname(target), { recursive: true }).then(() => pipeline(entry, createWriteStream(target))));
  });
  const done = new Promise<void>((ok, fail) => {
    parser.on('end', ok);
    parser.on('error', fail);
    parser.on('warn', (_code: string, message: string) => fail(new Error(message)));
  });
  const input = createReadStream(tarPath);
  input.on('error', (e) => parser.emit('error', e));
  input.pipe(parser as any);
  await done;
  await Promise.all(writes);
  return escapes;
}

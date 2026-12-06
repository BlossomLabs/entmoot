// Release files from IPFS, CID-checked in the browser. The gateway is not trusted: every block is hashed
// against the CID it was asked for before a byte of it is used, and a file is assembled only from blocks
// reached from the CID we start at (the release directory's CID comes from the verified contenthash).
//
// Why not @helia/verified-fetch: Helia keeps every block it fetches in its blockstore (in memory by default),
// so a 100–200 MB image would be held whole, and it brings a large dependency tree. This file uses the
// trustless-gateway formats directly (IPIP-402) with libraries the repo already has:
//   - single blocks: `?format=raw` (directory listings, file roots), hashed before decoding;
//   - files: `?format=car&dag-scope=entity` read as a stream in DFS order. Each block must be the next one the
//     walk expects; it is hashed, its data handed on and dropped. A gateway that omits duplicate blocks
//     (dups=n) is covered by fetching an omitted block again as a raw block. Nothing is buffered beyond the
//     block being checked, and the consumer's backpressure reaches the network read.
import { CarBlockIterator } from '@ipld/car/iterator';
import * as dagPB from '@ipld/dag-pb';
import { UnixFS } from 'ipfs-unixfs';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';

export const DEFAULT_GATEWAY = 'https://gateway.ipfs.dappnode.io';

export class IpfsError extends Error {
  override name = 'IpfsError';
}

export type IpfsOptions = { gateway?: string; fetch?: typeof fetch; signal?: AbortSignal };
export type DownloadOptions = Omit<IpfsOptions, 'signal'> & {
  /** Where the bytes go. Default: a file the user picks (File System Access API), else a Blob download. */
  sink?: WritableStream<Uint8Array>;
};

export type ReleaseFile = { name: string; size: number; cid: string };

/** The `dappnode_package.json` fields the app shows (spec §10). Missing or malformed fields are omitted. */
export type DappnodeManifest = {
  shortDescription?: string;
  description?: string;
  categories?: string[];
  links?: Record<string, string>;
  upstreamVersion?: string;
  upstream?: { repo?: string; version: string }[];
  author?: string;
  license?: string;
};

export const MANIFEST_FILE = 'dappnode_package.json';
const MAX_MANIFEST_BYTES = 512 * 1024;
/** Real releases are a few image archives of ~100–200 MB each. */
const MAX_FILE_BYTES = 2 * 1024 ** 3;
/** Larger than any block a gateway serves (bitswap's limit is 2 MiB). */
const MAX_BLOCK_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 200;
const MAX_DEPTH = 8;
/** CAR header: one or two root CIDs; anything near this is not a gateway's answer for one file. */
const MAX_CAR_HEADER_BYTES = 64 * 1024;
/** CAR section: a block plus its CID and length prefix. */
const MAX_CAR_SECTION_BYTES = MAX_BLOCK_BYTES + 256;
/**
 * Blocks one file walk may take: about one per KiB of the verified file size, plus slack for the tree's inner
 * nodes. Bounds DAGs that repeat a subtree with little or no data in it.
 */
const maxBlocks = (fileSize: number) => Math.floor(fileSize / 1024) + 1024;
const BLOCK_TIMEOUT_MS = 30_000;
const PARALLEL = 6;

const SHA2_256 = 0x12;
const IDENTITY = 0x00;
const DAG_PB = 0x70;
const RAW = 0x55;

const SAFE_NAME = /^[^/\\\0]{1,255}$/;
/** Control characters, and bidi overrides and isolates (which can make "gpj.exe" read as "exe.jpg"). */
const UNSAFE_CHARS = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;
const safeName = (n: string) => SAFE_NAME.test(n) && !UNSAFE_CHARS.test(n) && n !== '.' && n !== '..';

type Block = { cid: CID; bytes: Uint8Array };

const base = (o: { gateway?: string }) => (o.gateway ?? DEFAULT_GATEWAY).replace(/\/+$/, '');
const doFetch = (o: { fetch?: typeof fetch }) => o.fetch ?? globalThis.fetch.bind(globalThis);
const mhKey = (cid: CID) => cid.multihash.bytes.join(',');
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

function parseCid(cid: string): CID {
  try {
    return CID.parse(cid);
  } catch {
    throw new IpfsError(`not a CID: ${cid.slice(0, 100)}`);
  }
}

/** Throws unless `bytes` hash to `cid` (sha2-256 or identity; anything else is refused). */
async function verify(cid: CID, bytes: Uint8Array): Promise<void> {
  const { code, digest } = cid.multihash;
  let ok: boolean;
  if (code === SHA2_256) ok = equal((await sha256.digest(bytes)).digest, digest);
  else if (code === IDENTITY) ok = equal(bytes, digest);
  else throw new IpfsError(`block ${cid} uses an unsupported hash function 0x${code.toString(16)}`);
  if (!ok) throw new IpfsError(`block ${cid} does not match its CID`);
}

/** Reads a response body, refusing more than `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) throw new IpfsError('empty gateway response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new IpfsError(`gateway response over ${max} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const timeout = (signal?: AbortSignal) => {
  const t = AbortSignal.timeout(BLOCK_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, t]) : t;
};

/** One block by CID, verified. */
async function fetchBlock(cid: CID, o: IpfsOptions): Promise<Uint8Array> {
  if (cid.multihash.code === IDENTITY) return cid.multihash.digest;
  const res = await doFetch(o)(`${base(o)}/ipfs/${cid.toString()}?format=raw`, {
    headers: { accept: 'application/vnd.ipld.raw' },
    signal: timeout(o.signal),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new IpfsError(`gateway answered HTTP ${res.status} for block ${cid}`);
  }
  const bytes = await readCapped(res, MAX_BLOCK_BYTES);
  await verify(cid, bytes);
  return bytes;
}

/** Decodes a verified dag-pb block as UnixFS. */
function unixfs(cid: CID, bytes: Uint8Array): { node: dagPB.PBNode; fs: UnixFS } {
  try {
    const node = dagPB.decode(bytes);
    return { node, fs: UnixFS.unmarshal(node.Data ?? new Uint8Array()) };
  } catch {
    throw new IpfsError(`block ${cid} is not UnixFS`);
  }
}

/** The entries of the (non-sharded) UnixFS directory at `dir`. */
async function listDirectory(dir: CID, o: IpfsOptions): Promise<{ name: string; cid: CID }[]> {
  if (dir.code !== DAG_PB) throw new IpfsError(`${dir} is not a UnixFS directory`);
  const { node, fs } = unixfs(dir, await fetchBlock(dir, o));
  if (fs.type === 'hamt-sharded-directory') throw new IpfsError(`${dir} is a sharded directory, which releases never are`);
  if (fs.type !== 'directory') throw new IpfsError(`${dir} is a UnixFS ${fs.type}, not a directory`);
  if (node.Links.length > MAX_ENTRIES) throw new IpfsError(`${dir} has more than ${MAX_ENTRIES} entries`);
  return node.Links.map((l) => {
    const name = l.Name ?? '';
    if (!safeName(name)) throw new IpfsError(`${dir} has an entry with an unsafe name`);
    return { name, cid: CID.asCID(l.Hash) ?? CID.decode(l.Hash.bytes) };
  });
}

/** Runs `f` over `items`, `limit` at a time, in order. */
async function mapLimit<T, R>(items: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await f(items[k]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * The files of the release directory `cid` (subdirectories are left out), by name. Sizes are the UnixFS file
 * sizes from each file's verified root block.
 */
export async function releaseFiles(cid: string, o: IpfsOptions = {}): Promise<ReleaseFile[]> {
  const entries = await listDirectory(parseCid(cid), o);
  const sized = await mapLimit(entries, PARALLEL, async (e) => {
    if (e.cid.code === RAW) return { name: e.name, size: (await fetchBlock(e.cid, o)).length, cid: e.cid.toString() };
    if (e.cid.code !== DAG_PB) throw new IpfsError(`entry ${e.name} has an unsupported codec`);
    const { fs } = unixfs(e.cid, await fetchBlock(e.cid, o));
    if (fs.type === 'directory' || fs.type === 'hamt-sharded-directory') return undefined;
    if (fs.type !== 'file' && fs.type !== 'raw') throw new IpfsError(`entry ${e.name} is a UnixFS ${fs.type}`);
    return { name: e.name, size: Number(fs.fileSize()), cid: e.cid.toString() };
  });
  return sized.filter((f): f is ReleaseFile => f !== undefined).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function* bodyChunks(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Uint8Array> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

/**
 * The bytes of the UnixFS file `root`, streamed from a CAR in DFS order and checked block by block. Yields
 * each block's data with the file's verified UnixFS size. Throws IpfsError on a missing, out-of-place or
 * mismatched block, a hostile DAG, or a file over `maxBytes`.
 */
async function* verifiedFile(root: CID, maxBytes: number, o: IpfsOptions): AsyncGenerator<{ chunk: Uint8Array; total: number }> {
  o.signal?.throwIfAborted();
  const res = await doFetch(o)(`${base(o)}/ipfs/${root.toString()}?format=car&dag-scope=entity`, {
    headers: { accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=y' },
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new IpfsError(`gateway answered HTTP ${res.status} for ${root}`);
  }
  const reader = res.body.getReader();
  try {
    // the size caps make the CAR reader refuse an oversized header or section before buffering it
    const car = await CarBlockIterator.fromIterable(bodyChunks(reader), {
      maxAllowedHeaderSize: MAX_CAR_HEADER_BYTES,
      maxAllowedSectionSize: MAX_CAR_SECTION_BYTES,
    });
    const blocks = car[Symbol.asyncIterator]();
    let held: Block | undefined;
    const seen = new Set<string>();

    /** The block the walk expects next: the CAR's next block, or a raw re-fetch of a duplicate the CAR omitted. */
    const take = async (cid: CID): Promise<Uint8Array> => {
      if (cid.multihash.code === IDENTITY) return cid.multihash.digest;
      let b = held;
      held = undefined;
      if (!b) {
        const r = await blocks.next();
        b = r.done ? undefined : (r.value as unknown as Block);
      }
      if (b && equal(b.cid.multihash.bytes, cid.multihash.bytes)) {
        if (b.bytes.length > MAX_BLOCK_BYTES) throw new IpfsError(`block ${cid} is over ${MAX_BLOCK_BYTES} bytes`);
        await verify(cid, b.bytes);
        seen.add(mhKey(cid));
        return b.bytes;
      }
      held = b;
      if (!seen.has(mhKey(cid)))
        throw new IpfsError(b ? `gateway sent block ${b.cid} where ${cid} was expected` : `block ${cid} is missing from the gateway response`);
      return fetchBlock(cid, o);
    };

    const stack: { cid: CID; depth: number }[] = [{ cid: root, depth: 0 }];
    let total = -1;
    let sent = 0;
    let walked = 0;
    while (stack.length > 0) {
      o.signal?.throwIfAborted();
      const { cid, depth } = stack.pop()!;
      // the root sets the cap; before it is read, only the root itself is walked
      if (++walked > 1 && walked > maxBlocks(total)) throw new IpfsError(`file DAG has more than ${maxBlocks(total)} blocks for its size`);
      const bytes = await take(cid);
      let data: Uint8Array | undefined;
      if (cid.code === RAW) {
        data = bytes;
        if (depth === 0) total = bytes.length;
      } else if (cid.code === DAG_PB) {
        const { node, fs } = unixfs(cid, bytes);
        if (fs.type !== 'file' && fs.type !== 'raw') throw new IpfsError(`block ${cid} is a UnixFS ${fs.type}, not file data`);
        if (depth === 0) total = Number(fs.fileSize());
        if (node.Links.length > 0 && depth >= MAX_DEPTH) throw new IpfsError(`file DAG nested deeper than ${MAX_DEPTH}`);
        for (let i = node.Links.length - 1; i >= 0; i--) {
          const h = node.Links[i].Hash;
          stack.push({ cid: CID.asCID(h) ?? CID.decode(h.bytes), depth: depth + 1 });
        }
        data = fs.data;
      } else {
        throw new IpfsError(`block ${cid} has an unsupported codec 0x${cid.code.toString(16)}`);
      }
      if (total > maxBytes) throw new IpfsError(`file is over ${maxBytes} bytes`);
      if (data && data.length > 0) {
        sent += data.length;
        if (sent > total) throw new IpfsError('file data is larger than its UnixFS size');
        yield { chunk: data, total };
      }
    }
    if (sent !== total) throw new IpfsError('file data does not match its UnixFS size');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
function text(v: unknown, max: number, singleLine = true): string | undefined {
  if (typeof v !== 'string') return undefined;
  let s = v.replace(CONTROL, '');
  if (singleLine) s = s.replace(/[\n\t]/g, ' ');
  s = s.trim().slice(0, max).trim();
  return s.length > 0 ? s : undefined;
}
function httpUrl(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 2048) return undefined;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The allow-listed fields of a `dappnode_package.json`. Untrusted input: only the fields of DappnodeManifest
 * are read, each type-checked and length-capped; links must be http(s) URLs. Throws if it is not a JSON object.
 */
export function parseManifest(bytes: Uint8Array): DappnodeManifest {
  let m: unknown;
  try {
    m = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new IpfsError(`${MANIFEST_FILE} is not JSON`);
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new IpfsError(`${MANIFEST_FILE} is not a JSON object`);
  const r = m as Record<string, unknown>;
  const out: DappnodeManifest = {};

  const shortDescription = text(r.shortDescription, 300);
  if (shortDescription) out.shortDescription = shortDescription;
  const description = text(r.description, 10_000, false);
  if (description) out.description = description;
  if (Array.isArray(r.categories)) {
    // an over-long "category" is dropped, not cut
    const categories = r.categories
      .map((c) => (typeof c === 'string' && c.trim().length <= 50 ? text(c, 50) : undefined))
      .filter((c, i, all): c is string => c !== undefined && all.indexOf(c) === i)
      .slice(0, 10);
    if (categories.length > 0) out.categories = categories;
  }
  if (r.links && typeof r.links === 'object' && !Array.isArray(r.links)) {
    const links = Object.entries(r.links as Record<string, unknown>)
      .filter(([k]) => /^[A-Za-z0-9 _.-]{1,40}$/.test(k))
      .map(([k, v]) => [k, httpUrl(v)] as const)
      .filter((e): e is readonly [string, string] => e[1] !== undefined)
      .slice(0, 20);
    // fromEntries defines own properties, so a "__proto__" key cannot reach the prototype
    if (links.length > 0) out.links = Object.fromEntries(links);
  }
  const upstreamVersion = text(r.upstreamVersion, 100);
  if (upstreamVersion) out.upstreamVersion = upstreamVersion;
  if (Array.isArray(r.upstream)) {
    const upstream = r.upstream
      .filter((u): u is Record<string, unknown> => !!u && typeof u === 'object' && !Array.isArray(u))
      .map((u) => ({ repo: text(u.repo, 200), version: text(u.version, 100) }))
      .filter((u): u is { repo: string | undefined; version: string } => u.version !== undefined)
      .slice(0, 10)
      .map((u) => (u.repo ? { repo: u.repo, version: u.version } : { version: u.version }));
    if (upstream.length > 0) out.upstream = upstream;
  }
  const author = text(r.author, 300);
  if (author) out.author = author;
  const license = text(r.license, 100);
  if (license) out.license = license;
  return out;
}

/** The release's `dappnode_package.json`, CID-checked and parsed with parseManifest. */
export async function releaseManifest(cid: string, o: IpfsOptions = {}): Promise<DappnodeManifest> {
  const entry = (await listDirectory(parseCid(cid), o)).find((e) => e.name === MANIFEST_FILE);
  if (!entry) throw new IpfsError(`the release has no ${MANIFEST_FILE}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const { chunk } of verifiedFile(entry.cid, MAX_MANIFEST_BYTES, { ...o, signal: timeout(o.signal) })) {
    chunks.push(chunk);
    size += chunk.length;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return parseManifest(bytes);
}

/**
 * A Blob download for browsers without the File System Access API. Each chunk is appended to a Blob, so the
 * page never holds the chunks itself; the browser keeps Blob data in its blob storage (on disk for large
 * blobs in Chromium; Firefox and Safari may keep it in memory, which is why the CLI is recommended for
 * images). The download starts only after the whole file is verified.
 */
function blobDownload(name: string): WritableStream<Uint8Array> {
  let blob = new Blob([]);
  return new WritableStream<Uint8Array>({
    write(chunk) {
      blob = new Blob([blob, chunk as Uint8Array<ArrayBuffer>]);
    },
    close() {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.rel = 'noopener';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    abort() {
      blob = new Blob([]);
    },
  });
}

type SavePicker = (o: { suggestedName: string }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;

/** A file the user picks (aborting the writable discards it), else a Blob download. */
async function saveTarget(name: string): Promise<WritableStream<Uint8Array>> {
  const picker = (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (typeof picker === 'function') return (await picker({ suggestedName: name })).createWritable();
  return blobDownload(name);
}

/**
 * Downloads the file `cid` (a CID from releaseFiles) as `name`, streamed and CID-checked block by block, with
 * `onProgress(bytesDone, totalBytes)` after each block. Call it from the click handler: the save picker needs
 * the user's gesture and is opened before anything else is awaited. The sink is closed only after the whole
 * file is verified; on any failure or abort it is aborted (a picked file is discarded) and the promise rejects
 * (with `signal.reason` once aborted).
 */
export async function downloadFile(
  cid: string,
  name: string,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
  opts: DownloadOptions = {},
): Promise<void> {
  signal.throwIfAborted();
  if (!safeName(name)) throw new IpfsError('unsafe file name');
  const root = parseCid(cid);
  const sink = opts.sink ?? (await saveTarget(name));
  const writer = sink.getWriter();
  let done = 0;
  try {
    for await (const { chunk, total } of verifiedFile(root, MAX_FILE_BYTES, { ...opts, signal })) {
      await writer.ready;
      await writer.write(chunk);
      done += chunk.length;
      onProgress(done, total);
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    await writer.close();
  } catch (e) {
    await writer.abort(e).catch(() => {});
    throw signal.aborted ? signal.reason : e;
  }
}

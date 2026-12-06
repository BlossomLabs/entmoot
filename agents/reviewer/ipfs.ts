// Fetches a release from an IPFS trustless gateway as a CAR and verifies every block against its CID before
// any byte is used, so the gateway does not have to be trusted. Download size, block count, unpacked size and
// entry count (files and directories) are capped.
import { createReadStream, createWriteStream } from 'node:fs';
import { type FileHandle, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CarIndexer } from '@ipld/car/indexer';
import { exporter } from 'ipfs-unixfs-exporter';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { type Hex, bytesToHex, hexToBytes } from 'viem';
import { Budget } from './checks/archive.ts';

export const DEFAULT_GATEWAY = 'https://gateway.ipfs.dappnode.io';
/** Real releases are a few image archives of ~100–200 MB each. */
export const DEFAULT_MAX_BYTES = 1024 ** 3;
/** Files and directories together. */
export const DEFAULT_MAX_FILES = 200;
/** Blocks in one CAR (1 GiB of 256 KiB chunks is ~4,000). Bounds the in-memory block index. */
export const DEFAULT_MAX_BLOCKS = 100_000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_DEPTH = 8;
const SHA2_256 = 0x12;
const IDENTITY = 0x00;
const DAG_PB = 0x70;

export type IpfsOptions = {
  /** Trustless gateway base URL (must serve `?format=car`). */
  gateway: string;
  /** Cap on downloaded CAR bytes and, separately, on unpacked file bytes. */
  maxBytes?: number;
  /** Cap on entries (files and directories). */
  maxFiles?: number;
  /** Cap on blocks in the CAR; block reads during a walk are capped at twice this. */
  maxBlocks?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Aborts the download and the walk (the job's deadline). */
  signal?: AbortSignal;
};

export class IpfsError extends Error {}

/** CID of a raw ENSIP-7 IPFS contenthash (`0xe301` + CID bytes). */
export function contenthashToCid(contenthash: Hex): CID {
  const b = hexToBytes(contenthash);
  if (b[0] !== 0xe3 || b[1] !== 0x01) throw new IpfsError('not an IPFS contenthash');
  return CID.decode(b.subarray(2));
}

/** CID of a release contenthash when it decodes to a sha2-256 dag-pb CID (a UnixFS directory can be nothing else). */
export function releaseCid(contenthash: Hex): CID | undefined {
  try {
    const cid = contenthashToCid(contenthash);
    return cid.code === DAG_PB && cid.multihash.code === SHA2_256 ? cid : undefined;
  } catch {
    return undefined;
  }
}

/** Downloads `/ipfs/<cid>[/<path>]` as a CAR into `file`, aborting past `maxBytes`. */
async function downloadCar(cid: CID, path: string, file: string, o: IpfsOptions, scope: 'all' | 'entity'): Promise<boolean> {
  const base = o.gateway.replace(/\/+$/, '');
  const url = `${base}/ipfs/${cid.toString()}${path ? '/' + path.split('/').map(encodeURIComponent).join('/') : ''}?format=car&dag-scope=${scope}`;
  const res = await (o.fetch ?? fetch)(url, {
    headers: { accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=n' },
    signal: o.signal ? AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS), o.signal]) : AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (res.status === 404) return false;
  if (!res.ok || !res.body) throw new IpfsError(`gateway answered HTTP ${res.status}`);
  const budget = new Budget(o.maxBytes ?? DEFAULT_MAX_BYTES);
  const counter = new Transform({
    transform(chunk, _e, cb) {
      try {
        budget.take(chunk.length);
        cb(null, chunk);
      } catch {
        cb(new IpfsError(`download exceeds ${budget.max} bytes`));
      }
    },
  });
  await pipeline(res.body as any, counter, createWriteStream(file));
  return true;
}

type Index = Map<string, { offset: number; length: number }>;
/** Index key: the multihash, so CIDv0 and CIDv1 of the same dag-pb block find the same bytes. */
const mhKey = (cid: CID) => bytesToHex(cid.multihash.bytes);

/** Streams the CAR once to index its blocks, refusing more than `maxBlocks` before the index can grow further. */
async function indexCar(file: string, maxBlocks: number): Promise<Index> {
  const indexer = await CarIndexer.fromIterable(createReadStream(file));
  const index: Index = new Map();
  let n = 0;
  for await (const b of indexer) {
    if (++n > maxBlocks) throw new IpfsError(`CAR has more than ${maxBlocks} blocks`);
    index.set(mhKey(b.cid as any), { offset: b.blockOffset, length: b.blockLength });
  }
  return index;
}

/** A read-only blockstore over an indexed CAR that hands out a block only after hashing it against its CID. */
function verifiedBlocks(fh: FileHandle, index: Index, maxReads: number) {
  let reads = 0;
  return {
    async *get(cid: CID) {
      if (++reads > maxReads) throw new IpfsError(`walk read more than ${maxReads} blocks`);
      const at = index.get(mhKey(cid));
      if (!at) throw new IpfsError(`block ${cid} is missing from the gateway response`);
      const bytes = new Uint8Array(at.length);
      await fh.read(bytes, 0, at.length, at.offset);
      const { code, digest } = cid.multihash;
      let ok: boolean;
      if (code === SHA2_256) ok = equal((await sha256.digest(bytes)).digest, digest);
      else if (code === IDENTITY) ok = equal(bytes, digest);
      else throw new IpfsError(`block ${cid} uses an unsupported hash function 0x${code.toString(16)}`);
      if (!ok) throw new IpfsError(`block ${cid} does not match its CID`);
      yield bytes;
    },
  };
}
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

const SAFE_NAME = /^[^/\\\0]{1,255}$/;

async function withCar<T>(cid: CID, path: string, o: IpfsOptions, scope: 'all' | 'entity', f: (bs: ReturnType<typeof verifiedBlocks>) => Promise<T>): Promise<T | undefined> {
  const work = await mkdtemp(join(tmpdir(), 'review-car-'));
  try {
    const car = join(work, 'release.car');
    if (!(await downloadCar(cid, path, car, o, scope))) return undefined;
    const maxBlocks = o.maxBlocks ?? DEFAULT_MAX_BLOCKS;
    const index = await indexCar(car, maxBlocks);
    const fh = await open(car, 'r');
    try {
      return await f(verifiedBlocks(fh, index, 2 * maxBlocks));
    } finally {
      await fh.close();
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Writes the release directory `contenthash` points at into `dest` (which must be empty or absent). Every file
 * is assembled from verified blocks only. Throws on a missing or mismatched block, an unsafe entry name, or a cap.
 */
export async function fetchRelease(contenthash: Hex, dest: string, o: IpfsOptions): Promise<{ files: string[] }> {
  const cid = contenthashToCid(contenthash);
  const maxFiles = o.maxFiles ?? DEFAULT_MAX_FILES;
  const unpacked = new Budget(o.maxBytes ?? DEFAULT_MAX_BYTES);
  const files: string[] = [];
  let entries = 0;
  const seenDirs = new Set<string>();
  const out = await withCar(cid, '', o, 'all', async (bs) => {
    const root = await exporter(cid as any, bs as any);
    if (root.type !== 'directory') throw new IpfsError('release root is not a directory');
    seenDirs.add(mhKey(root.cid as any));
    await mkdir(dest, { recursive: true });
    const walk = async (dir: any, rel: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH) throw new IpfsError(`directories nested deeper than ${MAX_DEPTH}`);
      for await (const e of dir.entries()) {
        o.signal?.throwIfAborted();
        if (!SAFE_NAME.test(e.name) || e.name === '.' || e.name === '..') throw new IpfsError(`unsafe entry name ${JSON.stringify(e.name.slice(0, 80))}`);
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (++entries > maxFiles) throw new IpfsError(`more than ${maxFiles} entries`);
        const child = await exporter(e.cid, bs as any);
        if (child.type === 'directory') {
          // a DAG can link one directory under many names: each extra copy would be walked and written again
          if (seenDirs.has(mhKey(child.cid as any))) throw new IpfsError(`directory ${path} repeated in the release`);
          seenDirs.add(mhKey(child.cid as any));
          await mkdir(join(dest, path));
          await walk(child, path, depth + 1);
        } else if (child.type === 'file' || child.type === 'raw' || child.type === 'identity') {
          files.push(path);
          const fh = await open(join(dest, path), 'wx'); // a duplicate link name cannot overwrite an earlier file
          try {
            for await (const chunk of child.content()) {
              try {
                unpacked.take(chunk.length);
              } catch {
                throw new IpfsError(`release size exceeds ${unpacked.max} bytes`);
              }
              await fh.write(chunk);
            }
          } finally {
            await fh.close();
          }
        } else throw new IpfsError(`unsupported entry ${path}`);
      }
    };
    await walk(root, '', 0);
    return { files: files.sort() };
  });
  if (!out) throw new IpfsError('release not found on the gateway');
  return out;
}

/** Text of one file of a release (verified like `fetchRelease`), or undefined when the release has no such file. */
export async function fetchFile(contenthash: Hex, path: string, o: IpfsOptions): Promise<string | undefined> {
  const cid = contenthashToCid(contenthash);
  return withCar(cid, path, o, 'entity', async (bs) => {
    let entry: any;
    try {
      entry = await exporter(`${cid.toString()}/${path}`, bs as any);
    } catch (e: any) {
      if (e?.name === 'NotFoundError' || e?.code === 'ERR_NOT_FOUND') return undefined;
      throw e;
    }
    if (entry.type !== 'file' && entry.type !== 'raw' && entry.type !== 'identity') return undefined;
    const budget = new Budget(o.maxBytes ?? DEFAULT_MAX_BYTES);
    const chunks: Uint8Array[] = [];
    for await (const c of entry.content()) {
      budget.take(c.length);
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  });
}

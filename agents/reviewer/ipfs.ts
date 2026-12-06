// Fetches a release from an IPFS trustless gateway as a CAR and verifies every block against its CID before
// any byte is used, so the gateway does not have to be trusted. Download size, unpacked size and file count are capped.
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CarIndexedReader } from '@ipld/car/indexed-reader';
import { exporter } from 'ipfs-unixfs-exporter';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { type Hex, hexToBytes } from 'viem';
import { Budget } from './checks/archive.ts';

export const DEFAULT_GATEWAY = 'https://gateway.ipfs.dappnode.io';
/** Real releases are a few image archives of ~100–200 MB each. */
export const DEFAULT_MAX_BYTES = 1024 ** 3;
export const DEFAULT_MAX_FILES = 200;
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
  maxFiles?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export class IpfsError extends Error {}

/** CID of a raw ENSIP-7 IPFS contenthash (`0xe301` + CID bytes). */
export function contenthashToCid(contenthash: Hex): CID {
  const b = hexToBytes(contenthash);
  if (b[0] !== 0xe3 || b[1] !== 0x01) throw new IpfsError('not an IPFS contenthash');
  return CID.decode(b.subarray(2));
}

/** Downloads `/ipfs/<cid>[/<path>]` as a CAR into `file`, aborting past `maxBytes`. */
async function downloadCar(cid: CID, path: string, file: string, o: IpfsOptions, scope: 'all' | 'entity'): Promise<boolean> {
  const base = o.gateway.replace(/\/+$/, '');
  const url = `${base}/ipfs/${cid.toString()}${path ? '/' + path.split('/').map(encodeURIComponent).join('/') : ''}?format=car&dag-scope=${scope}`;
  const res = await (o.fetch ?? fetch)(url, {
    headers: { accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=n' },
    signal: AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS),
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

/** A read-only blockstore over a CAR file that hands out a block only after hashing it against its CID. */
function verifiedBlocks(reader: CarIndexedReader) {
  return {
    async *get(cid: CID) {
      // CIDv0 and CIDv1 of a dag-pb block name the same bytes; a gateway may store either form.
      const alt = cid.version === 0 ? cid.toV1() : cid.code === DAG_PB && cid.multihash.code === SHA2_256 ? cid.toV0() : undefined;
      const block = (await reader.get(cid as any)) ?? (alt ? await reader.get(alt as any) : undefined);
      if (!block) throw new IpfsError(`block ${cid} is missing from the gateway response`);
      const { code, digest } = cid.multihash;
      let ok: boolean;
      if (code === SHA2_256) ok = equal((await sha256.digest(block.bytes)).digest, digest);
      else if (code === IDENTITY) ok = equal(block.bytes, digest);
      else throw new IpfsError(`block ${cid} uses an unsupported hash function 0x${code.toString(16)}`);
      if (!ok) throw new IpfsError(`block ${cid} does not match its CID`);
      yield block.bytes;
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
    const reader = await CarIndexedReader.fromFile(car);
    try {
      return await f(verifiedBlocks(reader));
    } finally {
      await reader.close();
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
  const out = await withCar(cid, '', o, 'all', async (bs) => {
    const root = await exporter(cid as any, bs as any);
    if (root.type !== 'directory') throw new IpfsError('release root is not a directory');
    await mkdir(dest, { recursive: true });
    const walk = async (dir: any, rel: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH) throw new IpfsError(`directories nested deeper than ${MAX_DEPTH}`);
      for await (const e of dir.entries()) {
        if (!SAFE_NAME.test(e.name) || e.name === '.' || e.name === '..') throw new IpfsError(`unsafe entry name ${JSON.stringify(e.name.slice(0, 80))}`);
        const path = rel ? `${rel}/${e.name}` : e.name;
        const child = await exporter(e.cid, bs as any);
        if (child.type === 'directory') {
          await mkdir(join(dest, path));
          await walk(child, path, depth + 1);
        } else if (child.type === 'file' || child.type === 'raw' || child.type === 'identity') {
          if (files.length >= maxFiles) throw new IpfsError(`more than ${maxFiles} files`);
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

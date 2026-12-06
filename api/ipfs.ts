// Small CID-verified IPFS reads for the API (manifests, avatars), held in memory. The gateway answers with a
// CAR; every block is hashed against its CID before it is used, and the file is assembled from verified blocks
// only, starting at a CID we already trust. So the gateway does not have to be trusted. Like
// agents/reviewer/ipfs.ts, block reads during the walk are capped and the file DAG's depth is bounded.
import { CarBlockIterator, verifyBlock } from '@ipld/car';
import * as dagPB from '@ipld/dag-pb';
import { UnixFS } from 'ipfs-unixfs';
import { exporter } from 'ipfs-unixfs-exporter';
import type { CID } from 'multiformats/cid';
import { bytesToHex } from 'viem';
import { IpfsError } from '../agents/reviewer/ipfs.ts';

export { DEFAULT_GATEWAY, IpfsError, releaseCid } from '../agents/reviewer/ipfs.ts';

export type IpfsReadOptions = { gateway: string; fetch?: typeof fetch; timeoutMs?: number };

/**
 * The file is over the cap: its verified UnixFS size says so, or the gateway's answer for it is already
 * larger than the file could be.
 */
export class TooLargeError extends IpfsError {}

/**
 * `absent`: no such file. `proven` when the verified DAG shows it; otherwise the gateway only answered 404,
 * which a flaky gateway can also do.
 */
export type FileResult = { kind: 'file'; cid: CID; bytes: Uint8Array<ArrayBuffer> } | { kind: 'absent'; proven: boolean };

const SHA2_256 = 0x12;
const IDENTITY = 0x00;
const DAG_PB = 0x70;
const RAW = 0x55;
/** CAR framing and the directory blocks on the path, on top of the file bytes. */
const CAR_OVERHEAD = 256 * 1024;
/** Block reads in one walk: about twice the blocks in the CAR (the DAG check, then the read), never more than this. */
const MAX_READS = 2_000;
/** Levels of a file's DAG below its root. Real files of a few MB use one or two. */
export const MAX_DEPTH = 8;
const mhKey = (cid: CID) => bytesToHex(cid.multihash.bytes);

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw new TooLargeError(`gateway response over ${max} bytes`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new IpfsError('empty gateway response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new TooLargeError(`gateway response over ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Hands out verified CAR blocks by multihash (CIDv0 and CIDv1 of a dag-pb block are the same bytes), counting reads. */
function countedStore(blocks: Map<string, Uint8Array>) {
  const max = Math.min(MAX_READS, 2 * blocks.size + 8);
  let reads = 0;
  const read = (cid: CID): Uint8Array => {
    if (++reads > max) throw new IpfsError(`walk read more than ${max} blocks`);
    const b = blocks.get(mhKey(cid));
    if (!b) throw new IpfsError(`block ${cid} is missing from the gateway response`);
    return b;
  };
  return {
    read,
    async *get(cid: CID) {
      yield read(cid);
    },
  };
}

/** Checks a file's DAG before it is read: bounded depth, every child of a non-zero declared size. */
function checkFileDag(cid: CID, store: ReturnType<typeof countedStore>, depth: number): void {
  if (cid.code === RAW || cid.multihash.code === IDENTITY) return;
  if (cid.code !== DAG_PB) throw new IpfsError(`file block ${cid} has an unsupported codec`);
  let node: dagPB.PBNode;
  let fs: UnixFS;
  try {
    node = dagPB.decode(store.read(cid));
    fs = UnixFS.unmarshal(node.Data ?? new Uint8Array());
  } catch (e) {
    if (e instanceof IpfsError) throw e;
    throw new IpfsError(`file block ${cid} is not UnixFS`);
  }
  if (fs.type !== 'file' && fs.type !== 'raw') throw new IpfsError(`file block ${cid} is a ${fs.type}`);
  if (node.Links.length === 0) return;
  if (depth >= MAX_DEPTH) throw new IpfsError(`file DAG nested deeper than ${MAX_DEPTH}`);
  if (fs.blockSizes.length !== node.Links.length) throw new IpfsError(`file block ${cid} has ${node.Links.length} links but ${fs.blockSizes.length} sizes`);
  node.Links.forEach((link, i) => {
    if (fs.blockSizes[i] === 0n) throw new IpfsError(`file block ${cid} has a zero-length child`);
    checkFileDag(link.Hash as any, store, depth + 1);
  });
}

/**
 * The file at `root[/path]`, verified block by block. Throws `TooLargeError` past `maxBytes`, `IpfsError` (or a
 * fetch error) on anything else: gateway failure, timeout, missing or mismatched block, hostile DAG.
 */
export async function fetchVerifiedFile(root: CID, path: string, maxBytes: number, o: IpfsReadOptions): Promise<FileResult> {
  const base = o.gateway.replace(/\/+$/, '');
  const suffix = path ? '/' + path.split('/').map(encodeURIComponent).join('/') : '';
  const res = await (o.fetch ?? fetch)(`${base}/ipfs/${root.toString()}${suffix}?format=car&dag-scope=entity`, {
    headers: { accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=n' },
    signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
  });
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return { kind: 'absent', proven: false };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new IpfsError(`gateway answered HTTP ${res.status}`);
  }
  const car = await readCapped(res, maxBytes + CAR_OVERHEAD);

  const blocks = new Map<string, Uint8Array>();
  for await (const block of await CarBlockIterator.fromBytes(car)) {
    const code = block.cid.multihash.code;
    if (code !== SHA2_256 && code !== IDENTITY) throw new IpfsError(`block ${block.cid} uses an unsupported hash function`);
    try {
      await verifyBlock(block);
    } catch {
      throw new IpfsError(`block ${block.cid} does not match its CID`);
    }
    blocks.set(mhKey(block.cid as any), block.bytes);
  }
  const store = countedStore(blocks);

  let entry: any;
  try {
    entry = await exporter(path ? `${root.toString()}/${path}` : (root as any), store as any);
  } catch (e: any) {
    if (e?.name === 'NotFoundError' || e?.code === 'ERR_NOT_FOUND') return { kind: 'absent', proven: true };
    throw e;
  }
  if (entry.type !== 'file' && entry.type !== 'raw' && entry.type !== 'identity') return { kind: 'absent', proven: true };
  if (Number(entry.size) > maxBytes) throw new TooLargeError(`file is over ${maxBytes} bytes`);
  checkFileDag(entry.cid, store, 0);
  const out = new Uint8Array(Number(entry.size));
  let at = 0;
  for await (const c of entry.content()) {
    if (at + c.length > out.length) throw new IpfsError('file is longer than its UnixFS size');
    out.set(c, at);
    at += c.length;
  }
  if (at !== out.length) throw new IpfsError('file is shorter than its UnixFS size');
  return { kind: 'file', cid: entry.cid, bytes: out };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const isPng = (b: Uint8Array) => b.length >= 8 && PNG_MAGIC.every((x, i) => b[i] === x);

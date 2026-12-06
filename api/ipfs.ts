// Small CID-verified IPFS reads for the API (manifests, avatars), held in memory. The gateway answers with a
// CAR; every block is hashed against its CID before it is used, and the file is assembled from verified blocks
// only, starting at a CID we already trust. So the gateway does not have to be trusted.
import { CarBlockIterator, verifyBlock } from '@ipld/car';
import { exporter } from 'ipfs-unixfs-exporter';
import type { CID } from 'multiformats/cid';
import { bytesToHex } from 'viem';
import { IpfsError } from '../agents/reviewer/ipfs.ts';

export { DEFAULT_GATEWAY, IpfsError, releaseCid } from '../agents/reviewer/ipfs.ts';

export type IpfsReadOptions = { gateway: string; fetch?: typeof fetch; timeoutMs?: number };

/** The file exists but is over the cap (read from its verified UnixFS root, so the size is trustworthy). */
export class TooLargeError extends IpfsError {}

const SHA2_256 = 0x12;
const IDENTITY = 0x00;
/** CAR framing and the directory blocks on the path, on top of the file bytes. */
const CAR_OVERHEAD = 256 * 1024;
const mhKey = (cid: CID) => bytesToHex(cid.multihash.bytes);

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new IpfsError(`gateway response over ${max} bytes`);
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
      throw new IpfsError(`gateway response over ${max} bytes`);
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

/**
 * Bytes of the file at `root[/path]`, verified block by block, or undefined when the gateway (404) or the
 * verified DAG says there is no such file. Throws `TooLargeError` past `maxBytes`, `IpfsError` (or a fetch
 * error) on anything else: gateway failure, timeout, missing or mismatched block.
 */
export async function fetchVerifiedFile(root: CID, path: string, maxBytes: number, o: IpfsReadOptions): Promise<{ cid: CID; bytes: Uint8Array<ArrayBuffer> } | undefined> {
  const base = o.gateway.replace(/\/+$/, '');
  const suffix = path ? '/' + path.split('/').map(encodeURIComponent).join('/') : '';
  const res = await (o.fetch ?? fetch)(`${base}/ipfs/${root.toString()}${suffix}?format=car&dag-scope=entity`, {
    headers: { accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=n' },
    signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
  });
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return undefined;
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
  // lookup by multihash: CIDv0 and CIDv1 of the same dag-pb block are the same bytes
  const store = {
    async *get(cid: CID) {
      const b = blocks.get(mhKey(cid));
      if (!b) throw new IpfsError(`block ${cid} is missing from the gateway response`);
      yield b;
    },
  };

  let entry: any;
  try {
    entry = await exporter(path ? `${root.toString()}/${path}` : (root as any), store as any);
  } catch (e: any) {
    if (e?.name === 'NotFoundError' || e?.code === 'ERR_NOT_FOUND') return undefined;
    throw e;
  }
  if (entry.type !== 'file' && entry.type !== 'raw' && entry.type !== 'identity') return undefined;
  if (Number(entry.size) > maxBytes) throw new TooLargeError(`file is over ${maxBytes} bytes`);
  const out = new Uint8Array(Number(entry.size));
  let at = 0;
  for await (const c of entry.content()) {
    if (at + c.length > out.length) throw new IpfsError('file is longer than its UnixFS size');
    out.set(c, at);
    at += c.length;
  }
  if (at !== out.length) throw new IpfsError('file is shorter than its UnixFS size');
  return { cid: entry.cid, bytes: out };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const isPng = (b: Uint8Array) => b.length >= 8 && PNG_MAGIC.every((x, i) => b[i] === x);

// An in-memory IPFS trustless gateway for app tests: UnixFS releases built with the real importer, served the
// way a trustless gateway (IPIP-402) serves them: `?format=raw` single blocks and `?format=car` DFS CARs.
// It is a fetch function, not an HTTP server. Knobs let a test tamper with blocks, drop duplicate blocks
// (dups=n) and watch the response body being pulled chunk by chunk.
import { CarWriter } from '@ipld/car';
import * as dagPB from '@ipld/dag-pb';
import { importer } from 'ipfs-unixfs-importer';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { bytesToHex, type Hex } from 'viem';

export type Block = { cid: CID; bytes: Uint8Array };

export type Release = { dir: CID; files: Record<string, CID>; contenthash: Hex };

export class Ipfs {
  readonly blocks = new Map<string, Block>(); // by multihash
  /** CIDs (multihash key) whose block is served with a flipped byte. */
  readonly tampered = new Set<string>();
  /** Serve CARs as `dups=n` (duplicate blocks omitted). */
  dropDuplicates = false;
  /** Size of each body chunk handed out. */
  chunkSize = 64 * 1024;
  /** Body chunks pulled by the reader, over all responses. */
  pulled = 0;
  /** Bodies cancelled by the reader. */
  cancelled = 0;
  /** Called on every chunk pull (before it is handed out). */
  onPull?: (n: number) => void;
  readonly requests: string[] = [];
  /** Rewrites the DFS block list of a CAR before it is served (reorder, drop, ...). */
  carBlocks?: (blocks: Block[]) => Block[];
  /** Cuts this many bytes off the end of every CAR. */
  truncateCar = 0;

  static key = (cid: CID) => bytesToHex(cid.multihash.bytes);

  private store = {
    put: async (cid: CID, bytes: Uint8Array) => {
      this.blocks.set(Ipfs.key(cid), { cid, bytes });
      return cid;
    },
    get: async (cid: CID) => {
      const b = this.blocks.get(Ipfs.key(cid));
      if (!b) throw new Error(`no block ${cid}`);
      return b.bytes;
    },
    has: async (cid: CID) => this.blocks.has(Ipfs.key(cid)),
  };

  /** Stores a hand-made block (sha2-256, CIDv1) and returns its CID. */
  async put(bytes: Uint8Array, code: number = dagPB.code): Promise<CID> {
    const cid = CID.createV1(code, await sha256.digest(bytes));
    this.blocks.set(Ipfs.key(cid), { cid, bytes });
    return cid;
  }

  /** Imports `files` as a CIDv1 directory (raw leaves unless told otherwise). */
  async release(files: Record<string, Uint8Array | string>, o: { chunk?: number; rawLeaves?: boolean } = {}): Promise<Release> {
    const source = Object.entries(files).map(([path, c]) => ({ path, content: typeof c === 'string' ? new TextEncoder().encode(c) : c }));
    const out: Record<string, CID> = {};
    let dir: CID | undefined;
    for await (const e of importer(source, this.store as any, {
      wrapWithDirectory: true,
      cidVersion: 1,
      rawLeaves: o.rawLeaves ?? true,
      ...(o.chunk ? { chunker: (await import('ipfs-unixfs-importer/chunker')).fixedSize({ chunkSize: o.chunk }) } : {}),
    })) {
      if (e.path === '') dir = e.cid as unknown as CID;
      else if (e.path) out[e.path] = e.cid as unknown as CID;
    }
    const cid = CID.asCID(dir)!;
    return { dir: cid, files: out, contenthash: `0xe301${bytesToHex(cid.bytes).slice(2)}` as Hex };
  }

  private served(cid: CID): Uint8Array {
    const b = this.blocks.get(Ipfs.key(cid));
    if (!b) throw new Error(`no block ${cid}`);
    if (!this.tampered.has(Ipfs.key(cid))) return b.bytes;
    const t = new Uint8Array(b.bytes);
    t[t.length - 1] ^= 1;
    return t;
  }

  /** Every block of the DAG at `cid` in DFS order (duplicates repeated unless `dropDuplicates`). */
  private dfs(cid: CID, seen = new Set<string>()): Block[] {
    const k = Ipfs.key(cid);
    if (this.dropDuplicates && seen.has(k)) return [];
    seen.add(k);
    const own: Block = { cid, bytes: this.served(cid) };
    if (cid.code !== dagPB.code) return [own];
    const node = dagPB.decode(this.blocks.get(k)!.bytes);
    return [own, ...node.Links.flatMap((l) => this.dfs(CID.asCID(l.Hash)!, seen))];
  }

  private body(bytes: Uint8Array): ReadableStream<Uint8Array> {
    let at = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull: (c) => {
          if (at >= bytes.length) return c.close();
          this.pulled++;
          this.onPull?.(this.pulled);
          c.enqueue(bytes.slice(at, at + this.chunkSize));
          at += this.chunkSize;
        },
        cancel: () => {
          this.cancelled++;
        },
      },
      { highWaterMark: 0 },
    );
  }

  /** The gateway as a fetch function. */
  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    this.requests.push(url.pathname + url.search);
    init?.signal?.throwIfAborted();
    const [, ipfs, cidStr, ...rest] = url.pathname.split('/');
    if (ipfs !== 'ipfs' || rest.length) return new Response('not found', { status: 404 });
    let cid: CID;
    try {
      cid = CID.parse(cidStr);
    } catch {
      return new Response('bad cid', { status: 400 });
    }
    if (!this.blocks.has(Ipfs.key(cid))) return new Response('not found', { status: 404 });
    const format = url.searchParams.get('format');
    if (format === 'raw') return new Response(this.body(this.served(cid)), { headers: { 'content-type': 'application/vnd.ipld.raw' } });
    if (format === 'car') {
      const { writer, out } = CarWriter.create([cid]);
      const chunks: Uint8Array[] = [];
      const collect = (async () => {
        for await (const c of out) chunks.push(c);
      })();
      const dfs = this.dfs(cid);
      for (const b of this.carBlocks ? this.carBlocks(dfs) : dfs) await writer.put(b as any);
      await writer.close();
      await collect;
      const full = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        full.set(c, at);
        at += c.length;
      }
      const car = full.subarray(0, full.length - this.truncateCar);
      const dups = this.dropDuplicates ? 'n' : 'y';
      return new Response(this.body(car), { headers: { 'content-type': `application/vnd.ipld.car;version=1;order=dfs;dups=${dups}` } });
    }
    return new Response('unsupported', { status: 400 });
  }) as typeof fetch;
}

/** Deterministic pseudo-random bytes. */
export function bytes(n: number, seed: number): Uint8Array {
  const b = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
}

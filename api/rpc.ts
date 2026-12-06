// Read-only JSON-RPC proxy for Arbitrum, so the browser never sees the keyed RPC URL. Only a fixed allowlist of
// read methods is forwarded; anything the upstream says is replaced by a generic error (the detail goes to the
// server log through `redact`).
import { Hono } from 'hono';
import { redact } from '../gateway/app.ts';
import type { Env } from '../gateway/rollup.ts';

const ALLOWED = new Set(['eth_chainId', 'eth_blockNumber', 'eth_call', 'eth_getStorageAt', 'eth_getLogs', 'eth_getTransactionReceipt']);
export const MAX_BATCH = 20;
export const MAX_LOG_RANGE = 50_000n;
const MAX_RESPONSE_BYTES = 5_000_000;
const MAX_REQUEST_BYTES = 200_000;
const TAGS = new Set(['latest', 'safe', 'finalized']);
const HEX = /^0x(0|[1-9a-f][0-9a-f]{0,15})$/i;

type Id = string | number | null;
type Req = { id: Id; method: string; params: unknown[] };
type Out = { jsonrpc: '2.0'; id: Id } & ({ result: unknown } | { error: { code: number; message: string; data?: string } });

export type RpcOptions = { log?: boolean; fetch?: typeof fetch; timeoutMs?: number };

const fail = (id: Id, code: number, message: string): Out => ({ jsonrpc: '2.0', id, error: { code, message } });

class UpstreamError extends Error {
  constructor(msg: string, readonly revertData?: string) {
    super(msg);
  }
}

const ADDR = /^0x[0-9a-f]{40}$/i;
const TOPIC = /^0x[0-9a-f]{64}$/i;
const CALLDATA = /^0x([0-9a-f]{2})*$/i;
const MAX_REVERT_DATA = 10_000;
const MAX_CONCURRENCY = 4;
const HEAD_TTL_MS = 1000;
const isBlockRef = (x: unknown): x is string => typeof x === 'string' && (HEX.test(x) || TAGS.has(x));

export function createRpcProxy(env: Env, opts: RpcOptions = {}): Hono {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const url = env('RPC_URL_ARB');
  const secrets = url ? [url] : [];

  const logErr = (what: string, err: unknown) => {
    if (opts.log) console.error('rpc/arb', what, redact(String((err as any)?.message ?? err), secrets));
  };

  async function upstream(method: string, params: unknown[]): Promise<unknown> {
    if (!url) throw new UpstreamError('RPC_URL_ARB not set');
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new UpstreamError(`status ${res.status}`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_RESPONSE_BYTES) throw new UpstreamError('response too large');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body?.getReader();
    if (!reader) throw new UpstreamError('empty body');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new UpstreamError('response too large');
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    const text = new TextDecoder().decode(all);
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamError(`bad json: ${text.slice(0, 200)}`);
    }
    if (json?.error) {
      const e = json.error;
      const reverted = e.code === 3 || (typeof e.message === 'string' && /revert/i.test(e.message));
      const data = method === 'eth_call' && reverted && typeof e.data === 'string' && e.data.length <= MAX_REVERT_DATA && /^0x[0-9a-f]*$/i.test(e.data) ? e.data : undefined;
      throw new UpstreamError(`rpc error: ${JSON.stringify(e).slice(0, 300)}`, data);
    }
    if (!json || !('result' in json)) throw new UpstreamError('no result');
    return json.result;
  }

  let head: { at: number; value: Promise<bigint> } | undefined;
  /** Chain head, cached for a second so tag lookups in a burst of getLogs calls share one upstream call. */
  function headBlock(): Promise<bigint> {
    if (!head || Date.now() - head.at > HEAD_TTL_MS) {
      const value = upstream('eth_blockNumber', []).then((r) => BigInt(String(r)));
      head = { at: Date.now(), value };
      value.catch(() => {
        if (head?.value === value) head = undefined;
      });
    }
    return head.value;
  }

  /** Rebuilds the filter from an explicit pick; returns the clean filter or an error message. */
  async function cleanLogs(filter: unknown): Promise<{ filter: Record<string, unknown> } | { error: string }> {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return { error: 'invalid filter' };
    const f = filter as Record<string, unknown>;
    for (const key of Object.keys(f)) if (!['address', 'topics', 'fromBlock', 'toBlock'].includes(key)) return { error: `unsupported filter field` };
    const addrs = Array.isArray(f.address) ? f.address : [f.address];
    if (addrs.length === 0 || addrs.length > 20 || !addrs.every((a) => typeof a === 'string' && ADDR.test(a))) return { error: 'address is required' };
    if (typeof f.fromBlock !== 'string' || !HEX.test(f.fromBlock)) return { error: 'fromBlock must be a hex block number' };
    const from = BigInt(f.fromBlock);
    const toRaw = f.toBlock ?? 'latest';
    let to: bigint;
    if (typeof toRaw === 'string' && HEX.test(toRaw)) to = BigInt(toRaw);
    else if (typeof toRaw === 'string' && TAGS.has(toRaw)) to = await headBlock(); // a tag is at most the head
    else return { error: 'invalid toBlock' };
    if (to < from) return { error: 'fromBlock is after toBlock' };
    if (to - from + 1n > MAX_LOG_RANGE) return { error: `block range exceeds ${MAX_LOG_RANGE}` };
    const out: Record<string, unknown> = { address: f.address, fromBlock: f.fromBlock, toBlock: toRaw };
    if (f.topics !== undefined) {
      const t = f.topics;
      const okTopic = (x: unknown) => typeof x === 'string' && TOPIC.test(x);
      if (!Array.isArray(t) || t.length > 4 || !t.every((x) => x === null || okTopic(x) || (Array.isArray(x) && x.length <= 20 && x.every(okTopic)))) return { error: 'invalid topics' };
      out.topics = t;
    }
    return { filter: out };
  }

  /** Validates and trims params so only what a read needs is forwarded. */
  async function cleanParams(r: Req): Promise<{ params: unknown[] } | { error: string }> {
    const p = r.params;
    switch (r.method) {
      case 'eth_getLogs': {
        const c = await cleanLogs(p[0]);
        return 'error' in c ? c : { params: [c.filter] };
      }
      case 'eth_call': {
        const tx = p[0] as Record<string, unknown> | undefined;
        if (!tx || typeof tx !== 'object' || Array.isArray(tx)) return { error: 'invalid call object' };
        for (const key of Object.keys(tx)) if (!['to', 'data', 'from'].includes(key)) return { error: 'unsupported call field' };
        if (typeof tx.to !== 'string' || !ADDR.test(tx.to)) return { error: 'invalid to' };
        if (tx.from !== undefined && (typeof tx.from !== 'string' || !ADDR.test(tx.from))) return { error: 'invalid from' };
        if (tx.data !== undefined && (typeof tx.data !== 'string' || !CALLDATA.test(tx.data) || tx.data.length > 100_000)) return { error: 'invalid data' };
        const block = p[1] ?? 'latest';
        if (!isBlockRef(block)) return { error: 'invalid block' };
        return { params: [tx, block] };
      }
      case 'eth_getStorageAt': {
        if (typeof p[0] !== 'string' || !ADDR.test(p[0])) return { error: 'invalid address' };
        if (typeof p[1] !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(p[1])) return { error: 'invalid slot' };
        const block = p[2] ?? 'latest';
        if (!isBlockRef(block)) return { error: 'invalid block' };
        return { params: [p[0], p[1], block] };
      }
      case 'eth_getTransactionReceipt':
        if (typeof p[0] !== 'string' || !TOPIC.test(p[0])) return { error: 'invalid transaction hash' };
        return { params: [p[0]] };
      default:
        return { params: [] };
    }
  }

  async function handle(r: Req): Promise<Out> {
    if (!ALLOWED.has(r.method)) return fail(r.id, -32601, 'method not found');
    try {
      const c = await cleanParams(r);
      if ('error' in c) return fail(r.id, -32602, c.error);
      return { jsonrpc: '2.0', id: r.id, result: await upstream(r.method, c.params) };
    } catch (err) {
      logErr(r.method, err);
      if (err instanceof UpstreamError && err.revertData !== undefined) return { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: err.revertData } } as Out;
      return fail(r.id, -32000, 'upstream error');
    }
  }

  /** Maps over items with at most MAX_CONCURRENCY in flight, keeping order. */
  async function pool<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENCY, items.length) }, async () => {
        while (next < items.length) {
          const i = next++;
          out[i] = await fn(items[i]!);
        }
      }),
    );
    return out;
  }

  /** Reads the request body with a hard cap, aborting as soon as it is exceeded. Null means too large. */
  async function readBody(req: Request): Promise<string | null> {
    if (Number(req.headers.get('content-length') ?? 0) > MAX_REQUEST_BYTES) return null;
    const reader = req.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    return new TextDecoder().decode(all);
  }

  function parse(x: unknown): Req | Out {
    const o = x as any;
    const id: Id = typeof o?.id === 'string' || typeof o?.id === 'number' ? o.id : null;
    if (!o || typeof o !== 'object' || typeof o.method !== 'string') return fail(id, -32600, 'invalid request');
    if (o.params !== undefined && !Array.isArray(o.params)) return fail(id, -32602, 'params must be an array');
    return { id, method: o.method, params: o.params ?? [] };
  }

  const app = new Hono();
  app.post('/rpc/arb', async (c) => {
    const raw = await readBody(c.req.raw);
    if (raw === null) return c.json(fail(null, -32600, 'request too large'), 413);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json(fail(null, -32700, 'parse error'), 400);
    }
    const run = async (x: unknown) => {
      const p = parse(x);
      return 'method' in p ? handle(p) : p;
    };
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_BATCH) return c.json(fail(null, -32600, `batch must have 1 to ${MAX_BATCH} requests`), 400);
      return c.json(await pool(body, run));
    }
    if (!body || typeof body !== 'object') return c.json(fail(null, -32600, 'invalid request'), 400);
    return c.json(await run(body));
  });
  return app;
}

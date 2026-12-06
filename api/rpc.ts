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
type Out = { jsonrpc: '2.0'; id: Id } & ({ result: unknown } | { error: { code: number; message: string } });

export type RpcOptions = { log?: boolean; fetch?: typeof fetch; timeoutMs?: number };

const fail = (id: Id, code: number, message: string): Out => ({ jsonrpc: '2.0', id, error: { code, message } });

class UpstreamError extends Error {}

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
    const text = chunks.map((c, i) => new TextDecoder().decode(c, { stream: i < chunks.length - 1 })).join('');
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamError(`bad json: ${text.slice(0, 200)}`);
    }
    if (json?.error) throw new UpstreamError(`rpc error: ${JSON.stringify(json.error).slice(0, 300)}`);
    if (!json || !('result' in json)) throw new UpstreamError('no result');
    return json.result;
  }

  /** Returns an error message if the getLogs filter is unbounded or too wide, else null. */
  async function checkLogs(filter: unknown): Promise<string | null> {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return 'invalid filter';
    const f = filter as Record<string, unknown>;
    if ('blockHash' in f) return 'blockHash filters are not supported';
    if (typeof f.fromBlock !== 'string' || !HEX.test(f.fromBlock)) return 'fromBlock must be a hex block number';
    const from = BigInt(f.fromBlock);
    const toRaw = f.toBlock ?? 'latest';
    if (typeof toRaw !== 'string') return 'invalid toBlock';
    let to: bigint;
    if (HEX.test(toRaw)) to = BigInt(toRaw);
    else if (TAGS.has(toRaw)) {
      // a tag is at most the chain head: resolve the head so the range can be bounded
      to = BigInt(String(await upstream('eth_blockNumber', [])));
    } else return 'invalid toBlock';
    if (to < from) return 'fromBlock is after toBlock';
    if (to - from + 1n > MAX_LOG_RANGE) return `block range exceeds ${MAX_LOG_RANGE}`;
    return null;
  }

  async function handle(r: Req): Promise<Out> {
    if (!ALLOWED.has(r.method)) return fail(r.id, -32601, 'method not found');
    try {
      if (r.method === 'eth_getLogs') {
        const bad = await checkLogs(r.params[0]);
        if (bad) return fail(r.id, -32602, bad);
      }
      return { jsonrpc: '2.0', id: r.id, result: await upstream(r.method, r.params) };
    } catch (err) {
      logErr(r.method, err);
      return fail(r.id, -32000, 'upstream error');
    }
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
    const raw = await c.req.text();
    if (raw.length > MAX_REQUEST_BYTES) return c.json(fail(null, -32600, 'request too large'), 413);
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
      return c.json(await Promise.all(body.map(run)));
    }
    if (!body || typeof body !== 'object') return c.json(fail(null, -32600, 'invalid request'), 400);
    return c.json(await run(body));
  });
  return app;
}

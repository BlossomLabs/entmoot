import { describe, expect, it } from 'vitest';
import { createServer } from '../../api/app.ts';

const URL_ARB = 'https://arb.example.test/v2/abc?dkey=SECRET';
const env = (k: string) => (k === 'RPC_URL_ARB' ? URL_ARB : undefined);

type Handler = (body: any) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;
function setup(handler: Handler, e = env) {
  const calls: any[] = [];
  const upstream = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const r = await handler(body);
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
  const app = createServer(e, { fetch: upstream });
  const post = (body: unknown, raw = false) =>
    app.request('/api/rpc/arb', { method: 'POST', body: raw ? (body as string) : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  return { app, post, calls };
}
const ok: Handler = (b) => ({ body: { jsonrpc: '2.0', id: b.id, result: '0x1' } });
const rpc = (method: string, params: unknown[] = [], id = 1) => ({ jsonrpc: '2.0', id, method, params });

describe('POST /api/rpc/arb', () => {
  it('forwards allowlisted methods', async () => {
    const { post, calls } = setup(ok);
    const res = await post(rpc('eth_chainId'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: '0x1' });
    expect(calls).toHaveLength(1);
  });

  it('rejects disallowed methods with -32601 and does not call upstream', async () => {
    const { post, calls } = setup(ok);
    const j: any = await (await post(rpc('eth_sendRawTransaction', ['0x00']))).json();
    expect(j.error.code).toBe(-32601);
    expect(j.id).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it('rejects a getLogs range over 50_000 blocks', async () => {
    const { post, calls } = setup(ok);
    const j: any = await (await post(rpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0xc352' }]))).json();
    expect(j.error).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('accepts exactly 50_000 blocks', async () => {
    const { post } = setup(ok);
    const j: any = await (await post(rpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0xc350' }]))).json();
    expect(j.error).toBeUndefined();
  });

  it.each(['earliest', 'latest', undefined, 'zz', 5])('rejects fromBlock %s', async (fromBlock) => {
    const { post, calls } = setup(ok);
    const j: any = await (await post(rpc('eth_getLogs', [{ fromBlock, toBlock: '0x10' }]))).json();
    expect(j.error).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('rejects blockHash filters and bad toBlock', async () => {
    const { post, calls } = setup(ok);
    const h = '0x' + '11'.repeat(32);
    expect(((await (await post(rpc('eth_getLogs', [{ blockHash: h }]))).json()) as any).error).toBeTruthy();
    expect(((await (await post(rpc('eth_getLogs', [{ fromBlock: '0x1', blockHash: h }]))).json()) as any).error).toBeTruthy();
    expect(((await (await post(rpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: 'pending' }]))).json()) as any).error).toBeTruthy();
    expect(((await (await post(rpc('eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x1' }]))).json()) as any).error).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('bounds a tag toBlock by resolving the head upstream', async () => {
    const { post } = setup((b) =>
      b.method === 'eth_blockNumber' ? { body: { jsonrpc: '2.0', id: b.id, result: '0x1000000' } } : { body: { jsonrpc: '2.0', id: b.id, result: [] } },
    );
    const far: any = await (await post(rpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: 'latest' }]))).json();
    expect(far.error).toBeTruthy();
    const near: any = await (await post(rpc('eth_getLogs', [{ fromBlock: '0xffff00', toBlock: 'finalized' }]))).json();
    expect(near.error).toBeUndefined();
    const omitted: any = await (await post(rpc('eth_getLogs', [{ fromBlock: '0xffff00' }]))).json();
    expect(omitted.error).toBeUndefined();
  });

  it('never leaks upstream failure bodies or the RPC URL', async () => {
    for (const handler of [
      () => ({ status: 500, body: `boom ${URL_ARB} dkey=SECRET` }),
      (): any => ({ body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: `bad ${URL_ARB} dkey=SECRET` } } }),
    ]) {
      const { post } = setup(handler);
      const res = await post(rpc('eth_blockNumber'));
      const text = await res.text();
      expect(text).not.toContain('SECRET');
      expect(text).not.toContain('arb.example.test');
      expect((JSON.parse(text) as any).error).toEqual({ code: -32000, message: 'upstream error' });
    }
  });

  it('reports a network failure as upstream error', async () => {
    const app = createServer(env, { fetch: (async () => { throw new Error(`connect ${URL_ARB}`); }) as any });
    const res = await app.request('/api/rpc/arb', { method: 'POST', body: JSON.stringify(rpc('eth_chainId')) });
    const text = await res.text();
    expect(text).not.toContain('SECRET');
    expect((JSON.parse(text) as any).error.message).toBe('upstream error');
  });

  it('handles batches and rejects more than 20 with 400', async () => {
    const { post, calls } = setup(ok);
    const batch = Array.from({ length: 20 }, (_, i) => rpc('eth_chainId', [], i));
    const res = await post(batch);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any[]).map((r) => r.id)).toEqual(batch.map((r) => r.id));
    expect((await post([...batch, rpc('eth_chainId', [], 99)])).status).toBe(400);
    expect((await post([])).status).toBe(400);
    expect(calls.length).toBe(20);
  });

  it('mixes allowed and disallowed methods in a batch', async () => {
    const { post } = setup(ok);
    const r: any[] = await (await post([rpc('eth_chainId', [], 1), rpc('debug_traceCall', [], 2)])).json();
    expect(r[0].result).toBe('0x1');
    expect(r[1].error.code).toBe(-32601);
  });

  it('rejects malformed bodies', async () => {
    const { post } = setup(ok);
    expect((await post('not json', true)).status).toBe(400);
    expect((await post(5)).status).toBe(400);
    const j: any = await (await post({ id: 1, method: 5 })).json();
    expect(j.error.code).toBe(-32600);
  });

  it('errors past the response size cap', async () => {
    const { post } = setup(() => ({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'x'.repeat(5_100_000) }) }));
    const res = await post(rpc('eth_call', [{ to: '0x' + '00'.repeat(20) }, '0x1']));
    const text = await res.text();
    expect(text.length).toBeLessThan(1000);
    expect((JSON.parse(text) as any).error.message).toBe('upstream error');
  });

  it('times out slow upstreams', async () => {
    const app = createServer(env, {
      rpcTimeoutMs: 20,
      fetch: ((_u: any, init: any) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))))) as any,
    });
    const res = await app.request('/api/rpc/arb', { method: 'POST', body: JSON.stringify(rpc('eth_chainId')) });
    expect(((await res.json()) as any).error.message).toBe('upstream error');
  });

  it('returns a JSON-RPC error when RPC_URL_ARB is unset', async () => {
    const { post } = setup(ok, () => undefined);
    const res = await post(rpc('eth_chainId'));
    expect(((await res.json()) as any).error.code).toBe(-32000);
  });

  it('only accepts POST', async () => {
    const { app } = setup(ok);
    expect((await app.request('/api/rpc/arb')).status).toBe(404);
  });
});

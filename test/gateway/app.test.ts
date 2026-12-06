// The gateway's HTTP layer, offline: routing, validation, CORS. Real proofs are covered by
// test/mainnet (bun run test:mainnet).
import { createServer } from 'node:http';
import { describe, expect, test, vi } from 'vitest';
import { AbiCoder, Interface } from 'ethers';
import { createApp, redact, servedChains } from '../../gateway/app';
import { ProofRpcProvider, ProofStateUnavailableError } from '../../gateway/provider';

// a real proveRequest(context, req) call, so the gateway reaches the RPC
const proveRequestCall = new Interface(['function proveRequest(bytes,(bytes))']).encodeFunctionData('proveRequest', [
  AbiCoder.defaultAbiCoder().encode(['uint256'], [100n]),
  ['0x01'],
]);

const env = (vars: Record<string, string>) => (k: string) => vars[k];
const both = env({ RPC_URL_MAINNET: 'http://127.0.0.1:1', RPC_URL_ARB: 'http://127.0.0.1:1' });

describe('gateway app', () => {
  test('unavailable proof state returns a safe 503 without leaking the upstream cause', async () => {
    const send = vi.spyOn(ProofRpcProvider.prototype, 'send').mockRejectedValue(
      new ProofStateUnavailableError(new Error('missing trie node https://rpc.example/SECRET_KEY')),
    );
    try {
      const res = await createApp(both).request('/arb', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: '0x0000000000000000000000000000000000000001', data: proveRequestCall }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ message: 'historical storage proof unavailable; retry shortly', code: 'PROOF_STATE_UNAVAILABLE' });
    } finally { send.mockRestore(); }
  });

  test('serves only enabled chains with both RPC URLs set', () => {
    expect(servedChains(env({}))).toEqual([]);
    expect(servedChains(env({ RPC_URL_MAINNET: 'x' }))).toEqual([]);
    expect(servedChains(both)).toEqual(['arb']);
    // OP is disabled in chains.json, so it is never served even with its RPCs set
    expect(servedChains(env({ RPC_URL_MAINNET: 'x', RPC_URL_OP: 'x' }))).toEqual([]);
  });

  test('health lists served chains with their verifier parameters', async () => {
    const res = await createApp(both).request('/');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      service: 'unruggable-durin gateway',
      protocol: 'raw',
      chains: { arb: { chainId: 42161, kind: 'arb-bold', minAge: 300, path: '/arb' } },
    });
  });

  test('unknown or unserved chain is 404', async () => {
    const app = createApp(both);
    for (const path of ['/op', '/nope', '/arb-sepolia']) {
      const res = await app.request(path, { method: 'POST', body: '{}' });
      expect(res.status).toBe(404);
    }
  });

  test('malformed body is 400', async () => {
    const app = createApp(both);
    for (const body of ['nope', '{}', '{"sender":"0x01","data":"0x"}', '{"sender":"0x0000000000000000000000000000000000000001","data":"0xz"}']) {
      const res = await app.request('/arb', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
      expect(res.status).toBe(400);
    }
  });

  test('CORS preflight is allowed from any origin', async () => {
    const res = await createApp(both).request('/arb', {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  test('unreachable RPC is a 5xx with a message, not a crash', async () => {
    const res = await createApp(both).request('/arb', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sender: '0x0000000000000000000000000000000000000001', data: '0x12345678' }),
    });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect((await res.json()).message).toBeTruthy();
  }, 60_000);

  test('RPC URLs (which carry the provider key) never appear in error responses', async () => {
    // a fake RPC that answers every call with an HTTP 400 JSON-RPC error, as dRPC does for missing state
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 27, message: 'Unknown state' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as { port: number };
    const secret = `http://127.0.0.1:${port}/ogrpc?network=ethereum&dkey=SECRET_KEY_123`;
    try {
      const app = createApp(env({ RPC_URL_MAINNET: secret, RPC_URL_ARB: secret }));
      const res = await app.request('/arb', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: '0x0000000000000000000000000000000000000001', data: proveRequestCall }),
      });
      const text = await res.text();
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(text).not.toContain('SECRET_KEY_123');
      expect(text).not.toContain('dkey');
    } finally {
      server.close();
    }
  }, 60_000);

  test('redact removes configured RPC URLs and any URL', () => {
    const k = 'https://lb.drpc.org/ogrpc?network=ethereum&dkey=K';
    expect(redact(`fail ${k} then "https://other.example/x?y=1"`, [k])).toBe('fail <rpc> then "<url>"');
  });
});

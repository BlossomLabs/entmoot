// The gateway's HTTP layer, offline: routing, validation, CORS. Real proofs are covered by
// test/mainnet (bun run test:mainnet).
import { describe, expect, test } from 'vitest';
import { createApp, servedChains } from '../../gateway/app';

const env = (vars: Record<string, string>) => (k: string) => vars[k];
const both = env({ RPC_URL_MAINNET: 'http://127.0.0.1:1', RPC_URL_ARB: 'http://127.0.0.1:1' });

describe('gateway app', () => {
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
});

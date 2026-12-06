import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../gateway/app.ts';
import { createServer } from '../../api/app.ts';

const env = (_k: string): string | undefined => undefined;

function siteRoot() {
  const root = mkdtempSync(join(tmpdir(), 'entmoot-root-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Entmoot</title><div id="root"></div>');
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'app.js'), 'console.log(1)');
  return root;
}

describe('createServer', () => {
  it('serves the gateway at /arb byte-identically to the standalone app', async () => {
    const server = createServer(env, { root: siteRoot() });
    const standalone = createApp(env);
    const a = await server.request('/arb/');
    const b = await standalone.request('/');
    expect(a.status).toBe(200);
    expect(await a.text()).toBe(await b.text());
  });

  it('answers the exact /arb path like the standalone gateway (POST /arb)', async () => {
    const server = createServer(env, { root: siteRoot() });
    const standalone = createApp(env);
    const init = { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } };
    const a = await server.request('/arb', init);
    const b = await standalone.request('/arb', init);
    expect(a.status).toBe(b.status);
    expect(await a.text()).toBe(await b.text());
  });

  it('GET /api/healthz returns { ok: true }', async () => {
    const res = await createServer(env, { root: siteRoot() }).request('/api/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('unknown /api paths are JSON 404, never the SPA', async () => {
    const res = await createServer(env, { root: siteRoot() }).request('/api/nope');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('does not mount the /api/rpc/arb proxy (I1: unmetered quota drain)', async () => {
    const res = await createServer((k) => (k === 'RPC_URL_ARB' ? 'https://arb.example.test' : undefined), { root: siteRoot() })
      .request('/api/rpc/arb', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(404);
  });

  it('site responses forbid framing (frame-ancestors none + X-Frame-Options DENY)', async () => {
    const server = createServer(env, { root: siteRoot() });
    for (const path of ['/', '/packages/dnp/prysm', '/assets/app.js']) {
      const res = await server.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-security-policy'), path).toBe("frame-ancestors 'none'");
      expect(res.headers.get('x-frame-options'), path).toBe('DENY');
    }
  });

  it('falls back to index.html for client routes', async () => {
    const res = await createServer(env, { root: siteRoot() }).request('/packages/dnp/prysm');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('id="root"');
  });

  it('serves real assets and 404s missing ones (no fallback for asset paths)', async () => {
    const server = createServer(env, { root: siteRoot() });
    expect((await server.request('/assets/app.js')).status).toBe(200);
    expect((await server.request('/assets/missing.js')).status).toBe(404);
  });

  it('falls back to the SPA for dotted version paths', async () => {
    const server = createServer(env, { root: siteRoot() });
    for (const path of ['/packages/dnp/prysm/1.2.3', '/review/dnp/prysm/1.0.0']) {
      const res = await server.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
    }
  });

  it('still 404s unknown files under /assets and with static extensions', async () => {
    const server = createServer(env, { root: siteRoot() });
    expect((await server.request('/assets/deep/x.woff2')).status).toBe(404);
    expect((await server.request('/favicon.ico')).status).toBe(404);
  });
});

describe('gateway parity with a served chain', () => {
  const served = (k: string): string | undefined =>
    ({ RPC_URL_MAINNET: 'http://127.0.0.1:1/l1', RPC_URL_ARB: 'http://127.0.0.1:1/l2' })[k];

  it('OPTIONS preflight on /arb has the same status and CORS headers', async () => {
    const init = {
      method: 'OPTIONS',
      headers: { origin: 'https://example.org', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    };
    const a = await createServer(served, { root: siteRoot() }).request('/arb', init);
    const b = await createApp(served).request('/arb', init);
    expect(a.status).toBe(b.status);
    expect(a.headers.get('access-control-allow-origin')).toBe('*');
    for (const h of ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers']) {
      expect(a.headers.get(h), h).toBe(b.headers.get(h));
    }
  });

  it('malformed POST JSON on /arb gives the same status and body', async () => {
    const init = { method: 'POST', body: '{not json', headers: { 'content-type': 'application/json' } };
    const a = await createServer(served, { root: siteRoot() }).request('/arb', init);
    const b = await createApp(served).request('/arb', init);
    expect(b.status).toBe(400);
    expect(a.status).toBe(400);
    expect(await a.text()).toBe(await b.text());
  });
});

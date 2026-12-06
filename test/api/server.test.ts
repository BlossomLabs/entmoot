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
});

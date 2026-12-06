// CORS on the reviewer service: the Entmoot web app (and only it) may call it from the browser, send the x402
// payment header and read the x402 answer headers.
import type { x402ResourceServer } from '@x402/core/server';
import type { Client } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENTMOOT_ORIGIN, createApp, entmootOrigin } from '../../agents/reviewer/app.ts';
import { JobStore } from '../../agents/reviewer/jobs.ts';

const account = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

function app(entmootOrigin?: string) {
  return createApp({
    client: {} as Client,
    account,
    agentId: 7n,
    reviewRegistry: '0x0000000000000000000000000000000000000001',
    packageControllers: {} as any,
    priceUsdc: '1',
    x402: {} as x402ResourceServer,
    store: new JobStore(),
    job: {} as any,
    secrets: [],
    ...(entmootOrigin ? { entmootOrigin } : {}),
  }).app;
}

const preflight = (origin: string) =>
  new Request('http://reviewer.test/review', {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,payment-signature' },
  });

const list = (v: string | null) => (v ?? '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);

describe('reviewer CORS', () => {
  it('defaults to the hosted Entmoot origin', () => {
    expect(DEFAULT_ENTMOOT_ORIGIN).toBe('https://unruggable-durin.blossom.deno.net');
  });

  it('a preflight from the Entmoot origin gets the allow headers', async () => {
    const res = await app().fetch(preflight(DEFAULT_ENTMOOT_ORIGIN));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(DEFAULT_ENTMOOT_ORIGIN);
    expect(list(res.headers.get('access-control-allow-methods'))).toEqual(expect.arrayContaining(['get', 'post']));
    expect(list(res.headers.get('access-control-allow-headers'))).toEqual(expect.arrayContaining(['content-type', 'payment-signature', 'x-payment']));
    expect(list(res.headers.get('access-control-expose-headers'))).toEqual(expect.arrayContaining(['payment-required', 'payment-response']));
    // no cookies or auth: payments travel in a header the page builds itself
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('a preflight from another origin does not', async () => {
    const res = await app().fetch(preflight('https://evil.example'));
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-headers')).toBeNull();
    expect(res.headers.get('access-control-expose-headers')).toBeNull();
  });

  it('answers from the Entmoot origin carry the CORS headers; others do not', async () => {
    const a = app();
    const mine = await a.fetch(new Request('http://reviewer.test/', { headers: { origin: DEFAULT_ENTMOOT_ORIGIN } }));
    expect(mine.status).toBe(200);
    expect(mine.headers.get('access-control-allow-origin')).toBe(DEFAULT_ENTMOOT_ORIGIN);
    expect(list(mine.headers.get('access-control-expose-headers'))).toEqual(expect.arrayContaining(['payment-required']));
    expect(list(mine.headers.get('vary'))).toContain('origin');
    const bad = await a.fetch(new Request('http://reviewer.test/review', { method: 'POST', headers: { origin: DEFAULT_ENTMOOT_ORIGIN, 'content-type': 'application/json' }, body: '{}' }));
    expect(bad.status).toBe(400);
    expect(bad.headers.get('access-control-allow-origin')).toBe(DEFAULT_ENTMOOT_ORIGIN);
    const other = await a.fetch(new Request('http://reviewer.test/', { headers: { origin: 'https://evil.example' } }));
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    expect(list(other.headers.get('vary'))).toContain('origin');
  });

  it('the allowed origin is configurable (ENTMOOT_ORIGIN)', async () => {
    const a = app('http://localhost:5173');
    expect((await a.fetch(preflight('http://localhost:5173'))).headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect((await a.fetch(preflight(DEFAULT_ENTMOOT_ORIGIN))).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('ENTMOOT_ORIGIN must be exactly an http(s) origin; anything else fails at startup', () => {
    expect(entmootOrigin(undefined)).toBe(DEFAULT_ENTMOOT_ORIGIN);
    expect(entmootOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    for (const bad of ['https://entmoot.example/', 'https://entmoot.example/app', 'entmoot.example', '*', 'null', 'ftp://entmoot.example', 'https://ENTMOOT.example', ''])
      expect(() => entmootOrigin(bad), bad).toThrow(/ENTMOOT_ORIGIN/);
    expect(() => app('https://entmoot.example/')).toThrow(/ENTMOOT_ORIGIN/);
  });
});

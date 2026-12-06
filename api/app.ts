// One Hono app for the deployment: the Unruggable gateway at /arb, the cache-only /api, and the built site.
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Hono } from 'hono';
import { createApp, redact } from '../gateway/app.ts';
import { type Env, TARGETS } from '../gateway/rollup.ts';
import { health } from './health.ts';
import type { KvLike } from './kv.ts';
import { packageRoutes } from './packages/routes.ts';
import { reviewRoutes } from './reviews/routes.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

// The site must never be framed (clickjacking of the wallet buttons). Only frame-ancestors: a full CSP would have to
// allow Colibri's WASM and WalletConnect, and nothing here needs it.
const NO_FRAMING = { 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' };

async function readFileOrNull(path: string): Promise<Buffer | null> {
  try {
    if (!(await stat(path)).isFile()) return null;
    return await readFile(path);
  } catch {
    return null;
  }
}

export function createServer(env: Env, opts: { root?: string; log?: boolean; fetch?: typeof fetch; kv?: KvLike } = {}): Hono {
  const app = new Hono();
  const gateway = createApp(env, { log: opts.log });
  const secrets = Object.values(TARGETS).flatMap((t) => [env(t.l1Env), env(t.l2Env)]).filter((x): x is string => !!x);

  app.onError((err, c) => {
    if (opts.log) console.error(redact(String(err?.message ?? err), secrets));
    return c.json({ message: 'internal error' }, 500);
  });

  // Gateway. The CCIP-Read endpoint of chain <name> is POST /<name> (fixed in the deployed verifier), so those
  // exact paths go to the gateway untouched; anything below /arb/ is the gateway with the prefix removed.
  for (const name of Object.keys(TARGETS)) app.all(`/${name}`, (c) => gateway.fetch(c.req.raw));
  app.all('/arb/*', (c) => {
    const url = new URL(c.req.url);
    url.pathname = url.pathname.slice('/arb'.length);
    return gateway.fetch(new Request(url, c.req.raw));
  });

  app.route('/api', health);
  app.route('/api', packageRoutes(env, { kv: opts.kv, fetch: opts.fetch, log: opts.log }));
  app.route('/api', reviewRoutes(env, { kv: opts.kv }));
  app.all('/api/*', (c) => c.json({ message: 'not found' }, 404));

  const root = opts.root;
  if (root) {
    app.get('*', async (c) => {
      let path: string;
      try {
        path = normalize(decodeURIComponent(new URL(c.req.url).pathname));
      } catch {
        return c.notFound();
      }
      const file = join(root, path);
      if (file !== root && !file.startsWith(root + sep)) return c.notFound();
      // only /assets/ and known static extensions are files; dotted versions (/packages/dnp/prysm/1.2.3) are client routes
      const hasExt = path.startsWith('/assets/') || extname(path) in TYPES;
      // "/" is the prerendered page; other client routes get the SPA shell (React Router writes __spa-fallback.html)
      const body = await readFileOrNull(path === '/' ? join(root, 'index.html') : file) ??
        (hasExt ? null : (await readFileOrNull(join(root, '__spa-fallback.html'))) ?? (await readFileOrNull(join(root, 'index.html'))));
      if (!body) return c.notFound();
      const served = hasExt ? extname(path) : '.html';
      const headers: Record<string, string> = { 'content-type': TYPES[served] ?? 'application/octet-stream', ...NO_FRAMING };
      if (path.startsWith('/assets/')) headers['cache-control'] = 'public, max-age=31536000, immutable';
      return new Response(new Uint8Array(body), { headers });
    });
  }

  return app;
}

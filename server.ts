/// <reference lib="deno.ns" />
// Deno Deploy entrypoint: Hono serves the built site, the gateway at /arb and the cache-only /api.
import { createServer } from './api/app.ts';

const env = (k: string): string | undefined => Deno.env.get(k);
const app = createServer(env, {
  root: decodeURIComponent(new URL('./build/client', import.meta.url).pathname),
  log: true,
});

Deno.serve({ port: Number(env('PORT') ?? 8000) }, app.fetch);

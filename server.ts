/// <reference lib="deno.ns" />
// Deno Deploy entrypoint: Hono serves the built site, the gateway at /arb and the cache-only /api; the crons
// (api/crons.ts) run the APM copy bot (off until MIRROR_KEY is set) and the package and review indexers.
import { createServer } from './api/app.ts';
import { registerCrons } from './api/crons.ts';

const env = (k: string): string | undefined => Deno.env.get(k);
const kv = await Deno.openKv();
const app = createServer(env, {
  root: decodeURIComponent(new URL('./build/client', import.meta.url).pathname),
  log: true,
  kv,
});

registerCrons((name, schedule, handler) => Deno.cron(name, schedule, handler), { env, kv });

Deno.serve({ port: Number(env('PORT') ?? 8000) }, app.fetch);

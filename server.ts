/// <reference lib="deno.ns" />
// Deno Deploy entrypoint: Hono serves the built site, the gateway at /arb and the cache-only /api.
import { createServer } from './api/app.ts';
import { runPackageIndex } from './api/packages/index-job.ts';
import { runReviewIndex } from './api/reviews/index-job.ts';

const env = (k: string): string | undefined => Deno.env.get(k);
const kv = await Deno.openKv();
const app = createServer(env, {
  root: decodeURIComponent(new URL('./build/client', import.meta.url).pathname),
  log: true,
  kv,
});

Deno.cron('package-index', '*/10 * * * *', () => runPackageIndex(env, kv));
Deno.cron('review-index', '*/5 * * * *', () => runReviewIndex(env, kv));

Deno.serve({ port: Number(env('PORT') ?? 8000) }, app.fetch);

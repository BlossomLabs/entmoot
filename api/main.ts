/// <reference lib="deno.ns" />
// Local API for `deno task dev`: gateway + /api without the built site (Vite serves that and proxies here).
import { createServer } from './app.ts';
import { runPackageIndex } from './packages/index-job.ts';
import { runReviewIndex } from './reviews/index-job.ts';

const env = (k: string): string | undefined => Deno.env.get(k);
const kv = await Deno.openKv();
Deno.cron('package-index', '*/10 * * * *', () => runPackageIndex(env, kv));
Deno.cron('review-index', '*/5 * * * *', () => runReviewIndex(env, kv));
Deno.serve({ port: Number(env('PORT') ?? 8000) }, createServer(env, { log: true, kv }).fetch);

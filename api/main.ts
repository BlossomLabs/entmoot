/// <reference lib="deno.ns" />
// Local API for `deno task dev`: gateway + /api without the built site (Vite serves that and proxies here).
import { createServer } from './app.ts';

const env = (k: string): string | undefined => Deno.env.get(k);
Deno.serve({ port: Number(env('PORT') ?? 8000) }, createServer(env, { log: true }).fetch);

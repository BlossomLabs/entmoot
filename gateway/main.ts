// Gateway entrypoint for Deno Deploy (and local `deno task gateway` / `bun gateway/main.ts`).
// Env: RPC_URL_<L1>, RPC_URL_<L2> for each chain to serve (see gateway/README.md); PORT locally.
import { createApp, servedChains } from './app.ts';

declare const Deno: any;
declare const Bun: any;

const env = (k: string): string | undefined =>
  typeof Deno !== 'undefined' ? Deno.env.get(k) : (globalThis as any).process?.env?.[k];

const app = createApp(env, { log: true });
const port = Number(env('PORT') ?? 8000);
console.log(`gateway serving ${servedChains(env).map((c) => `/${c}`).join(', ') || '(no chains: set RPC_URL_* env)'}`);

if (typeof Deno !== 'undefined') {
  Deno.serve({ port }, app.fetch);
} else {
  Bun.serve({ port, fetch: app.fetch });
  console.log(`listening on http://localhost:${port}`);
}

// Hosted mirror (Deno Deploy): every 10 minutes copy new APM versions to the Arbitrum PackageControllers.
// Env: RPC_URL_MAINNET, RPC_URL_ARB, MIRROR_KEY, MIRROR_ADMIN (Blossom Safe: package admin, never the key),
// PACKAGE_CONTROLLER_DNP, PACKAGE_CONTROLLER_PUBLIC (optional MIRROR_CHUNK). Each pass pre-flights the roles before writing;
// the key must be a publisher only, never a namespace admin (ruling R18). Optional review hook: REVIEW_ENDPOINT, REVIEW_PAY_TO,
// REVIEW_BUDGET_USDC_PER_DAY (default 0 = off) and REVIEW_MAX_PRICE_USDC hire the reviewer with x402 for newly published versions (mirror/review.ts);
// signed payments are persisted in Deno KV before they are sent, so a restart keeps the budget (R20).
import { redact } from '../gateway/app.ts';
import { kvStore } from './review.ts';
import { secretsOf, sync } from './sync.ts';

declare const Deno: any;

const env = (k: string): string | undefined => Deno.env.get(k);
const reviewStore = kvStore(await Deno.openKv());
let running = false;

async function pass() {
  if (running) return console.log('mirror: previous pass still running, skipping');
  running = true;
  try {
    await sync(env, console.log, { reviewStore });
  } catch (e) {
    console.error('mirror: pass failed:', redact(String((e as Error)?.message ?? e), secretsOf(env)));
  } finally {
    running = false;
  }
}

Deno.cron('apm-mirror', '*/10 * * * *', pass);
console.log('mirror: scheduled apm-mirror every 10 minutes');

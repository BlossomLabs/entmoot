// Hosted mirror (Deno Deploy): every 10 minutes copy new APM versions to the Arbitrum registries.
// Env: RPC_URL_MAINNET, RPC_URL_ARB, MIRROR_KEY, MIRROR_ADMIN (Blossom Safe: repo admin, never the key),
// REGISTRY_DNP, REGISTRY_PUBLIC (optional MIRROR_CHUNK). Each pass pre-flights the roles before writing.
import { redact } from '../gateway/app.ts';
import { secretsOf, sync } from './sync.ts';

declare const Deno: any;

const env = (k: string): string | undefined => Deno.env.get(k);
let running = false;

async function pass() {
  if (running) return console.log('mirror: previous pass still running, skipping');
  running = true;
  try {
    await sync(env);
  } catch (e) {
    console.error('mirror: pass failed:', redact(String((e as Error)?.message ?? e), secretsOf(env)));
  } finally {
    running = false;
  }
}

Deno.cron('apm-mirror', '*/10 * * * *', pass);
console.log('mirror: scheduled apm-mirror every 10 minutes');

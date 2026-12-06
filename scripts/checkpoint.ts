// Build step: bake a recent finalized beacon checkpoint into the app as Colibri's trust anchor
// (`trusted_checkpoint`). Public checkpoint-sync endpoints block browser CORS, so the browser cannot
// fetch one itself without trusting the prover operator's own beacon endpoint.
//
// Usage: CHECKPOINT_BEACON_URL=<beacon API base> deno run -A scripts/checkpoint.ts
// The URL may carry a key; it is never printed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** Same shape as `Checkpoint` in app/lib/checkpoint.ts (not imported: that module uses Vite-only APIs). */
export type Checkpoint = { root: `0x${string}`; slot: number; fetchedAt: string };

const SLOTS_PER_EPOCH = 32;
export const CHECKPOINT_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'generated', 'checkpoint.json');

/** Latest finalized checkpoint from a standard beacon API (`/eth/v1/beacon/states/head/finality_checkpoints`). */
export async function fetchCheckpoint(
  beaconUrl: string,
  fetchFn: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): Promise<Checkpoint> {
  const url = new URL('eth/v1/beacon/states/head/finality_checkpoints', beaconUrl.endsWith('/') ? beaconUrl : beaconUrl + '/');
  let res: Response;
  try {
    res = await fetchFn(url.toString(), { headers: { accept: 'application/json' } });
  } catch {
    // the runtime's message can contain the URL (and a key in it)
    throw new Error('checkpoint: beacon API unreachable');
  }
  if (!res.ok) throw new Error(`checkpoint: beacon API answered HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { finalized?: { epoch?: unknown; root?: unknown } } };
  const { epoch, root } = body.data?.finalized ?? {};
  if (typeof root !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(root) || /^0x0{64}$/.test(root))
    throw new Error('checkpoint: beacon API returned no valid finalized root');
  if (typeof epoch !== 'string' || !/^\d+$/.test(epoch)) throw new Error('checkpoint: beacon API returned no finalized epoch');
  // A checkpoint is (epoch, root); its slot is the epoch's first slot.
  return { root: root.toLowerCase() as Checkpoint['root'], slot: Number(epoch) * SLOTS_PER_EPOCH, fetchedAt: now().toISOString() };
}

export function writeCheckpoint(file: string, cp: Checkpoint): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cp, null, 2) + '\n');
}

async function main(): Promise<void> {
  const beaconUrl = process.env.CHECKPOINT_BEACON_URL;
  if (!beaconUrl) throw new Error('checkpoint: set CHECKPOINT_BEACON_URL to a beacon API base URL');
  const cp = await fetchCheckpoint(beaconUrl);
  writeCheckpoint(CHECKPOINT_FILE, cp);
  console.log(`checkpoint: finalized root ${cp.root} at slot ${cp.slot}`);
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : 'checkpoint: failed');
    process.exit(1);
  });
}

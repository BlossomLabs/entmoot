// Build step: bake a recent finalized beacon checkpoint into the app as Colibri's trust anchor
// (`trusted_checkpoint`). Public checkpoint-sync endpoints block browser CORS, so the browser cannot
// fetch one itself without trusting the prover operator's own beacon endpoint.
//
// Usage: deno task checkpoint
// Source: CHECKPOINT_BEACON_URL (any beacon API base; may carry a key and is never printed), or by default
// the public checkpoint-sync provider DEFAULT_BEACON_URL. The build log says which one was used.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** Same shape as `Checkpoint` in app/lib/checkpoint.ts (not imported: that module uses Vite-only APIs). */
export type Checkpoint = { root: `0x${string}`; slot: number; fetchedAt: string };

const SLOTS_PER_EPOCH = 32;
/** beaconcha.in's public Checkpointz instance, also in Colibri's default checkpoint list. */
export const DEFAULT_BEACON_URL = 'https://sync-mainnet.beaconcha.in';
export const CHECKPOINT_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'generated', 'checkpoint.json');

/** Latest finalized checkpoint from a standard beacon API (`/eth/v1/beacon/states/head/finality_checkpoints`). */
export async function fetchCheckpoint(
  beaconUrl: string,
  fetchFn: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): Promise<Checkpoint> {
  // Append to the path and keep the query string: a provider key may live there.
  let url: URL;
  try {
    url = new URL(beaconUrl);
  } catch {
    throw new Error('checkpoint: the beacon API URL is not a valid URL'); // some runtimes echo the input
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/eth/v1/beacon/states/head/finality_checkpoints';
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

export async function runCheckpoint(opts: {
  env: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  file?: string;
  log?: (line: string) => void;
}): Promise<Checkpoint> {
  const log = opts.log ?? console.log;
  const custom = opts.env.CHECKPOINT_BEACON_URL;
  const beaconUrl = custom || DEFAULT_BEACON_URL;
  log(custom ? 'checkpoint: source CHECKPOINT_BEACON_URL' : `checkpoint: source default public provider ${DEFAULT_BEACON_URL}`);
  const cp = await fetchCheckpoint(beaconUrl, opts.fetchFn);
  writeCheckpoint(opts.file ?? CHECKPOINT_FILE, cp);
  log(`checkpoint: finalized root ${cp.root} at slot ${cp.slot}`);
  return cp;
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  runCheckpoint({ env: process.env }).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : 'checkpoint: failed');
    process.exit(1);
  });
}

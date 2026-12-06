import type { Hex } from 'viem';

/** A finalized beacon checkpoint, written at build time by `scripts/checkpoint.ts`. */
export type Checkpoint = { root: Hex; slot: number; fetchedAt: string };

/** After this, the baked trust anchor is old enough to be worth a rebuild. */
export const CHECKPOINT_MAX_AGE_DAYS = 14;

/** A 32-byte, non-zero beacon block root. */
export function isCheckpointRoot(root: unknown): root is Hex {
  return typeof root === 'string' && /^0x[0-9a-fA-F]{64}$/.test(root) && !/^0x0{64}$/.test(root);
}

/** Validates a checkpoint's shape. Throws instead of letting Colibri fall back to its own trust anchor. */
export function parseCheckpoint(value: unknown): Checkpoint {
  const { root, slot, fetchedAt } = (value ?? {}) as Partial<Record<keyof Checkpoint, unknown>>;
  if (!isCheckpointRoot(root)) throw new Error('checkpoint: root is not a 32-byte non-zero hex value');
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0) throw new Error('checkpoint: slot is not a block slot');
  if (typeof fetchedAt !== 'string' || Number.isNaN(Date.parse(fetchedAt))) throw new Error('checkpoint: fetchedAt is not a date');
  return { root, slot, fetchedAt };
}

/** The trust anchor baked into this build. Throws if the build did not run `scripts/checkpoint.ts` or the file is malformed. */
export function bakedCheckpoint(): Checkpoint {
  // Globbed rather than imported so a checkout without the generated file still builds and type-checks.
  // Inside the function so this module still loads outside Vite (the CLI passes its own checkpoint).
  const generated = import.meta.glob<unknown>('../generated/checkpoint.json', { eager: true, import: 'default' });
  const cp = generated['../generated/checkpoint.json'];
  if (!cp) throw new Error('app/generated/checkpoint.json is missing: run `deno task checkpoint` (part of `build`)');
  return parseCheckpoint(cp);
}

export function checkpointAgeWarning(cp: Checkpoint, now: Date = new Date()): string | undefined {
  const ageMs = now.getTime() - Date.parse(cp.fetchedAt);
  if (ageMs > CHECKPOINT_MAX_AGE_DAYS * 24 * 3600 * 1000)
    return `Entmoot: the baked Ethereum checkpoint was fetched ${cp.fetchedAt}, more than ${CHECKPOINT_MAX_AGE_DAYS} days ago; rebuild to refresh it`;
}

/** Called once at app start: a stale or missing trust anchor is worth a console warning. */
export function warnIfStaleCheckpoint(): void {
  try {
    const warning = checkpointAgeWarning(bakedCheckpoint());
    if (warning) console.warn(warning);
  } catch (e) {
    console.warn(`Entmoot: ${e instanceof Error ? e.message : 'no valid checkpoint'}; verified reads will fail`);
  }
}

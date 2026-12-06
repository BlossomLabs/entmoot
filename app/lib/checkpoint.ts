import type { Hex } from 'viem';

/** A finalized beacon checkpoint, written at build time by `scripts/checkpoint.ts`. */
export type Checkpoint = { root: Hex; slot: number; fetchedAt: string };

/** The trust anchor baked into this build. Throws if the build did not run `scripts/checkpoint.ts`. */
export function bakedCheckpoint(): Checkpoint {
  // Globbed rather than imported so a checkout without the generated file still builds and type-checks.
  // Inside the function so this module still loads outside Vite (the CLI passes its own checkpoint).
  const generated = import.meta.glob<Checkpoint>('../generated/checkpoint.json', { eager: true, import: 'default' });
  const cp = generated['../generated/checkpoint.json'];
  if (!cp) throw new Error('app/generated/checkpoint.json is missing: run `deno task checkpoint` (part of `build`)');
  return cp;
}

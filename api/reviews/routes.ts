// Review routes over the review index (a cache: the UI labels it "From Entmoot's index", not yet proven).
// Bigints are decimal strings. 503 until the cron has filled the index.
import { Hono } from 'hono';
import { type Hex, keccak256 } from 'viem';
import type { Env } from '../../gateway/rollup.ts';
import type { KvLike } from '../kv.ts';
import {
  type ClaimJson,
  type ReviewListJson,
  type ReviewerJson,
  type StoredPool,
  claimsKey,
  cursorKey,
  poolKey,
  releaseKey,
  reviewAddresses,
  reviewersPrefix,
} from './index-job.ts';

export type ReviewRoutesOptions = { kv?: KvLike };

/** Raw ENSIP-7 contenthash bytes as hex; bounded (real ones are under 100 bytes). */
const CONTENTHASH = /^0x(?:[0-9a-fA-F]{2}){1,256}$/;

export function reviewRoutes(env: Env, opts: ReviewRoutesOptions = {}): Hono {
  const app = new Hono();
  const notReady = (c: any) => c.json({ message: 'the review index has not been built yet' }, 503);

  /** The pool address (keys the index) and whether the cron has finished a scan; null when unavailable. */
  const ready = async (): Promise<{ kv: KvLike; pool: `0x${string}`; scanned: boolean } | null> => {
    const a = reviewAddresses(env);
    if (!opts.kv || 'error' in a) return null;
    return { kv: opts.kv, pool: a.pool, scanned: (await opts.kv.get(cursorKey(a.pool))).value != null };
  };

  const byRelease = (
    path: string,
    answer: (kv: KvLike, pool: `0x${string}`, rh: Hex) => Promise<{ value: unknown } | null>,
    empty: unknown,
  ) =>
    app.get(path, async (c) => {
      const ch = c.req.param('contenthash')!;
      if (!CONTENTHASH.test(ch)) return c.json({ message: 'contenthash must be hex bytes' }, 400);
      const r = await ready();
      if (!r || !r.scanned) return notReady(c);
      const out = await answer(r.kv, r.pool, keccak256(ch as Hex));
      return c.json((out ? out.value : empty) as any);
    });

  byRelease(
    '/reviews/:contenthash',
    async (kv, pool, rh) => {
      const s = (await kv.get<{ list?: ReviewListJson; refreshedAt?: number }>(releaseKey(pool, rh))).value;
      if (!s) return null;
      // attested, not read yet: same answer as an unknown release would be wrong, so say "not yet"
      if (!s.list) return { value: { reviews: [], unvetted: null, skipped: 0, indexedAt: null, pending: true } };
      return { value: { ...s.list, indexedAt: s.refreshedAt ?? null } };
    },
    { reviews: [], unvetted: 0, skipped: 0, indexedAt: null },
  );

  byRelease(
    '/claims/:contenthash',
    async (kv, pool, rh) => {
      const s = (await kv.get<{ claims: ClaimJson[] }>(claimsKey(pool, rh))).value;
      return s ? { value: s.claims } : null;
    },
    [],
  );

  app.get('/reviewers', async (c) => {
    const r = await ready();
    if (!r || !r.scanned) return notReady(c);
    const out: ReviewerJson[] = [];
    for await (const e of r.kv.list<any>({ prefix: reviewersPrefix(r.pool) })) {
      const s = e.value;
      // approved per the pool's logs and per the last read of the pool itself
      if (!s.approved || !s.data?.approved) continue;
      out.push({ ...s.data, ...(s.registration ? { registration: s.registration } : {}), recent: s.recent ?? [] });
    }
    out.sort((a, b) => (BigInt(a.agentId) < BigInt(b.agentId) ? -1 : 1));
    return c.json(out);
  });

  app.get('/pool', async (c) => {
    const a = reviewAddresses(env);
    if (!opts.kv || 'error' in a) return notReady(c);
    const s = (await opts.kv.get<StoredPool>(poolKey(a.pool))).value;
    if (!s) return notReady(c);
    return c.json({ ...s.pool, indexedAt: s.refreshedAt });
  });

  return app;
}

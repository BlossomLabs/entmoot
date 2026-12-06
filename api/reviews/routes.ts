// Review routes over the review index (a cache: the UI labels it "From Entmoot's index", not yet proven).
// Bigints are decimal strings. 503 until the cron has caught up with the chain once.
import { Hono } from 'hono';
import { type Hex, keccak256 } from 'viem';
import type { Env } from '../../gateway/rollup.ts';
import type { KvLike } from '../kv.ts';
import {
  type ClaimJson,
  type ReviewListJson,
  type ReviewerJson,
  type StoredPool,
  caughtUpKey,
  claimsKey,
  poolKey,
  releaseKey,
  reviewAddresses,
  reviewersPrefix,
} from './index-job.ts';

export type ReviewRoutesOptions = { kv?: KvLike };

/** Raw ENSIP-7 contenthash bytes as hex; bounded (real ones are under 100 bytes). */
const CONTENTHASH = /^0x(?:[0-9a-fA-F]{2}){1,256}$/;
/** Most contenthashes in one batch request: with real contenthashes (~82 URL bytes each) the URL stays near 4 KB. */
export const MAX_BATCH = 50;

/** Per release in a batch: the counts a version list shows. */
export type ReviewSummaryJson = { reviews: number; covered: boolean; openClaims: number; pending?: boolean };

type Stored = { list?: ReviewListJson; refreshedAt?: number; openClaims?: number };

export function reviewRoutes(env: Env, opts: ReviewRoutesOptions = {}): Hono {
  const app = new Hono();
  const notReady = (c: any) => c.json({ message: 'the review index is catching up with the chain' }, 503);

  /** The pool address (keys the index) and whether the cron has caught up once; null when unavailable. */
  const ready = async (): Promise<{ kv: KvLike; pool: `0x${string}`; scanned: boolean } | null> => {
    const a = reviewAddresses(env);
    if (!opts.kv || 'error' in a) return null;
    return { kv: opts.kv, pool: a.pool, scanned: (await opts.kv.get(caughtUpKey(a.pool))).value === true };
  };

  app.get('/reviews', async (c) => {
    const chs = c.req.queries('ch') ?? [];
    if (chs.length === 0 || chs.length > MAX_BATCH) return c.json({ message: `give 1 to ${MAX_BATCH} ch parameters` }, 400);
    if (!chs.every((x) => CONTENTHASH.test(x))) return c.json({ message: 'contenthash must be hex bytes' }, 400);
    const r = await ready();
    if (!r || !r.scanned) return notReady(c);
    const out: Record<string, ReviewSummaryJson> = {};
    for (const ch of new Set(chs.map((x) => x.toLowerCase()))) {
      const s = (await r.kv.get<Stored>(releaseKey(r.pool, keccak256(ch as Hex)))).value;
      const vetted = s?.list?.reviews.filter((x) => x.approvedAtAttestation) ?? [];
      out[ch] = {
        reviews: vetted.length,
        covered: vetted.some((x) => x.covered),
        openClaims: s?.openClaims ?? 0,
        ...(s && !s.list ? { pending: true } : {}),
      };
    }
    return c.json(out);
  });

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
      const s = (await kv.get<Stored>(releaseKey(pool, rh))).value;
      if (!s) return null;
      // attested, not read yet: same answer as an unknown release would be wrong, so say "not yet"
      if (!s.list) return { value: { reviews: [], unvetted: null, skipped: 0, indexedAt: null, openClaims: 0, pending: true } };
      return { value: { ...s.list, indexedAt: s.refreshedAt ?? null, openClaims: s.openClaims ?? 0 } };
    },
    { reviews: [], unvetted: 0, skipped: 0, indexedAt: null, openClaims: 0 },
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
    const r = await ready();
    if (!r || !r.scanned) return notReady(c);
    const s = (await r.kv.get<StoredPool>(poolKey(r.pool))).value;
    if (!s) return notReady(c);
    return c.json({ ...s.pool, indexedAt: s.refreshedAt });
  });

  return app;
}

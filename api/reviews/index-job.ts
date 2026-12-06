// Review index (cron `review-index`): a KV cache of reviews, claims, reviewers and the pool summary, read
// through reviews/read.ts. Like the package index, logs are read from a stored block cursor in chunks of at
// most 50,000 blocks, up to `confirmations` blocks below the head, and the cursor moves only after a chunk is
// applied and saved. The logs only say what changed (a release was attested or claimed, a reviewer was
// approved, a claim was settled); the values themselves come from reviews/read.ts. Each release and
// reviewer has its own KV entry. An approved reviewer's ERC-8004 registration file is read only from IPFS,
// CID-checked, size-capped and parsed with an allow-list.
// Values are read at the latest block while logs are only applied 64 blocks deep: a log marks what to re-read,
// the read itself may already include newer (even reorged-out) state. Fine for a cache labelled as one.
// Attestation spam: anyone can register an ERC-8004 agent and attest any bytes, so only an attestation by an
// agent the pool has approved (at some point) creates a release entry; other attestations only mark an
// existing entry. Releases whose last read had no reviews by ever-approved agents and no claims are re-read
// only when a log marks them, and at most `maxUnvettedPerRun` of them per run.
// A cache only: the UI labels everything from here "From Entmoot's index" (not yet proven).
import { CID } from 'multiformats/cid';
import { type Address, type Hex, type PublicClient, createPublicClient, http, isAddress, keccak256, parseAbi } from 'viem';
import arbitrum from '../../contracts/deployments/arbitrum.json' with { type: 'json' };
import { redact } from '../../gateway/app.ts';
import type { Env } from '../../gateway/rollup.ts';
import { ATTESTED_EVENT } from '../../reviews/abi.ts';
import { getClaims, getPool, getReviewer, getReviews } from '../../reviews/read.ts';
import type { ClaimView, Review, ReviewAddresses, Reviewer } from '../../reviews/types.ts';
import { DEFAULT_GATEWAY, type IpfsReadOptions, fetchVerifiedFile } from '../ipfs.ts';
import { type KvKey, type KvLike, type Lease, withLease } from '../kv.ts';

// ---------- wire types (bigints as decimal strings) ----------

export type ReviewJson = Omit<Review, 'agentId'> & { agentId: string };
export type ReviewListJson = { reviews: ReviewJson[]; unvetted: number | null; skipped: number };
export type ClaimJson = Omit<ClaimView, 'id'> & { id: string };
export type PoolJson = { balance: string; caps: Record<'critical' | 'high' | 'medium', string> };
export type Endpoint = { name?: string; url: string; version?: string };
/** Allow-listed fields of an ERC-8004 registration file (self-described by the agent). */
export type Registration = { name?: string; description?: string; endpoints: Endpoint[] };
export type RecentReview = { contenthash: Hex; verdict: 'pass' | 'problems'; timestamp: number };
export type ReviewerJson = Omit<Reviewer, 'agentId'> & { agentId: string; registration?: Registration; recent: RecentReview[] };

// ---------- KV layout ----------

type StoredRelease = {
  contenthash: Hex;
  due: boolean;
  refreshedAt?: number;
  list?: ReviewListJson;
  /** True counts; the stored claim list is capped. */
  openClaims?: number;
  claimsTotal?: number;
};
type StoredClaims = { claims: ClaimJson[]; open: number; total: number; refreshedAt: number };
type StoredReviewer = {
  agentId: string;
  /** From the pool's ReviewerApproval logs. */
  approved: boolean;
  due: boolean;
  refreshedAt?: number;
  data?: Omit<ReviewerJson, 'registration' | 'recent'>;
  registration?: Registration;
  /** The agentURI whose registration file `registration` was read from. */
  registrationFor?: string;
  recent: RecentReview[];
};
export type StoredPool = { pool: PoolJson; refreshedAt: number };

// Keys carry the pool address, so a redeployed pool starts a fresh index.
const P = 'review-index';
export const REVIEW_INDEX_LEASE: KvKey = [P, 'lease'];
const at = (pool: Address) => [P, pool.toLowerCase()] as const;
export const cursorKey = (pool: Address): KvKey => [...at(pool), 'cursor'];
/** Set once the cursor has reached head − confirmations; the routes answer 503 until then. */
export const caughtUpKey = (pool: Address): KvKey => [...at(pool), 'caught-up'];
export const poolKey = (pool: Address): KvKey => [...at(pool), 'pool'];
export const releasesPrefix = (pool: Address): KvKey => [...at(pool), 'release'];
export const releaseKey = (pool: Address, rh: Hex): KvKey => [...releasesPrefix(pool), rh.toLowerCase()];
export const claimsKey = (pool: Address, rh: Hex): KvKey => [...at(pool), 'claims', rh.toLowerCase()];
const claimReleaseKey = (pool: Address, claimId: bigint): KvKey => [...at(pool), 'claim-release', claimId.toString()];
export const reviewersPrefix = (pool: Address): KvKey => [...at(pool), 'reviewer'];
const reviewerKey = (pool: Address, agentId: bigint | string): KvKey => [...reviewersPrefix(pool), String(agentId)];

export const DEFAULT_CONFIRMATIONS = 64n;
const MAX_CHUNK = 50_000n;
/** Values change without a log too (coverage windows end, agentURIs change): re-read after this long. */
const DEFAULT_MAX_AGE_MS = 30 * 60_000;
const MAX_REPORT_URI = 300;
const MAX_AGENT_URI = 512;
const MAX_CLAIMS = 50;
const MAX_RECENT = 10;
export const MAX_REGISTRATION_BYTES = 64 * 1024;
const MAX_NAME = 80;
const MAX_DESCRIPTION = 500;
const MAX_ENDPOINTS = 10;
const MAX_ENDPOINT_NAME = 40;
const MAX_URL = 300;
const MAX_VERSION = 20;

const POOL_EVENTS = parseAbi([
  'event ReviewerApproval(uint256 indexed agentId, bool approved)',
  'event ClaimFiled(uint256 indexed claimId, bytes32 indexed releaseHash, address claimant, bytes32 evidenceHash)',
  'event ClaimAccepted(uint256 indexed claimId, uint8 severity, uint256 amount, uint256[] agentIds)',
  'event ClaimRejected(uint256 indexed claimId, string reasonURI)',
  'event Closed(bytes32 indexed releaseHash, uint256 indexed agentId)',
  'event FeedbackFailed(uint256 indexed claimId, uint256 indexed agentId)',
  'event CloseFeedbackFailed(bytes32 indexed releaseHash, uint256 indexed agentId)',
]);

export type ReviewIndexDeps = {
  kv: KvLike;
  client: PublicClient;
  /** `fromBlock` is the first block scanned when there is no cursor yet (the pool's deployment block). */
  addresses: ReviewAddresses & { fromBlock: bigint };
  /** Blocks per `eth_getLogs` (at most 50,000), here and in reviews/read.ts. */
  chunkSize?: bigint;
  /** Only blocks at least this deep are scanned for changes (default 64). */
  confirmations?: bigint;
  /** Reviewers and releases read at once. */
  concurrency?: number;
  /** Nothing new starts after this long; what was not reached stays due for the next run. */
  budgetMs?: number;
  leaseMs?: number;
  maxAgeMs?: number;
  /** Releases without reviews by ever-approved agents read per run (default 20). */
  maxUnvettedPerRun?: number;
  /** Claims stored per release (default 50); the counts stay exact. */
  maxClaims?: number;
  /** Clock in ms (tests). */
  now?: () => number;
  ipfs: IpfsReadOptions;
  log?: (msg: string) => void;
  /** Strings removed from logged errors (RPC URLs). */
  secrets?: string[];
};

class LeaseLost extends Error {}

export type ReviewIndexResult = { ran: false } | { ran: true; releases: number; reviewers: number };

/** Runs one index pass under the KV lease. */
export async function refreshReviewIndex(d: ReviewIndexDeps): Promise<ReviewIndexResult> {
  const log = d.log ?? (() => {});
  const why = (e: unknown) => redact(String((e as Error)?.message ?? e), d.secrets ?? []);
  const res = await withLease(d.kv, REVIEW_INDEX_LEASE, d.leaseMs ?? 4 * 60_000 + 30_000, async (lease) => {
    const now = d.now ?? Date.now;
    const r: Run = { d, lease, log, why, now, deadline: Date.now() + (d.budgetMs ?? 4 * 60_000), releases: 0, reviewers: 0 };
    try {
      await scanLogs(r);
      await refreshPool(r);
      await refreshReviewers(r);
      await refreshReleases(r);
    } catch (e) {
      if (e instanceof LeaseLost) log('review-index: lease lost, stopping without further writes');
      else log(`review-index: stopped: ${why(e)}`);
    }
    return { releases: r.releases, reviewers: r.reviewers };
  });
  return res.ran ? { ran: true, ...res.value } : { ran: false };
}

type Run = {
  d: ReviewIndexDeps;
  lease: Lease;
  log: (m: string) => void;
  why: (e: unknown) => string;
  now: () => number;
  deadline: number;
  releases: number;
  reviewers: number;
};

const chunkOf = (d: ReviewIndexDeps) => (d.chunkSize && d.chunkSize > 0n && d.chunkSize <= MAX_CHUNK ? d.chunkSize : MAX_CHUNK);
const readAddresses = (d: ReviewIndexDeps): ReviewAddresses => ({ ...d.addresses, logChunk: chunkOf(d) });

async function renew(r: Run) {
  if (!(await r.lease.renew())) throw new LeaseLost();
}

/** Applies new logs chunk by chunk: marks what changed as due and keeps each approved reviewer's recent reviews. */
async function scanLogs(r: Run) {
  const { d } = r;
  const { kv } = d;
  const { pool, registry } = d.addresses;
  const chunk = chunkOf(d);
  const stored = (await kv.get<string>(cursorKey(pool))).value;
  let next = stored != null ? BigInt(stored) : d.addresses.fromBlock;
  const head = (await d.client.getBlockNumber({ cacheTime: 0 })) - (d.confirmations ?? DEFAULT_CONFIRMATIONS);

  while (next <= head) {
    if (Date.now() > r.deadline) {
      r.log(`review-index: out of time at block ${next}, continuing next run`);
      break;
    }
    const to = next + chunk - 1n < head ? next + chunk - 1n : head;
    const [attested, poolLogs] = await Promise.all([
      d.client.getLogs({ address: registry, event: ATTESTED_EVENT, fromBlock: next, toBlock: to, strict: true }),
      d.client.getLogs({ address: pool, events: POOL_EVENTS, fromBlock: next, toBlock: to, strict: true }),
    ]);
    const all = ([...attested, ...poolLogs] as any[]).sort((a, b) =>
      a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
    );

    const releases = new Map<string, StoredRelease>();
    const reviewers = new Map<string, StoredReviewer | null>();
    const claimReleases = new Map<string, Hex>();
    const stamps = new Map<bigint, number>();
    let approvalsChanged = false;

    const release = async (rh: Hex, contenthash?: Hex): Promise<StoredRelease | undefined> => {
      const k = rh.toLowerCase();
      let s = releases.get(k) ?? (await kv.get<StoredRelease>(releaseKey(pool, rh))).value ?? undefined;
      if (!s && contenthash) s = { contenthash, due: true };
      if (s) releases.set(k, { ...s, due: true });
      return releases.get(k);
    };
    const reviewer = async (id: bigint): Promise<StoredReviewer | null> => {
      const k = id.toString();
      if (!reviewers.has(k)) reviewers.set(k, (await kv.get<StoredReviewer>(reviewerKey(pool, k))).value);
      return reviewers.get(k)!;
    };
    const touchReviewer = async (id: bigint) => {
      const s = await reviewer(id);
      if (s) reviewers.set(id.toString(), { ...s, due: true });
    };
    const claimRelease = async (claimId: bigint): Promise<Hex | null> =>
      claimReleases.get(claimId.toString()) ?? (await kv.get<Hex>(claimReleaseKey(pool, claimId))).value;
    const stamp = async (bn: bigint) => {
      if (!stamps.has(bn)) stamps.set(bn, Number((await d.client.getBlock({ blockNumber: bn })).timestamp));
      return stamps.get(bn)!;
    };

    for (const l of all) {
      const a = l.args;
      switch (l.eventName) {
        case 'Attested': {
          if (keccak256(a.contenthash) !== a.releaseHash) break; // the registry always emits a matching pair
          const s = await reviewer(a.agentId);
          // only agents the pool has approved create entries (the approved set is owner-bounded; attesters are
          // not); anyone else's attestation only marks a release already indexed (its unvetted count changed)
          await release(a.releaseHash, s ? a.contenthash : undefined);
          if (s) {
            const entry: RecentReview = { contenthash: a.contenthash, verdict: a.verdict === 0 ? 'pass' : 'problems', timestamp: await stamp(l.blockNumber) };
            const recent = [entry, ...s.recent.filter((x) => x.contenthash !== entry.contenthash)].slice(0, MAX_RECENT);
            reviewers.set(a.agentId.toString(), { ...s, recent, due: true });
          }
          break;
        }
        case 'ReviewerApproval': {
          const s = await reviewer(a.agentId);
          reviewers.set(a.agentId.toString(), { ...(s ?? { agentId: a.agentId.toString(), recent: [] }), approved: a.approved, due: true });
          approvalsChanged = true;
          break;
        }
        case 'ClaimFiled':
          claimReleases.set(a.claimId.toString(), a.releaseHash);
          await release(a.releaseHash);
          break;
        case 'ClaimAccepted':
        case 'ClaimRejected': {
          const rh = await claimRelease(a.claimId);
          if (rh) await release(rh);
          for (const id of a.agentIds ?? []) await touchReviewer(id);
          break;
        }
        case 'Closed':
        case 'CloseFeedbackFailed':
          await release(a.releaseHash);
          await touchReviewer(a.agentId);
          break;
        case 'FeedbackFailed':
          await touchReviewer(a.agentId);
          break;
      }
    }

    await renew(r);
    for (const [id, rh] of claimReleases) await kv.set(claimReleaseKey(pool, BigInt(id)), rh);
    for (const [k, s] of releases) await kv.set(releaseKey(pool, k as Hex), s);
    for (const [k, s] of reviewers) if (s) await kv.set(reviewerKey(pool, k), s);
    // approval changes who counts as vetted on every release
    if (approvalsChanged) {
      for await (const e of kv.list<StoredRelease>({ prefix: releasesPrefix(pool) })) {
        if (!e.value.due) await kv.set(e.key as KvKey, { ...e.value, due: true });
      }
    }
    await kv.set(cursorKey(pool), String(to + 1n));
    next = to + 1n;
  }
  if (next > head && !(await kv.get(caughtUpKey(pool))).value) {
    await renew(r);
    await kv.set(caughtUpKey(pool), true);
  }
}

async function refreshPool(r: Run) {
  const { d } = r;
  try {
    const p = await getPool(d.client, readAddresses(d));
    await renew(r);
    const pool: PoolJson = {
      balance: p.balance.toString(),
      caps: { critical: p.caps.critical.toString(), high: p.caps.high.toString(), medium: p.caps.medium.toString() },
    };
    await d.kv.set(poolKey(d.addresses.pool), { pool, refreshedAt: Date.now() } satisfies StoredPool);
  } catch (e) {
    if (e instanceof LeaseLost) throw e;
    r.log(`review-index: pool read failed: ${r.why(e)}`);
  }
}

const isDue = (s: { due: boolean; refreshedAt?: number }, maxAge: number, now: number) =>
  s.due || s.refreshedAt === undefined || now - s.refreshedAt > maxAge;
const oldestFirst = (a: { refreshedAt?: number }, b: { refreshedAt?: number }) => (a.refreshedAt ?? 0) - (b.refreshedAt ?? 0);

async function refreshReviewers(r: Run) {
  const { d } = r;
  const { kv } = d;
  const pool = d.addresses.pool;
  const now = r.now();
  const due: StoredReviewer[] = [];
  for await (const e of kv.list<StoredReviewer>({ prefix: reviewersPrefix(pool) })) {
    if (e.value.approved && isDue(e.value, d.maxAgeMs ?? DEFAULT_MAX_AGE_MS, now)) due.push(e.value);
  }
  due.sort(oldestFirst);
  const left = await eachUntil(due, d.concurrency ?? 4, r.deadline, async (s) => {
    let data: Reviewer;
    try {
      data = await getReviewer(d.client, readAddresses(d), BigInt(s.agentId));
    } catch (e) {
      r.log(`review-index: agent ${s.agentId}: read failed: ${r.why(e)}`);
      return;
    }
    const agentURI = displayURI(data.agentURI);
    let { registration, registrationFor } = s;
    if (registrationFor !== data.agentURI) {
      registration = undefined;
      registrationFor = undefined;
      const root = ipfsUri(data.agentURI);
      if (root) {
        try {
          const f = await fetchVerifiedFile(root.cid, root.path, MAX_REGISTRATION_BYTES, d.ipfs);
          registration = f.kind === 'file' ? parseRegistration(f.bytes) : undefined;
          registrationFor = data.agentURI;
        } catch (e) {
          r.log(`review-index: agent ${s.agentId}: registration file not read: ${r.why(e)}`);
        }
      } else registrationFor = data.agentURI; // not on IPFS: shown as a URI only, never fetched
    }
    await renew(r);
    const next: StoredReviewer = {
      ...s,
      due: false,
      refreshedAt: r.now(),
      data: { ...data, agentId: s.agentId, agentURI },
      registration,
      registrationFor,
    };
    if (!registration) delete next.registration;
    await kv.set(reviewerKey(pool, s.agentId), next);
    r.reviewers++;
  });
  if (left.length) r.log(`review-index: out of time, ${left.length} reviewer(s) left for the next run`);
}

async function refreshReleases(r: Run) {
  const { d } = r;
  const { kv } = d;
  const pool = d.addresses.pool;
  const now = r.now();
  const maxAge = d.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const vetted = (s: StoredRelease) => !!s.list && s.list.reviews.length > 0;
  const due: StoredRelease[] = [];
  for await (const e of kv.list<StoredRelease>({ prefix: releasesPrefix(pool) })) {
    const s = e.value;
    const coverEnded = s.list?.reviews.some((x) => x.covered && x.coveredUntil !== null && x.coveredUntil * 1000 <= now);
    // nothing ages in a release that had no reviews and no claims: only a log marks it again
    const ages = vetted(s) || (s.claimsTotal ?? 0) > 0;
    if (s.due || s.refreshedAt === undefined || (ages && now - s.refreshedAt > maxAge) || coverEnded) due.push(s);
  }
  // releases with reviews by approved agents first, then unread ones (only an approved agent's attestation
  // creates an entry), each oldest first; releases whose last read found none are capped per run and stay due
  const first = due.filter(vetted).sort(oldestFirst);
  const unread = due.filter((s) => !s.list);
  const rest = due.filter((s) => s.list && !vetted(s)).sort(oldestFirst);
  const cap = d.maxUnvettedPerRun ?? 20;
  if (rest.length > cap) r.log(`review-index: ${rest.length - cap} release(s) without approved reviews left for later runs`);
  const left = await eachUntil([...first, ...unread, ...rest.slice(0, cap)], d.concurrency ?? 4, r.deadline, async (s) => {
    let list: ReviewListJson;
    let claims: ClaimJson[];
    let open: number;
    let total: number;
    try {
      const [l, c] = await Promise.all([getReviews(d.client, readAddresses(d), s.contenthash), getClaims(d.client, readAddresses(d), s.contenthash)]);
      list = {
        reviews: l.reviews.map((x) => ({ ...x, agentId: x.agentId.toString(), reportURI: x.reportURI.length > MAX_REPORT_URI ? '' : x.reportURI })),
        unvetted: l.unvetted,
        skipped: l.skipped,
      };
      open = c.filter((x) => x.status === 'pending').length;
      total = c.length;
      // open claims first, then newest; bounded so one entry stays small
      claims = c
        .map((x) => ({ ...x, id: x.id.toString() }))
        .sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || Number(BigInt(b.id) - BigInt(a.id)))
        .slice(0, d.maxClaims ?? MAX_CLAIMS);
    } catch (e) {
      r.log(`review-index: release ${s.contenthash.slice(0, 20)}…: read failed: ${r.why(e)}`);
      return;
    }
    await renew(r);
    const at = r.now();
    const rh = keccak256(s.contenthash);
    await kv.set(claimsKey(pool, rh), { claims, open, total, refreshedAt: at } satisfies StoredClaims);
    await kv.set(releaseKey(pool, rh), {
      contenthash: s.contenthash,
      due: false,
      refreshedAt: at,
      list,
      openClaims: open,
      claimsTotal: total,
    } satisfies StoredRelease);
    r.releases++;
  });
  if (left.length) r.log(`review-index: out of time, ${left.length} release(s) left for the next run`);
}

/** `ipfs://<cid>[/path]` (also `ipfs://ipfs/<cid>`); anything else is not read. */
function ipfsUri(uri: string): { cid: CID; path: string } | undefined {
  const m = /^ipfs:\/\/(?:ipfs\/)?([a-zA-Z0-9]{1,128})(?:\/(.*))?$/.exec(uri);
  if (!m) return undefined;
  try {
    return { cid: CID.parse(m[1]!), path: (m[2] ?? '').replace(/\/+$/, '') };
  } catch {
    return undefined;
  }
}

/** C0/C1 controls, zero-width and direction marks (U+200B–U+200F), bidi embeddings and isolates. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Controls that become a space in text fields. */
const SPACES = /[\u0000-\u001f\u007f-\u009f]/g;

/** The agentURI as shown: controls and bidi characters removed, bounded. */
export function displayURI(uri: string): string {
  const s = uri.replace(CONTROL, '');
  return s.length > MAX_AGENT_URI ? `${s.slice(0, MAX_AGENT_URI)}…` : s;
}
const text = (x: unknown, max: number): string | undefined => {
  if (typeof x !== 'string') return undefined;
  // line breaks and other controls become spaces; invisible format characters are dropped
  const s = x.replace(SPACES, ' ').replace(CONTROL, '').trim().slice(0, max);
  return s || undefined;
};
const httpUrl = (x: unknown): string | undefined => {
  if (typeof x !== 'string' || x.length > MAX_URL) return undefined;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' || u.protocol === 'http:' ? x : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The fields Entmoot shows from an ERC-8004 registration file. Untrusted input: only `name`, `description` and
 * http(s) endpoints from `services` (or the older `endpoints`) are read, each bounded.
 */
export function parseRegistration(bytes: Uint8Array): Registration | undefined {
  let m: any;
  try {
    m = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return undefined;
  const list = Array.isArray(m.services) ? m.services : Array.isArray(m.endpoints) ? m.endpoints : [];
  const endpoints: Endpoint[] = [];
  for (const e of list) {
    if (endpoints.length >= MAX_ENDPOINTS) break;
    if (!e || typeof e !== 'object') continue;
    const url = httpUrl(e.endpoint);
    if (!url) continue;
    const name = text(e.name, MAX_ENDPOINT_NAME);
    const version = text(e.version, MAX_VERSION);
    endpoints.push({ ...(name ? { name } : {}), url, ...(version ? { version } : {}) });
  }
  const name = text(m.name, MAX_NAME);
  const description = text(m.description, MAX_DESCRIPTION);
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), endpoints };
}

/** Runs `f` over `items`, `limit` at a time, starting none after `deadline`; returns the items not started. */
async function eachUntil<T>(items: T[], limit: number, deadline: number, f: (x: T) => Promise<void>): Promise<T[]> {
  let i = 0;
  const worker = async () => {
    while (i < items.length && Date.now() <= deadline) await f(items[i++]!);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return items.slice(i);
}

// ---------- configuration ----------

/** Env names of the review contracts; unset ones default to contracts/deployments/arbitrum.json. */
export const REVIEW_ENV = { registry: 'REVIEW_REGISTRY', pool: 'BOUNTY_POOL', reputation: 'REPUTATION_REGISTRY', fromBlock: 'REVIEW_INDEX_FROM_BLOCK' } as const;

/** The review contracts the index reads: env overrides (a local fork), else the recorded Arbitrum One deployment. */
export function reviewAddresses(env: Env): (ReviewAddresses & { fromBlock: bigint }) | { error: string } {
  const pick = (k: keyof typeof REVIEW_ENV, fallback: string): Address | undefined => {
    const v = env(REVIEW_ENV[k]) ?? fallback;
    return isAddress(v) ? v : undefined;
  };
  const registry = pick('registry', arbitrum.reviewRegistry);
  const pool = pick('pool', arbitrum.bountyPool);
  const reputation = pick('reputation', arbitrum.reputation);
  if (!registry || !pool || !reputation) return { error: `${REVIEW_ENV.registry}, ${REVIEW_ENV.pool} and ${REVIEW_ENV.reputation} must be addresses` };
  const fb = env(REVIEW_ENV.fromBlock);
  if (fb !== undefined && !/^\d+$/.test(fb)) return { error: `${REVIEW_ENV.fromBlock} must be a block number` };
  return { registry, pool, reputation, fromBlock: BigInt(fb ?? arbitrum.fromBlock) };
}

/** The cron body for the server: reads env, runs one pass, logs (redacted) instead of throwing. */
export async function runReviewIndex(env: Env, kv: KvLike, opts: { log?: (m: string) => void; fetch?: typeof fetch } = {}): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const url = env('RPC_URL_ARB');
  const secrets = url ? [url] : [];
  try {
    if (!url) return log('review-index: skipped: RPC_URL_ARB not set');
    const addresses = reviewAddresses(env);
    if ('error' in addresses) return log(`review-index: skipped: ${addresses.error}`);
    const c = env('REVIEW_INDEX_CONFIRMATIONS');
    const client = createPublicClient({ transport: http(url, { timeout: 30_000, retryCount: 2 }) });
    const res = await refreshReviewIndex({
      kv,
      client,
      addresses,
      confirmations: c && /^\d+$/.test(c) ? BigInt(c) : DEFAULT_CONFIRMATIONS,
      ipfs: { gateway: env('IPFS_GATEWAY') ?? DEFAULT_GATEWAY, fetch: opts.fetch, timeoutMs: 20_000 },
      log,
      secrets,
    });
    log(res.ran ? `review-index: ${res.releases} release(s), ${res.reviewers} reviewer(s) refreshed` : 'review-index: another run holds the lease');
  } catch (e) {
    log(`review-index: failed: ${redact(String((e as Error)?.message ?? e), secrets)}`);
  }
}

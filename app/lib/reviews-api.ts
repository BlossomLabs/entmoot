// Entmoot's review index (api/reviews/routes.ts): reviews, claims, reviewers and the bounty pool, cached by a
// cron from plain Arbitrum reads. Nothing from here is verified in the browser: the UI always shows it with
// TrustLabel kind="not-yet-proven" ("From Entmoot's index"), and it never changes a release's verified status.
// It may shape hints in the UI, never claims (spec §10). Bigints arrive as decimal strings.
import { type Hex, formatUnits } from 'viem';
import { IndexError } from './index-api';

/** Mirrors api/reviews/index-job.ts. */
export type ReviewJson = {
  agentId: string;
  verdict: 'pass' | 'problems';
  timestamp: number;
  reportURI: string;
  approvedAtAttestation: boolean;
  covered: boolean;
  coveredUntil: number | null;
  missed: boolean;
  closed: boolean;
};
export type ReviewListJson = {
  reviews: ReviewJson[];
  unvetted: number | null;
  skipped: number;
  indexedAt: number | null;
  /** The release was attested but the index has not read it yet. */
  pending?: boolean;
  /** Exact count of pending claims (the claim list itself is capped). */
  openClaims?: number;
};
/** Per release, from the batch endpoint: what a version list shows. */
export type ReviewSummaryJson = { reviews: number; covered: boolean; openClaims: number; pending?: boolean };
export type ClaimJson = { id: string; releaseHash: Hex; claimant: Hex; evidenceHash: Hex; filedAt: number; status: 'pending' | 'accepted' | 'rejected' };
export type PoolJson = { balance: string; caps: Record<'critical' | 'high' | 'medium', string>; indexedAt?: number };
export type Endpoint = { name?: string; url: string; version?: string };
export type Registration = { name?: string; description?: string; endpoints: Endpoint[] };
export type RecentReview = { contenthash: Hex; verdict: 'pass' | 'problems'; timestamp: number };
export type ReviewerJson = {
  agentId: string;
  owner: Hex;
  agentURI: string;
  approved: boolean;
  reputation: { count: number; value: number };
  pool: { missed: number; feedbackFailed: number };
  registration?: Registration;
  recent: RecentReview[];
};

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { signal });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const message = (body as { message?: unknown } | undefined)?.message;
    throw new IndexError(typeof message === 'string' ? message : `HTTP ${res.status}`, res.status);
  }
  return body;
}

const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const bad = (what: string) => new IndexError(`the review index answered with something that is not ${what}`);

export async function fetchReviews(contenthash: Hex, signal?: AbortSignal): Promise<ReviewListJson> {
  const b = await getJson(`/api/reviews/${contenthash}`, signal);
  if (!obj(b) || !Array.isArray(b.reviews) || !b.reviews.every((r) => obj(r) && typeof r.agentId === 'string')) throw bad('a review list');
  return b as ReviewListJson;
}

/** Most contenthashes per batch request (api/reviews/routes.ts MAX_BATCH) and the longest batch URL asked for. */
export const BATCH_MAX = 50;
export const BATCH_URL_MAX = 4096;
const BATCH_PATH = '/api/reviews?';

/** Review counts of several releases: as few requests as fit 50 contenthashes and a ~4 KB URL each, merged. */
export async function fetchReviewsBatch(contenthashes: readonly string[], signal?: AbortSignal): Promise<Record<string, ReviewSummaryJson>> {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let length = BATCH_PATH.length;
  for (const ch of contenthashes) {
    const param = `ch=${encodeURIComponent(ch.toLowerCase())}`;
    const added = param.length + (chunk.length ? 1 : 0);
    if (chunk.length && (chunk.length >= BATCH_MAX || length + added > BATCH_URL_MAX)) {
      chunks.push(chunk);
      chunk = [];
      length = BATCH_PATH.length;
    }
    length += param.length + (chunk.length ? 1 : 0);
    chunk.push(param);
  }
  if (chunk.length) chunks.push(chunk);
  const answers = await Promise.all(
    chunks.map(async (c) => {
      const b = await getJson(`${BATCH_PATH}${c.join('&')}`, signal);
      if (!obj(b) || !Object.values(b).every((x) => obj(x) && typeof x.reviews === 'number')) throw bad('a review summary');
      return b as Record<string, ReviewSummaryJson>;
    }),
  );
  return Object.assign({}, ...answers);
}

export async function fetchClaims(contenthash: Hex, signal?: AbortSignal): Promise<ClaimJson[]> {
  const b = await getJson(`/api/claims/${contenthash}`, signal);
  if (!Array.isArray(b) || !b.every((c) => obj(c) && typeof c.status === 'string')) throw bad('a claim list');
  return b as ClaimJson[];
}

export async function fetchPool(signal?: AbortSignal): Promise<PoolJson> {
  const b = await getJson('/api/pool', signal);
  if (!obj(b) || typeof b.balance !== 'string' || !obj(b.caps)) throw bad('a pool summary');
  return b as PoolJson;
}

export async function fetchReviewers(signal?: AbortSignal): Promise<ReviewerJson[]> {
  const b = await getJson('/api/reviewers', signal);
  if (!Array.isArray(b) || !b.every((r) => obj(r) && typeof r.agentId === 'string' && obj(r.reputation) && obj(r.pool))) throw bad('a reviewer list');
  return b as ReviewerJson[];
}

/** USDC has 6 decimals. */
export const usdc = (amount: string | bigint) => `${formatUnits(BigInt(amount), 6)} USDC`;

/** Reviews by agents the pool had approved when they attested: the only ones the headline counts. */
export const vettedReviews = (list: ReviewListJson) => list.reviews.filter((r) => r.approvedAtAttestation);

/** The most a claim on this release could pay now (the critical cap, at most the balance), or 0 if no review is covered. */
export function atStake(list: ReviewListJson, pool: PoolJson): bigint {
  if (!vettedReviews(list).some((r) => r.covered)) return 0n;
  const balance = BigInt(pool.balance);
  const cap = BigInt(pool.caps.critical);
  return cap < balance ? cap : balance;
}

/**
 * The review line of a release, e.g. "Reviewed by 2 agents · 30 USDC at stake · no open claims". The stake or
 * claims part is left out while it is unknown.
 */
export function reviewLine(list: ReviewListJson, pool?: PoolJson, openClaims?: number): string {
  const n = vettedReviews(list).length;
  const parts = [n === 0 ? 'No reviews yet' : `Reviewed by ${n} agent${n === 1 ? '' : 's'}`];
  if (pool) {
    const stake = atStake(list, pool);
    parts.push(stake > 0n ? `${usdc(stake)} at stake` : 'not covered by the bounty');
  }
  if (openClaims !== undefined) {
    const open = openClaims;
    parts.push(open === 0 ? 'no open claims' : `${open} open claim${open === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

/** A unix time as YYYY-MM-DD (UTC). */
export const isoDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** A report link: http(s) as is, ipfs:// through the public gateway (a link, not a checked copy); otherwise none. */
export function reportHref(uri: string): string | undefined {
  const ipfs = /^ipfs:\/\/(?:ipfs\/)?([a-zA-Z0-9]{1,128}(?:\/[^\s?#]*)?)$/.exec(uri);
  if (ipfs) return `https://gateway.ipfs.dappnode.io/ipfs/${ipfs[1]}`;
  return isHttpUrl(uri) ? uri : undefined;
}

export function isHttpUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** A reviewer's display name: the registration's self-chosen name, or its ERC-8004 id. */
export const reviewerName = (r: Pick<ReviewerJson, 'agentId' | 'registration'> | undefined, agentId: string) =>
  r?.registration?.name ?? `Agent #${agentId}`;

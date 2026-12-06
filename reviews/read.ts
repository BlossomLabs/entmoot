import { type Client, type Hex, keccak256 } from 'viem';
import { getBlock, getLogs, readContract } from 'viem/actions';
import { redact } from '../gateway/app.ts';
import { ERC20_ABI, FEEDBACK_TAG, IDENTITY_ABI, POOL_ABI, REGISTRY_ABI, REPUTATION_ABI, SEVERITY } from './abi.ts';
import type { ClaimView, PoolView, Review, ReviewAddresses, Reviewer } from './types.ts';

export type { ClaimView, PoolView, Review, ReviewAddresses, Reviewer } from './types.ts';

const VERDICTS = ['pass', 'problems'] as const;
const CLAIM_STATUS = ['pending', 'accepted', 'rejected'] as const;

/** A release is identified by keccak256 of the raw ENSIP-7 contenthash bytes. */
export const releaseHash = (contenthash: Hex): Hex => keccak256(contenthash);

/** Rethrows with any URL (RPC URLs carry provider keys) removed from the message. */
async function safe<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e: any) {
    throw new Error(redact(String(e?.shortMessage ?? e?.message ?? e), []));
  }
}

export function getReviews(c: Client, a: ReviewAddresses, contenthash: Hex): Promise<Review[]> {
  return safe(async () => {
    const rh = releaseHash(contenthash);
    const reg = { address: a.registry, abi: REGISTRY_ABI } as const;
    const pool = { address: a.pool, abi: POOL_ABI } as const;
    const [agentIds, coverage, block] = await Promise.all([
      readContract(c, { ...reg, functionName: 'reviewersOf', args: [rh] }),
      readContract(c, { ...pool, functionName: 'COVERAGE' }),
      getBlock(c),
    ]);
    return Promise.all(
      agentIds.map(async (agentId) => {
        const [att, covered, missed, closed] = await Promise.all([
          readContract(c, { ...reg, functionName: 'attestation', args: [rh, agentId] }),
          readContract(c, { ...pool, functionName: 'isCovered', args: [rh, agentId, block.timestamp] }),
          readContract(c, { ...pool, functionName: 'missed', args: [rh, agentId] }),
          readContract(c, { ...pool, functionName: 'closed', args: [rh, agentId] }),
        ]);
        const timestamp = Number(att.timestamp);
        // covered at its own attestation time = Pass by a then-approved reviewer, whether or not expired
        const qualifies = await readContract(c, {
          ...pool,
          functionName: 'isCovered',
          args: [rh, agentId, BigInt(timestamp)],
        });
        return {
          agentId,
          verdict: VERDICTS[att.verdict],
          timestamp,
          reportURI: att.reportURI,
          covered,
          coveredUntil: qualifies ? timestamp + Number(coverage) : null,
          missed,
          closed,
        };
      }),
    );
  });
}

export function getReviewer(c: Client, a: ReviewAddresses, agentId: bigint): Promise<Reviewer> {
  return safe(async () => {
    const identity = await readContract(c, { address: a.registry, abi: REGISTRY_ABI, functionName: 'identity' });
    const [owner, agentURI, approved, summary, attested, failed] = await Promise.all([
      readContract(c, { address: identity, abi: IDENTITY_ABI, functionName: 'ownerOf', args: [agentId] }),
      readContract(c, { address: identity, abi: IDENTITY_ABI, functionName: 'tokenURI', args: [agentId] }),
      readContract(c, { address: a.pool, abi: POOL_ABI, functionName: 'isApproved', args: [agentId] }),
      // the client list must be non-empty: only feedback from the pool counts
      readContract(c, {
        address: a.reputation,
        abi: REPUTATION_ABI,
        functionName: 'getSummary',
        args: [agentId, [a.pool], FEEDBACK_TAG, ''],
      }),
      getLogs(c, {
        address: a.registry,
        event: REGISTRY_ABI[3],
        args: { agentId },
        fromBlock: a.fromBlock ?? 0n,
        toBlock: 'latest',
      }),
      getLogs(c, {
        address: a.pool,
        event: POOL_ABI.find((x) => x.type === 'event' && x.name === 'FeedbackFailed')!,
        args: { agentId },
        fromBlock: a.fromBlock ?? 0n,
        toBlock: 'latest',
      }),
    ]);
    const releases = [...new Set(attested.map((l) => l.args.releaseHash!))];
    const flags = await Promise.all(
      releases.map((rh) => readContract(c, { address: a.pool, abi: POOL_ABI, functionName: 'missed', args: [rh, agentId] })),
    );
    const [count, value, decimals] = summary;
    return {
      agentId,
      owner,
      agentURI,
      approved,
      reputation: { count: Number(count), value: Number(value) / 10 ** decimals },
      pool: { missed: flags.filter(Boolean).length, feedbackFailed: failed.length },
    };
  });
}

export function getClaims(c: Client, a: ReviewAddresses, contenthash: Hex): Promise<ClaimView[]> {
  return safe(async () => {
    const rh = releaseHash(contenthash);
    const n = Number(await readContract(c, { address: a.pool, abi: POOL_ABI, functionName: 'claimCount' }));
    const all = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        readContract(c, { address: a.pool, abi: POOL_ABI, functionName: 'claims', args: [BigInt(i)] }).then((x) => ({ id: BigInt(i), x })),
      ),
    );
    return all
      .filter(({ x }) => x.releaseHash === rh)
      .map(({ id, x }) => ({
        id,
        releaseHash: x.releaseHash,
        claimant: x.claimant,
        evidenceHash: x.evidenceHash,
        filedAt: Number(x.filedAt),
        status: CLAIM_STATUS[x.status],
      }));
  });
}

export function getPool(c: Client, a: ReviewAddresses): Promise<PoolView> {
  return safe(async () => {
    const pool = { address: a.pool, abi: POOL_ABI } as const;
    const usdc = await readContract(c, { ...pool, functionName: 'usdc' });
    const [balance, critical, high, medium] = await Promise.all([
      readContract(c, { address: usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [a.pool] }),
      readContract(c, { ...pool, functionName: 'cap', args: [SEVERITY.critical] }),
      readContract(c, { ...pool, functionName: 'cap', args: [SEVERITY.high] }),
      readContract(c, { ...pool, functionName: 'cap', args: [SEVERITY.medium] }),
    ]);
    return { balance, caps: { critical, high, medium } };
  });
}

const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** One-line summary for the CLI, e.g. "2 reviews, covered until 2027-03-06". */
export function reviewsLine(reviews: Review[]): string {
  if (reviews.length === 0) return 'no reviews';
  let s = `${reviews.length} review${reviews.length === 1 ? '' : 's'}`;
  const until = Math.max(0, ...reviews.filter((r) => r.covered && r.coveredUntil).map((r) => r.coveredUntil!));
  if (until) s += `, covered until ${day(until)}`;
  const problems = reviews.filter((r) => r.verdict === 'problems').length;
  if (problems) s += `, ${problems} reporting problems`;
  const missed = reviews.filter((r) => r.missed).length;
  if (missed) s += `, ${missed} missed an accepted claim`;
  return s;
}

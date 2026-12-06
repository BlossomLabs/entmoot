import { type AbiEvent, type Address, type Client, type Hex, keccak256 } from 'viem';
import { getBlock, getChainId, getCode, getLogs, multicall, readContract } from 'viem/actions';
import { redact } from '../gateway/app.ts';
import {
  ATTESTED_EVENT,
  CLAIM_FILED_EVENT,
  ERC20_ABI,
  FEEDBACK_FAILED_EVENT,
  FEEDBACK_TAG,
  IDENTITY_ABI,
  POOL_ABI,
  REGISTRY_ABI,
  REPUTATION_ABI,
  REVIEWER_APPROVAL_EVENT,
  SEVERITY,
} from './abi.ts';
import type { ClaimView, PoolView, Review, ReviewAddresses, ReviewList, Reviewer } from './types.ts';

export type { ClaimView, PoolView, Review, ReviewAddresses, ReviewList, Reviewer } from './types.ts';

const VERDICTS = ['pass', 'problems'] as const;
const CLAIM_STATUS = ['pending', 'accepted', 'rejected'] as const;
const LOCAL_CHAIN = 31337;
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const DEFAULT_CHUNK = 50_000n;
const DEFAULT_MAX_REVIEWERS = 50;

/** A release is identified by keccak256 of the raw ENSIP-7 contenthash bytes. */
export const releaseHash = (contenthash: Hex): Hex => keccak256(contenthash);

/** Rethrows with every URL (RPC URLs carry provider keys) removed from the message. */
async function safe<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e: any) {
    throw new Error(redact(String(e?.message ?? e), []));
  }
}

type Call = { address: Address; abi: any; functionName: string; args?: readonly unknown[] };
type Settled = { status: 'success'; result: any } | { status: 'failure'; error: unknown };

const hasMulticall = new WeakMap<Client, Promise<boolean>>();
async function probe(c: Client): Promise<boolean> {
  if (!hasMulticall.has(c)) hasMulticall.set(c, getCode(c, { address: MULTICALL3 }).then((x) => !!x && x !== '0x'));
  return hasMulticall.get(c)!;
}

/** Reads many calls; one failing call does not fail the others. Multicall3 when deployed. */
async function batch(c: Client, calls: Call[]): Promise<Settled[]> {
  if (calls.length === 0) return [];
  if (await probe(c)) {
    return (await multicall(c, { multicallAddress: MULTICALL3, allowFailure: true, batchSize: 16_384, contracts: calls } as any)) as Settled[];
  }
  return Promise.all(
    calls.map((x) =>
      readContract(c, x as any).then(
        (result): Settled => ({ status: 'success', result }),
        (error): Settled => ({ status: 'failure', error }),
      ),
    ),
  );
}

/** Deployment block to scan from. Public RPCs cap ranges, so it is mandatory off local anvil. */
async function scanStart(c: Client, a: ReviewAddresses): Promise<bigint> {
  if (a.fromBlock !== undefined) return a.fromBlock;
  if ((await getChainId(c)) !== LOCAL_CHAIN) throw new Error('addresses.fromBlock (deployment block) is required on this chain');
  return 0n;
}

/** eth_getLogs over [fromBlock, latest] in fixed windows. */
async function logsChunked(c: Client, a: ReviewAddresses, address: Address, event: AbiEvent, args: Record<string, unknown>) {
  const from = await scanStart(c, a);
  const latest = (await getBlock(c)).number;
  const step = a.logChunk ?? DEFAULT_CHUNK;
  const out: any[] = [];
  for (let s = from; s <= latest; s += step) {
    const e = s + step - 1n < latest ? s + step - 1n : latest;
    out.push(...(await getLogs(c, { address, event, args, fromBlock: s, toBlock: e } as any)));
  }
  return out;
}

/** Every agent the pool owner ever approved (owner-controlled, hence bounded). */
async function everApproved(c: Client, a: ReviewAddresses): Promise<Set<bigint>> {
  const logs = await logsChunked(c, a, a.pool, REVIEWER_APPROVAL_EVENT, {});
  return new Set(logs.filter((l) => l.args.approved).map((l) => l.args.agentId as bigint));
}

export function getReviews(c: Client, a: ReviewAddresses, contenthash: Hex): Promise<ReviewList> {
  return safe(async () => {
    await scanStart(c, a);
    const rh = releaseHash(contenthash);
    const reg = { address: a.registry, abi: REGISTRY_ABI } as const;
    const pool = { address: a.pool, abi: POOL_ABI } as const;
    const [attesters, coverage, block, approvedEver] = await Promise.all([
      readContract(c, { ...reg, functionName: 'reviewersOf', args: [rh] }),
      readContract(c, { ...pool, functionName: 'COVERAGE' }),
      getBlock(c),
      everApproved(c, a),
    ]);
    const vetted = attesters.filter((id) => approvedEver.has(id));
    const max = a.maxReviewers ?? DEFAULT_MAX_REVIEWERS;
    const chosen = vetted.slice(0, max);
    const t = block.timestamp;
    const res = await batch(
      c,
      chosen.flatMap((id) => [
        { ...reg, functionName: 'attestation', args: [rh, id] },
        { ...pool, functionName: 'isCovered', args: [rh, id, t] },
        { ...pool, functionName: 'missed', args: [rh, id] },
        { ...pool, functionName: 'closed', args: [rh, id] },
      ]),
    );
    // coverage eligibility is judged at each attestation's own timestamp (needs the attestation first)
    const atts = chosen.map((_, i) => (res[i * 4].status === 'success' ? res[i * 4].result : null));
    const elig = await batch(
      c,
      chosen.map((id, i) => ({ ...pool, functionName: 'isCovered', args: [rh, id, atts[i]?.timestamp ?? 0n] })),
    );
    const list: Review[] = [];
    let skipped = vetted.length - chosen.length;
    chosen.forEach((agentId, i) => {
      const r = res.slice(i * 4, i * 4 + 4);
      if (r.some((x) => x.status !== 'success') || elig[i].status !== 'success') return void skipped++;
      const att = atts[i];
      const timestamp = Number(att.timestamp);
      list.push({
        agentId,
        verdict: VERDICTS[att.verdict],
        timestamp,
        reportURI: att.reportURI,
        covered: r[1].result,
        coveredUntil: (elig[i] as any).result ? timestamp + Number(coverage) : null,
        missed: r[2].result,
        closed: r[3].result,
      });
    });
    return Object.assign(list, { unvetted: attesters.length - vetted.length, skipped });
  });
}

export function getReviewer(c: Client, a: ReviewAddresses, agentId: bigint): Promise<Reviewer> {
  return safe(async () => {
    await scanStart(c, a);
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
      logsChunked(c, a, a.registry, ATTESTED_EVENT, { agentId }),
      logsChunked(c, a, a.pool, FEEDBACK_FAILED_EVENT, { agentId }),
    ]);
    const releases = [...new Set(attested.map((l) => l.args.releaseHash as Hex))];
    const flags = await batch(
      c,
      releases.map((rh) => ({ address: a.pool, abi: POOL_ABI, functionName: 'missed', args: [rh, agentId] })),
    );
    const [count, value, decimals] = summary;
    return {
      agentId,
      owner,
      agentURI,
      approved,
      reputation: { count: Number(count), value: Number(value) / 10 ** decimals },
      pool: { missed: flags.filter((f) => f.status === 'success' && f.result).length, feedbackFailed: failed.length },
    };
  });
}

export function getClaims(c: Client, a: ReviewAddresses, contenthash: Hex): Promise<ClaimView[]> {
  return safe(async () => {
    const rh = releaseHash(contenthash);
    const filed = await logsChunked(c, a, a.pool, CLAIM_FILED_EVENT, { releaseHash: rh });
    const ids = filed.map((l) => l.args.claimId as bigint);
    const res = await batch(
      c,
      ids.map((id) => ({ address: a.pool, abi: POOL_ABI, functionName: 'claims', args: [id] })),
    );
    return res.map((r, i) => {
      if (r.status !== 'success') throw new Error(`claim ${ids[i]} unreadable`);
      const x = r.result;
      return {
        id: ids[i],
        releaseHash: x.releaseHash,
        claimant: x.claimant,
        evidenceHash: x.evidenceHash,
        filedAt: Number(x.filedAt),
        status: CLAIM_STATUS[x.status],
      };
    });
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

/** One-line summary for the CLI, e.g. "2 reviews, covered until 2027-03-06". Counts approved reviewers only. */
export function reviewsLine(reviews: Review[] & Partial<Pick<ReviewList, 'unvetted' | 'skipped'>>): string {
  const unvetted = reviews.unvetted ?? 0;
  const skipped = reviews.skipped ?? 0;
  const extra = (unvetted ? `, +${unvetted} unvetted` : '') + (skipped ? `, ${skipped} unreadable` : '');
  if (reviews.length === 0) return 'no reviews' + extra;
  let s = `${reviews.length} review${reviews.length === 1 ? '' : 's'}`;
  const until = Math.max(0, ...reviews.filter((r) => r.covered && r.coveredUntil).map((r) => r.coveredUntil!));
  if (until) s += `, covered until ${day(until)}`;
  const problems = reviews.filter((r) => r.verdict === 'problems').length;
  if (problems) s += `, ${problems} reporting ${problems === 1 ? 'problem' : 'problems'}`;
  const missed = reviews.filter((r) => r.missed).length;
  if (missed) s += `, ${missed} missed an accepted claim`;
  return s + extra;
}

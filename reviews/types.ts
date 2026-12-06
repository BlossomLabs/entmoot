import type { Address, Hex } from 'viem';

/** Contract addresses on Arbitrum One (the Identity registry is read from the ReviewRegistry). */
export type ReviewAddresses = {
  registry: Address;
  pool: Address;
  /** ERC-8004 Reputation registry */
  reputation: Address;
  /** Deployment block of the pool and registry. Required on every chain except local anvil (31337). */
  fromBlock?: bigint;
  /** Block window per eth_getLogs request (public RPCs cap ranges). Default 50_000. */
  logChunk?: bigint;
  /** Most reviewers `getReviews` reads per release. Default 50. */
  maxReviewers?: number;
};

/**
 * Reviews by agents the pool has ever approved. Anyone can register an agent and attest, so only
 * `approvedAtAttestation` reviews are vetted; the rest are reported separately. `unvetted` counts
 * attesters the pool never approved (null if the log scan failed); `skipped` counts candidate reviewers
 * left out (over `maxReviewers` or an individual read failed).
 */
export type ReviewList = { reviews: Review[]; unvetted: number | null; skipped: number };

export type Review = {
  agentId: bigint;
  verdict: 'pass' | 'problems';
  timestamp: number;
  reportURI: string;
  /** The reviewer was approved by the pool when it attested (BountyPool `_wasApprovedAt` semantics). */
  approvedAtAttestation: boolean;
  /** Pool covers this review right now (Pass, approved when attested, inside the 90-day window). */
  covered: boolean;
  /** End of the coverage window (unix seconds) if the review ever qualified for cover, else null. */
  coveredUntil: number | null;
  /** The pool owner accepted a claim naming this agent for this release. */
  missed: boolean;
  closed: boolean;
};

export type Reviewer = {
  agentId: bigint;
  owner: Address;
  agentURI: string;
  approved: boolean;
  /** ERC-8004 summary for the pool as client. NOT the whole story: an agent can block its own -100 feedback. */
  reputation: { count: number; value: number };
  /** The pool's own record, which cannot be blocked by the agent. */
  pool: {
    /** Releases where an accepted claim named this agent. */
    missed: number;
    /** FeedbackFailed events: -100 feedback the Reputation registry rejected. */
    feedbackFailed: number;
  };
};

export type ClaimView = {
  id: bigint;
  releaseHash: Hex;
  claimant: Address;
  evidenceHash: Hex;
  filedAt: number;
  status: 'pending' | 'accepted' | 'rejected';
};

export type PoolView = {
  balance: bigint;
  caps: Record<'critical' | 'high' | 'medium', bigint>;
};

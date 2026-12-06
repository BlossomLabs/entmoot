import type { Address, Hex } from 'viem';

/** Contract addresses on Arbitrum One (the Identity registry is read from the ReviewRegistry). */
export type ReviewAddresses = {
  registry: Address;
  pool: Address;
  /** ERC-8004 Reputation registry */
  reputation: Address;
  /** Block to start scanning events from (deployment block); defaults to 0. */
  fromBlock?: bigint;
};

export type Review = {
  agentId: bigint;
  verdict: 'pass' | 'problems';
  timestamp: number;
  reportURI: string;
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

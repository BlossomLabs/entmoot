// Build-time settings of the Entmoot app (spec §10 "Reviewers": `app/config` can pin a fallback reviewer).
// The fallback reviewer is offered when Entmoot's index lists no usable endpoint for it. Only public values belong
// here: VITE_* variables end up in the bundle.
import { type Address, getAddress, isAddress } from 'viem';

export type FallbackReviewer = { agentId: string; endpoint: string; payTo?: Address };

/**
 * VITE_REVIEWER_URL (the reviewer's POST /review URL) and VITE_REVIEWER_AGENT_ID (its ERC-8004 id), optionally
 * VITE_REVIEWER_PAY_TO (its agent wallet: payments to any other payee are refused). Undefined unless both are valid.
 */
export function fallbackReviewer(env: Record<string, string | undefined> = import.meta.env): FallbackReviewer | undefined {
  const url = env.VITE_REVIEWER_URL;
  const agentId = env.VITE_REVIEWER_AGENT_ID;
  const payTo = env.VITE_REVIEWER_PAY_TO;
  if (!url || !agentId || !/^\d{1,78}$/.test(agentId)) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
  } catch {
    return undefined;
  }
  return { agentId, endpoint: url.replace(/\/+$/, ''), ...(payTo && isAddress(payTo, { strict: false }) ? { payTo: getAddress(payTo) } : {}) };
}

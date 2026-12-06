// Review requests remembered in this browser (localStorage), one per reviewer and release under
// `review:<reviewerAgentId>:<contenthash>`, so a reload resumes the job and nothing is paid twice:
//   job        — the reviewer gave a job id (paid or free); polling resumes from it;
//   maybe-paid — a signed payment was sent and got no clear answer; its nonce is shown and nothing is re-signed;
//   refused    — the reviewer refused a signed payment (402); shown until the user asks again.
import type { Hex } from 'viem';
import type { Authorization, JobStatus } from './x402';

export type StoredJob =
  | { v: 1; state: 'job'; endpoint: string; jobId: string; paid: boolean; transaction?: Hex; last?: JobStatus }
  | { v: 1; state: 'maybe-paid'; endpoint: string; nonce: Hex; from: string; validBefore: string; status?: number; transaction?: Hex }
  | { v: 1; state: 'refused'; endpoint: string; nonce: Hex; validBefore: string; reason: string };

export const jobKey = (agentId: string, contenthash: Hex) => `review:${agentId}:${contenthash.toLowerCase()}`;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const httpUrl = (u: unknown): u is string => {
  if (typeof u !== 'string') return false;
  try {
    const p = new URL(u).protocol;
    return p === 'https:' || p === 'http:';
  } catch {
    return false;
  }
};

/** The stored request, or undefined when there is none or it is unreadable. */
export function loadJob(agentId: string, contenthash: Hex): StoredJob | undefined {
  let x: any;
  try {
    x = JSON.parse(storage()?.getItem(jobKey(agentId, contenthash)) ?? 'null');
  } catch {
    return undefined;
  }
  if (!x || x.v !== 1 || !httpUrl(x.endpoint)) return undefined;
  if (x.transaction !== undefined && !(typeof x.transaction === 'string' && HASH.test(x.transaction))) delete x.transaction;
  if (x.state === 'job' && typeof x.jobId === 'string' && x.jobId) return x;
  if ((x.state === 'maybe-paid' || x.state === 'refused') && HASH.test(x.nonce)) return x;
  return undefined;
}

/** A stored signed payment (maybe paid, or refused) whose authorization can still be used at `nowSec`. */
export function liveAuthorization(job: StoredJob | undefined, nowSec = Math.floor(Date.now() / 1000)): Extract<StoredJob, { state: 'maybe-paid' | 'refused' }> | undefined {
  return job && job.state !== 'job' && /^\d+$/.test(job.validBefore) && Number(job.validBefore) > nowSec ? job : undefined;
}

export function saveJob(agentId: string, contenthash: Hex, job: StoredJob): void {
  try {
    storage()?.setItem(jobKey(agentId, contenthash), JSON.stringify(job));
  } catch {
    // storage full or disabled: the page still works, a reload just forgets the request
  }
}

export function clearJob(agentId: string, contenthash: Hex): void {
  try {
    storage()?.removeItem(jobKey(agentId, contenthash));
  } catch {
    // ignore
  }
}

export const maybePaid = (endpoint: string, a: Authorization, more: { status?: number; transaction?: Hex } = {}): StoredJob => ({
  v: 1,
  state: 'maybe-paid',
  endpoint,
  nonce: a.nonce,
  from: a.from,
  validBefore: a.validBefore,
  ...(more.status !== undefined ? { status: more.status } : {}),
  ...(more.transaction ? { transaction: more.transaction } : {}),
});

// The copy bot's review hook (agent-reviews spec §4.6). After a hosted pass publishes new versions, the bot may
// hire the reviewer (POST <REVIEW_ENDPOINT>/review) with x402, paying in USDC on Arbitrum One from its own key,
// within REVIEW_BUDGET_USDC_PER_DAY (default 0 = off). Like the mirror's own state, the budget is read back from
// the chain on every pass, so it survives restarts: what the bot spent today is the USDC its wallet sent in the
// last 24 hours, plus every authorization it signed that is not settled yet and has not expired (ruling R19: a
// signed authorization counts from the moment it is signed, whatever the reviewer answers). Signed authorizations
// are reserved atomically against the budget and persisted in Deno KV before they are sent (R20, R21); only the
// hosted bot requests reviews. Each pass has a deadline; what is left is deferred to the next pass. Before signing, the
// requirements must name REVIEW_PAY_TO, native USDC on Arbitrum One, at most REVIEW_MAX_PRICE_USDC and a validity
// of at most 600 s. Any failure here is logged and never fails or blocks the pass.
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { type Address, type Client, type Hex, type LocalAccount, formatUnits, getAddress, isAddress, parseAbi, parseAbiItem, parseUnits } from 'viem';
import { getBlock, getBlockNumber, getLogs, readContract } from 'viem/actions';
import { redact } from '../gateway/app.ts';
import { versionLabel } from './arb.ts';
import type { Action } from './types.ts';

export const USDC_ARB: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
export const REVIEW_NETWORK = 'eip155:42161';
const NAME_SUFFIX = 'dappnode.blossomlabs.eth';
const DAY = 86_400n;
const DEFAULT_CHUNK = 50_000n;
const TIMEOUT_MS = 120_000;
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const AUTH_STATE = parseAbi(['function authorizationState(address authorizer, bytes32 nonce) view returns (bool)']);
/** Longest authorization validity the bot signs: an unsettled one stops counting once it has expired. */
export const MAX_TIMEOUT_SECONDS = 600;
const DEFAULT_MAX_PRICE = '1';

type Env = (key: string) => string | undefined;
export type ReviewConfig = { endpoint: string; budgetPerDay: bigint; payTo: Address; maxPrice: bigint };
export type ReviewResult = 'paid' | 'maybe-paid' | 'refused-after-signing' | 'attested' | 'running' | 'over-budget' | 'deferred' | 'failed';
export type ReviewSummary = { requested: number; paid: bigint; outcomes: { name: string; result: ReviewResult }[] };

const usdc = (env: Env, key: string, dflt: string): bigint => {
  const v = env(key) ?? dflt;
  if (!/^\d+(\.\d{1,6})?$/.test(v)) throw new Error(`${key} must be a USDC amount such as 5 or 2.5`);
  return parseUnits(v, 6);
};

/**
 * undefined = off (no endpoint, or a budget of 0). Throws on a malformed value, or when the budget is on and
 * REVIEW_PAY_TO (the reviewer's agent wallet, the only payee the bot signs for) is missing or invalid.
 * REVIEW_MAX_PRICE_USDC (default 1) is the most the bot signs for one review.
 */
export function reviewConfig(env: Env): ReviewConfig | undefined {
  const endpoint = env('REVIEW_ENDPOINT');
  const budgetPerDay = usdc(env, 'REVIEW_BUDGET_USDC_PER_DAY', '0');
  if (!endpoint || budgetPerDay === 0n) return undefined;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new Error('REVIEW_ENDPOINT must be an http(s) URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('REVIEW_ENDPOINT must be an http(s) URL');
  const payTo = env('REVIEW_PAY_TO');
  if (!payTo || !isAddress(payTo, { strict: false })) throw new Error('REVIEW_PAY_TO must be the reviewer\'s payTo address when the review budget is above 0');
  const maxPrice = usdc(env, 'REVIEW_MAX_PRICE_USDC', DEFAULT_MAX_PRICE);
  if (maxPrice === 0n) throw new Error('REVIEW_MAX_PRICE_USDC must be above 0');
  return { endpoint: endpoint.replace(/\/+$/, ''), budgetPerDay, payTo: getAddress(payTo), maxPrice };
}

export type Signed = { payer: Address; nonce: Hex; amount: bigint; validBefore: bigint };
/**
 * The review ledger: signed authorizations not yet known settled or expired, releases deferred to a later pass, and
 * how often each queued release was deferred because the reviewer was not ready for it (404, 503; F5).
 */
export type LedgerState = { signed: Signed[]; queue: string[]; retries?: Record<string, number> };

/**
 * Where the ledger lives (R20, R21): Deno KV for the hosted bot. `commit` writes only if the ledger is still at
 * `version` (what `load` returned) and returns false otherwise, so concurrent runners cannot overspend.
 */
export interface ReviewStore {
  load(): Promise<{ state: LedgerState; version: string | null }>;
  commit(state: LedgerState, version: string | null): Promise<boolean>;
}
type Stored = { signed: { payer: Address; nonce: Hex; amount: string; validBefore: string }[]; queue: string[]; retries?: Record<string, number> };
const toStored = (s: LedgerState): Stored => ({ signed: s.signed.map((x) => ({ ...x, amount: x.amount.toString(), validBefore: x.validBefore.toString() })), queue: s.queue, retries: s.retries ?? {} });
const fromStored = (s: Stored | null): LedgerState => ({
  signed: (s?.signed ?? []).map((x) => ({ ...x, amount: BigInt(x.amount), validBefore: BigInt(x.validBefore) })),
  queue: s?.queue ?? [],
  retries: s?.retries ?? {},
});
/** Passes a release is deferred for when the reviewer answers 404 or 503 before it is dropped (F5). */
export const NOT_READY_RETRIES = 1;
const QUEUE_MAX = 200;

/** In memory, with the same compare-and-set semantics (tests). */
export function memoryStore(): ReviewStore {
  let stored: Stored | null = null;
  let version = 0;
  return {
    load: async () => ({ state: fromStored(stored && structuredClone(stored)), version: String(version) }),
    commit: async (state, v) => {
      if (v !== String(version)) return false;
      stored = toStored(state);
      version++;
      return true;
    },
  };
}

type Kv = {
  get(key: unknown[]): Promise<{ value: unknown; versionstamp: string | null }>;
  atomic(): { check(c: { key: unknown[]; versionstamp: string | null }): any; set(key: unknown[], value: unknown): any; commit(): Promise<{ ok: boolean }> };
};

/** Deno KV (the hosted bot on Deno Deploy): one entry under ['mirror', 'review', 'ledger'], written with an atomic versionstamp check. */
export function kvStore(kv: Kv): ReviewStore {
  const key = ['mirror', 'review', 'ledger'];
  return {
    async load() {
      const e = await kv.get(key);
      return { state: fromStored(e.value as Stored | null), version: e.versionstamp };
    },
    async commit(state, version) {
      return (await kv.atomic().check({ key, versionstamp: version }).set(key, toStored(state)).commit()).ok;
    },
  };
}

/**
 * The budget ledger (R19-R21). Signed authorizations count until settled on chain (then the Transfer log counts
 * them) or expired. Every change is a compare-and-set on the store, retried on conflict.
 */
export class SignedLedger {
  constructor(
    private store: ReviewStore,
    private deps: {
      used: (payer: Address, nonce: Hex, block?: bigint) => Promise<boolean>;
      spent: (block?: bigint) => Promise<bigint>;
      /** The block both reads are pinned to, per check (P3); unpinned when absent. */
      block?: () => Promise<bigint>;
      now?: () => bigint;
    },
  ) {}
  private now() {
    return this.deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
  }
  private async live(list: Signed[], block: bigint | undefined) {
    const now = this.now();
    const out: Signed[] = [];
    for (const s of list) if (s.validBefore > now && !(await this.deps.used(s.payer, s.nonce, block))) out.push(s);
    return out;
  }
  /** Unsettled authorizations and today's on-chain spending, both read at one block, so a settlement is counted exactly once. */
  private async committed(list: Signed[]) {
    const block = await this.deps.block?.();
    const live = await this.live(list, block);
    const spent = await this.deps.spent(block);
    return { live, total: spent + live.reduce((n, x) => n + x.amount, 0n) };
  }
  private async update<T>(f: (s: LedgerState) => Promise<{ state: LedgerState; result: T }>): Promise<T> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { state, version } = await this.store.load();
      const r = await f(state);
      if (await this.store.commit(r.state, version)) return r.result;
    }
    throw new Error('ledger busy (too many concurrent updates)');
  }
  /** Budget left now. */
  async remaining(budget: bigint): Promise<bigint> {
    return budget - (await this.committed((await this.store.load()).state.signed)).total;
  }
  /** Atomically records `s` if it fits the budget (pruning settled and expired entries); false if it does not fit. */
  async reserve(s: Signed, budget: bigint): Promise<boolean> {
    return this.update(async (st) => {
      const { live, total } = await this.committed(st.signed);
      const fits = total + s.amount <= budget;
      return { state: { ...st, signed: fits ? [...live, s] : live }, result: fits };
    });
  }
  /** Takes the deferred releases out of the ledger. Retry counts are kept only for the releases taken now. */
  async takeQueue(): Promise<string[]> {
    return this.update(async (st) => {
      const retries = Object.fromEntries(Object.entries(st.retries ?? {}).filter(([n]) => st.queue.includes(n)));
      return { state: { ...st, queue: [], retries }, result: st.queue };
    });
  }
  /**
   * The reviewer was not ready for `name` (404: the name is not visible to it yet; 503: its wallet cannot pay gas).
   * Queues it for the next pass if it has retries left (`deferred`), otherwise forgets it (`dropped`).
   */
  async deferNotReady(name: string): Promise<{ outcome: 'deferred' | 'dropped'; retry: number }> {
    return this.update<{ outcome: 'deferred' | 'dropped'; retry: number }>(async (st) => {
      const retries = { ...(st.retries ?? {}) };
      const n = retries[name] ?? 0;
      if (n >= NOT_READY_RETRIES) {
        delete retries[name];
        return { state: { ...st, retries }, result: { outcome: 'dropped' as const, retry: n } };
      }
      retries[name] = n + 1;
      return { state: { ...st, queue: [...new Set([name, ...st.queue])].slice(0, QUEUE_MAX), retries }, result: { outcome: 'deferred' as const, retry: n + 1 } };
    });
  }
  /** Defers releases to a later pass (newest kept, at most 200). */
  async defer(names: string[]): Promise<void> {
    if (!names.length) return;
    await this.update(async (st) => ({ state: { ...st, queue: [...new Set([...names, ...st.queue])].slice(0, QUEUE_MAX) }, result: undefined }));
  }
}

/** Names of the versions published by `actions`, newest first (the end of each batch first). Tags are skipped. */
export function publishedNames(actions: Action[]): string[] {
  const names: string[] = [];
  for (const a of actions) {
    if (a.kind === 'tag') continue;
    for (const v of a.versions) names.push(`${versionLabel(v.version)}.${a.name}.${a.ns}.${NAME_SUFFIX}`);
  }
  return names.reverse();
}

/** First block whose timestamp is >= `t` (binary search; the chain's first block if all are newer). */
async function firstBlockAt(client: Client, t: bigint, latest: { number: bigint; timestamp: bigint }): Promise<bigint> {
  if (latest.timestamp < t) return latest.number + 1n;
  let lo = 0n;
  let hi = latest.number;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await getBlock(client, { blockNumber: mid })).timestamp < t) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/** USDC `payer` sent (to anyone) in the last 24 hours of chain time: the bot's review spending today. */
export async function spentToday(client: Client, payer: Address, o: { usdc?: Address; chunk?: bigint; block?: bigint } = {}): Promise<bigint> {
  const latest = await getBlock(client, o.block === undefined ? {} : { blockNumber: o.block });
  const from = await firstBlockAt(client, latest.timestamp - DAY, latest);
  const step = o.chunk ?? DEFAULT_CHUNK;
  let sum = 0n;
  for (let s = from; s <= latest.number; s += step) {
    const e = s + step - 1n < latest.number ? s + step - 1n : latest.number;
    const logs = await getLogs(client, { address: o.usdc ?? USDC_ARB, event: TRANSFER, args: { from: payer }, fromBlock: s, toBlock: e });
    for (const l of logs) sum += l.args.value ?? 0n;
  }
  return sum;
}

/** Why the bot will not sign these requirements, or undefined if it may (R19). */
function refusal(r: PaymentRequirements, cfg: ReviewConfig): string | undefined {
  if (r.network !== REVIEW_NETWORK) return `network ${r.network} is not ${REVIEW_NETWORK}`;
  if (r.asset?.toLowerCase() !== USDC_ARB.toLowerCase()) return 'asset is not native USDC';
  if (!isAddress(r.payTo ?? '', { strict: false }) || getAddress(r.payTo) !== cfg.payTo) return 'payTo is not REVIEW_PAY_TO';
  const t = r.maxTimeoutSeconds as unknown;
  if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > MAX_TIMEOUT_SECONDS) return `maxTimeoutSeconds is not an integer in 1..${MAX_TIMEOUT_SECONDS}`;
  if (!/^\d+$/.test(String(r.amount)) || BigInt(r.amount) === 0n) return 'invalid amount';
  if (BigInt(r.amount) > cfg.maxPrice) return `price ${formatUnits(BigInt(r.amount), 6)} USDC is above REVIEW_MAX_PRICE_USDC`;
  return undefined;
}

/** Why the signed authorization differs from what was checked, or undefined (R19, checked after signing). */
function signedMismatch(a: any, cfg: ReviewConfig, amount: bigint, payer: Address, nowSec: bigint): string | undefined {
  try {
    if (getAddress(a.from) !== getAddress(payer)) return 'signer';
    if (getAddress(a.to) !== cfg.payTo) return 'payee';
    if (BigInt(a.value) !== amount) return 'value';
    if (BigInt(a.validBefore) - nowSec > BigInt(MAX_TIMEOUT_SECONDS)) return 'validity';
    if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) return 'nonce';
  } catch {
    return 'malformed authorization';
  }
  return undefined;
}

/**
 * Requests a review of each name in turn, paying while the budget allows, until `deadline`. Stops at the first
 * price above what is left, or when the endpoint cannot be reached. Never throws.
 */
async function requestReviews(o: {
  names: string[];
  cfg: ReviewConfig;
  remaining: bigint;
  account: LocalAccount;
  ledger: SignedLedger;
  fetch: typeof globalThis.fetch;
  log: (m: string) => void;
  safe: (m: string) => string;
  deadline: number;
  /** Names that came from the deferred queue: if they end over budget they go back to it (P2). */
  queued: Set<string>;
  tamperSigned?: (authorization: any) => void;
}): Promise<ReviewSummary> {
  const { names, cfg, account, log, safe } = o;
  const payer = registerExactEvmScheme(new x402Client(), { signer: account as any });
  const outcomes: ReviewSummary['outcomes'] = [];
  let remaining = o.remaining;
  let paid = 0n;
  let requested = 0;
  const done = () => ({ requested, paid, outcomes });
  const post = (name: string, payment?: string) => {
    requested++;
    return o.fetch(`${cfg.endpoint}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(payment ? { 'payment-signature': payment } : {}) },
      body: JSON.stringify({ name }),
      // a request carrying a signed payment gets the full timeout: cutting it short only hides whether it settled (P1)
      signal: AbortSignal.timeout(payment ? TIMEOUT_MS : Math.max(1, Math.min(TIMEOUT_MS, o.deadline - Date.now()))),
    });
  };
  const overBudget = async (i: number) => {
    for (const name of names.slice(i)) outcomes.push({ name, result: 'over-budget' });
    log(`review: daily review budget reached (${formatUnits(cfg.budgetPerDay, 6)} USDC); ${names.length - i} release(s) not requested`);
    const back = names.slice(i).filter((n) => o.queued.has(n));
    if (back.length) {
      try {
        await o.ledger.defer(back);
      } catch (e: any) {
        log(`review: ${back.length} queued release(s) dropped (could not re-queue: ${safe(String(e?.message ?? e))})`);
      }
    }
    return done();
  };
  const defer = async (i: number, why: string) => {
    const rest = names.slice(i);
    for (const name of rest) outcomes.push({ name, result: 'deferred' });
    try {
      await o.ledger.defer(rest);
      log(`review: ${why}; ${rest.length} release(s) deferred to the next pass`);
    } catch (e: any) {
      log(`review: ${why}; ${rest.length} release(s) not requested (could not defer: ${safe(String(e?.message ?? e))})`);
    }
    return done();
  };
  const fail = (name: string, msg: string) => {
    outcomes.push({ name, result: 'failed' });
    log(`review: ${name}: ${msg}`);
  };

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (Date.now() >= o.deadline) return defer(i, 'deadline for this pass reached');
    if (remaining <= 0n) return overBudget(i);
    let res: Response;
    try {
      res = await post(name);
    } catch (e: any) {
      if (Date.now() >= o.deadline) return defer(i, 'deadline for this pass reached');
      // endpoint down or timing out: the rest of this pass would fail the same way
      fail(name, `request failed (${safe(String(e?.message ?? e))})`);
      return defer(i + 1, 'endpoint unreachable');
    }
    if (res.status === 200 || res.status === 202) {
      outcomes.push({ name, result: res.status === 200 ? 'attested' : 'running' });
      continue;
    }
    if (res.status === 404 || res.status === 503) {
      // not ready yet (name not visible to the reviewer, or its wallet low on gas): one retry on a later pass
      try {
        const d = await o.ledger.deferNotReady(name);
        if (d.outcome === 'deferred') {
          outcomes.push({ name, result: 'deferred' });
          log(`review: ${name}: reviewer answered HTTP ${res.status}; deferred to the next pass (retry ${d.retry} of ${NOT_READY_RETRIES})`);
        } else fail(name, `reviewer answered HTTP ${res.status} again; dropped after ${NOT_READY_RETRIES} retry`);
      } catch (e: any) {
        fail(name, `reviewer answered HTTP ${res.status}; not deferred (${safe(String(e?.message ?? e))})`);
      }
      continue;
    }
    if (res.status !== 402) {
      fail(name, `failed (HTTP ${res.status})`);
      continue;
    }
    let required: PaymentRequired;
    let req: PaymentRequirements;
    let amount: bigint;
    try {
      required = decodePaymentRequiredHeader(res.headers.get('payment-required') ?? '');
      const exact = (required.accepts ?? []).filter((r) => r.scheme === 'exact');
      if (!exact.length) throw new Error('no exact-scheme payment offered');
      const why = exact.map((r) => refusal(r, cfg));
      const ok = why.findIndex((w) => w === undefined);
      if (ok < 0) throw new Error(`refusing to sign: ${why.join('; ')}`);
      req = exact[ok];
      amount = BigInt(req.amount);
    } catch (e: any) {
      fail(name, `payment requirements failed (${safe(String(e?.message ?? e))})`);
      continue;
    }
    if (amount > remaining) return overBudget(i);
    let signature: string;
    let signed: Signed;
    try {
      const payload = await payer.createPaymentPayload({ ...required, accepts: [req] });
      const a = (payload.payload as any).authorization;
      o.tamperSigned?.(a);
      const bad = signedMismatch(a, cfg, amount, account.address, BigInt(Math.floor(Date.now() / 1000)));
      if (bad) {
        fail(name, `signed authorization does not match the checked requirements (${bad}); dropped unsent`);
        continue;
      }
      signed = { payer: getAddress(a.from), nonce: a.nonce, amount: BigInt(a.value), validBefore: BigInt(a.validBefore) };
      signature = encodePaymentSignatureHeader(payload);
    } catch (e: any) {
      fail(name, `signing the payment failed (${safe(String(e?.message ?? e))})`);
      continue;
    }
    // R19-R21: reserved atomically against the budget and persisted before it leaves the process
    let fits: boolean;
    try {
      fits = await o.ledger.reserve(signed, cfg.budgetPerDay);
    } catch (e: any) {
      fail(name, `could not reserve the signed payment (${safe(String(e?.message ?? e))}); not sent, no more requests this pass`);
      return defer(i + 1, 'stopped');
    }
    if (!fits) return overBudget(i);
    remaining -= signed.amount;
    paid += signed.amount;
    let status: number | undefined;
    try {
      status = (await post(name, signature)).status;
    } catch {
      status = undefined;
    }
    if (status === 202) {
      outcomes.push({ name, result: 'paid' });
      log(`review: ${name}: paid ${formatUnits(signed.amount, 6)} USDC, review requested`);
    } else if (status === 402) {
      // the payee refused a signed authorization it could still settle: counted, and no more requests this pass
      outcomes.push({ name, result: 'refused-after-signing' });
      log(`review: ${name}: the reviewer refused a signed payment (counted against the budget); no more requests this pass`);
      return defer(i + 1, 'stopped');
    } else {
      outcomes.push({ name, result: 'maybe-paid' });
      log(`review: ${name}: payment outcome unknown (${status === undefined ? 'no answer' : `HTTP ${status}`}); counted against the budget`);
      if (status === undefined) return defer(i + 1, 'stopped');
    }
  }
  return done();
}

/** Overall time the hook may take in one pass; what is left is deferred to the next pass (M1). */
export const REVIEW_DEADLINE_MS = 3 * 60 * 1000;

/**
 * Runs after a hosted pass (only the hosted bot calls it, with its KV ledger: R21). Returns what was requested and
 * paid. Never throws: every failure (config, ledger, endpoint, x402) is logged. Releases deferred by an earlier
 * pass come after the ones just published. `spent` (on-chain spending today), `used` (authorizationState) and
 * `fetch` default to the chain and the global fetch.
 */
export async function reviewPublished(
  env: Env,
  o: {
    arb: Client;
    account: LocalAccount;
    actions: Action[];
    log: (m: string) => void;
    store: ReviewStore;
    fetch?: typeof globalThis.fetch;
    spent?: (block?: bigint) => Promise<bigint>;
    used?: (payer: Address, nonce: Hex, block?: bigint) => Promise<boolean>;
    block?: () => Promise<bigint>;
    secrets?: string[];
    deadlineMs?: number;
    /** Tests only: alters the signed authorization before the post-signing check. */
    tamperSigned?: (authorization: any) => void;
  },
): Promise<ReviewSummary> {
  const none: ReviewSummary = { requested: 0, paid: 0n, outcomes: [] };
  const deadline = Date.now() + (o.deadlineMs ?? REVIEW_DEADLINE_MS);
  const secrets = [...(o.secrets ?? []), env('REVIEW_ENDPOINT') ?? ''].filter(Boolean);
  const safe = (m: string) => redact(m, secrets);
  try {
    let cfg: ReviewConfig | undefined;
    try {
      cfg = reviewConfig(env);
    } catch (e: any) {
      o.log(`review: off: ${safe(String(e?.message ?? e))}`);
      return none;
    }
    if (!cfg) return none;
    const used =
      o.used ??
      ((payer: Address, nonce: Hex, block?: bigint) =>
        readContract(o.arb, { address: USDC_ARB, abi: AUTH_STATE, functionName: 'authorizationState', args: [payer, nonce], ...(block === undefined ? {} : { blockNumber: block }) }));
    const spent = o.spent ?? ((block?: bigint) => spentToday(o.arb, o.account.address, { block }));
    const ledger = new SignedLedger(o.store, { used, spent, block: o.block ?? (() => getBlockNumber(o.arb)) });
    let remaining: bigint;
    let names: string[];
    let taken: string[] = [];
    try {
      const queued = (await o.store.load()).state.queue;
      if (publishedNames(o.actions).length === 0 && queued.length === 0) return none;
      remaining = await ledger.remaining(cfg.budgetPerDay);
      taken = queued.length ? await ledger.takeQueue() : [];
      names = [...new Set([...publishedNames(o.actions), ...taken])];
    } catch (e: any) {
      o.log(`review: budget unknown (${safe(String(e?.message ?? e))}); no review requested this pass`);
      return none;
    }
    return await requestReviews({ names, cfg, remaining, account: o.account, ledger, fetch: o.fetch ?? globalThis.fetch, log: o.log, safe, deadline, queued: new Set(taken.filter((n) => !publishedNames(o.actions).includes(n))), tamperSigned: o.tamperSigned });
  } catch (e: any) {
    o.log(`review: hook failed (${safe(String(e?.message ?? e))})`);
    return none;
  }
}

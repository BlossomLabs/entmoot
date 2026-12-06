// The copy bot's review hook (agent-reviews spec §4.6). After a hosted pass publishes new versions, the bot may
// hire the reviewer (POST <REVIEW_ENDPOINT>/review) with x402, paying in USDC on Arbitrum One from its own key,
// within REVIEW_BUDGET_USDC_PER_DAY (default 0 = off). Like the mirror's own state, the budget is read back from
// the chain on every pass, so it survives restarts: what the bot spent today is the USDC its wallet sent in the
// last 24 hours, plus every authorization it signed that is not settled yet and has not expired (ruling R19: a
// signed authorization counts from the moment it is signed, whatever the reviewer answers). Before signing, the
// requirements must name REVIEW_PAY_TO, native USDC on Arbitrum One, at most REVIEW_MAX_PRICE_USDC and a validity
// of at most 600 s. Any failure here is logged and never fails or blocks the pass.
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { type Address, type Client, type Hex, type LocalAccount, formatUnits, getAddress, isAddress, parseAbi, parseAbiItem, parseUnits } from 'viem';
import { getBlock, getLogs, readContract } from 'viem/actions';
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
export type ReviewResult = 'paid' | 'maybe-paid' | 'refused-after-signing' | 'attested' | 'running' | 'over-budget' | 'failed';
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

type Signed = { payer: Address; nonce: Hex; amount: bigint; validBefore: bigint };

/**
 * Authorizations the bot signed that may still be settled (R19). Until its transfer is on chain (then the Transfer
 * log counts it) or it expires, each one counts against the budget. Kept for the process's life; a restart forgets
 * only authorizations signed in the last MAX_TIMEOUT_SECONDS that are still unsettled.
 */
export class SignedAuthorizations {
  private list: Signed[] = [];
  add(s: Signed) {
    this.list.push(s);
  }
  /** Sum of the signed authorizations neither used on chain nor expired at `nowSec`. */
  async outstanding(used: (payer: Address, nonce: Hex) => Promise<boolean>, nowSec = BigInt(Math.floor(Date.now() / 1000))): Promise<bigint> {
    const live: Signed[] = [];
    for (const s of this.list) if (s.validBefore > nowSec && !(await used(s.payer, s.nonce))) live.push(s);
    this.list = live;
    return live.reduce((n, s) => n + s.amount, 0n);
  }
}

/** The copy bot's ledger of signed authorizations (one per process). */
export const botAuthorizations = new SignedAuthorizations();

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
export async function spentToday(client: Client, payer: Address, o: { usdc?: Address; chunk?: bigint } = {}): Promise<bigint> {
  const latest = await getBlock(client);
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
  if (!(Number(r.maxTimeoutSeconds) > 0 && Number(r.maxTimeoutSeconds) <= MAX_TIMEOUT_SECONDS)) return `maxTimeoutSeconds is not in 1..${MAX_TIMEOUT_SECONDS}`;
  if (!/^\d+$/.test(String(r.amount)) || BigInt(r.amount) === 0n) return 'invalid amount';
  if (BigInt(r.amount) > cfg.maxPrice) return `price ${formatUnits(BigInt(r.amount), 6)} USDC is above REVIEW_MAX_PRICE_USDC`;
  return undefined;
}

/**
 * Requests a review of each name in turn, paying while the budget allows. Stops at the first price above what is
 * left, or when the endpoint cannot be reached. Never throws.
 */
async function requestReviews(o: {
  names: string[];
  cfg: ReviewConfig;
  remaining: bigint;
  account: LocalAccount;
  signed: SignedAuthorizations;
  fetch: typeof globalThis.fetch;
  log: (m: string) => void;
  safe: (m: string) => string;
}): Promise<ReviewSummary> {
  const { names, cfg, account, log, safe } = o;
  const payer = registerExactEvmScheme(new x402Client(), { signer: account as any });
  const outcomes: ReviewSummary['outcomes'] = [];
  let remaining = o.remaining;
  let paid = 0n;
  let requested = 0;
  const post = (name: string, payment?: string) => {
    requested++;
    return o.fetch(`${cfg.endpoint}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(payment ? { 'payment-signature': payment } : {}) },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  };
  const overBudget = (i: number) => {
    for (const name of names.slice(i)) outcomes.push({ name, result: 'over-budget' });
    log(`review: daily review budget reached (${formatUnits(cfg.budgetPerDay, 6)} USDC); ${names.length - i} release(s) not requested`);
  };

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (remaining <= 0n) return overBudget(i), { requested, paid, outcomes };
    let res: Response;
    try {
      res = await post(name);
    } catch (e: any) {
      // endpoint down or timing out: the rest of this pass would fail the same way
      outcomes.push({ name, result: 'failed' });
      log(`review: ${name}: request failed (${safe(String(e?.message ?? e))}); no more requests this pass`);
      return { requested, paid, outcomes };
    }
    if (res.status === 200 || res.status === 202) {
      outcomes.push({ name, result: res.status === 200 ? 'attested' : 'running' });
      continue;
    }
    if (res.status !== 402) {
      outcomes.push({ name, result: 'failed' });
      log(`review: ${name}: failed (HTTP ${res.status})`);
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
      outcomes.push({ name, result: 'failed' });
      log(`review: ${name}: payment requirements failed (${safe(String(e?.message ?? e))})`);
      continue;
    }
    if (amount > remaining) return overBudget(i), { requested, paid, outcomes };
    let signature: string;
    try {
      const payload = await payer.createPaymentPayload({ ...required, accepts: [req] });
      const a = (payload.payload as any).authorization;
      // R19: counted from the moment it is signed, whatever happens next
      o.signed.add({ payer: account.address, nonce: a.nonce, amount, validBefore: BigInt(a.validBefore) });
      remaining -= amount;
      paid += amount;
      signature = encodePaymentSignatureHeader(payload);
    } catch (e: any) {
      outcomes.push({ name, result: 'failed' });
      log(`review: ${name}: signing the payment failed (${safe(String(e?.message ?? e))})`);
      continue;
    }
    let status: number | undefined;
    try {
      status = (await post(name, signature)).status;
    } catch {
      status = undefined;
    }
    if (status === 202) {
      outcomes.push({ name, result: 'paid' });
      log(`review: ${name}: paid ${formatUnits(amount, 6)} USDC, review requested`);
    } else if (status === 402) {
      // the payee refused a signed authorization it could still settle: counted, and no more requests this pass
      outcomes.push({ name, result: 'refused-after-signing' });
      log(`review: ${name}: the reviewer refused a signed payment (counted against the budget); no more requests this pass`);
      return { requested, paid, outcomes };
    } else {
      outcomes.push({ name, result: 'maybe-paid' });
      log(`review: ${name}: payment outcome unknown (${status === undefined ? 'no answer' : `HTTP ${status}`}); counted against the budget`);
      if (status === undefined) return { requested, paid, outcomes };
    }
  }
  return { requested, paid, outcomes };
}

/**
 * Runs after a hosted pass: what was requested and paid (nothing when off or nothing was published). Never throws:
 * every failure (config, ledger read, endpoint, x402) is logged. `spent` (on-chain spending today), `used`
 * (authorizationState) and `fetch` default to the chain and the global fetch; `signed` to the process's ledger.
 */
export async function reviewPublished(
  env: Env,
  o: {
    arb: Client;
    account: LocalAccount;
    actions: Action[];
    log: (m: string) => void;
    fetch?: typeof globalThis.fetch;
    spent?: () => Promise<bigint>;
    used?: (payer: Address, nonce: Hex) => Promise<boolean>;
    signed?: SignedAuthorizations;
    secrets?: string[];
  },
): Promise<ReviewSummary> {
  const none: ReviewSummary = { requested: 0, paid: 0n, outcomes: [] };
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
    const names = publishedNames(o.actions);
    if (!cfg || names.length === 0) return none;
    const signed = o.signed ?? botAuthorizations;
    const used =
      o.used ?? ((payer: Address, nonce: Hex) => readContract(o.arb, { address: USDC_ARB, abi: AUTH_STATE, functionName: 'authorizationState', args: [payer, nonce] }));
    let spent: bigint;
    try {
      spent = (await (o.spent ?? (() => spentToday(o.arb, o.account.address)))()) + (await signed.outstanding(used));
    } catch (e: any) {
      o.log(`review: budget unknown (${safe(String(e?.message ?? e))}); no review requested this pass`);
      return none;
    }
    return await requestReviews({ names, cfg, remaining: cfg.budgetPerDay - spent, account: o.account, signed, fetch: o.fetch ?? globalThis.fetch, log: o.log, safe });
  } catch (e: any) {
    o.log(`review: hook failed (${safe(String(e?.message ?? e))})`);
    return none;
  }
}

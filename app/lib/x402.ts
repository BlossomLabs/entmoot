// Paying a reviewer agent from the browser (spec §6 screen 5, §10 "Reviewers"): x402 version 2, scheme `exact`,
// USDC on Arbitrum One through an EIP-3009 `transferWithAuthorization` signed in the connected wallet. The client is
// hand-built (viem typed data through the wallet), mirroring the copy bot's checks (mirror/review.ts):
//   before signing — v2 only (v1 and `maxAmountRequired` refused), `exact`, eip155:42161, the deployment's USDC with
//                    EIP-3009 and its own EIP-712 domain ("USD Coin" v2, pinned, not taken from the reviewer), the known payee if there is one, a validity of 1..600 s, an amount within the
//                    shown maximum, bound to this release (`extra.releaseHash`); then the user confirms the price;
//                    a wallet on another chain is asked to switch and nothing is signed;
//   after signing  — the authorization's from/to/value/validBefore/nonce and the signer are re-checked; any
//                    mismatch drops it unsent.
// The reviewer's own answers (free attestation, running job) come first and are never paid for. A signed payment
// that gets no clear answer is "maybe paid": the caller keeps its nonce and never signs again on its own.
import { type Address, type Hex, bytesToHex, formatUnits, getAddress, isAddress, keccak256, recoverTypedDataAddress } from 'viem';

export const ARBITRUM_ONE = 42161;
export const NETWORK = 'eip155:42161';
/** Longest authorization validity signed (seconds). */
export const MAX_TIMEOUT_SECONDS = 600;
/** The most this app signs for one review (USDC, 6 decimals): shown next to the price. */
export const MAX_PRICE = 2_000_000n;
/** The EIP-712 domain of native USDC on Arbitrum One (FiatTokenV2_2): requirements naming another are refused. */
export const USDC_DOMAIN = { name: 'USD Coin', version: '2' } as const;
/** How long a request carrying a signed payment may take before it counts as unanswered. */
const PAID_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Job polling interval (tests shorten it). */
export const polling = { intervalMs: 4000 };

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export type TypedDataToSign = {
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
  types: typeof AUTHORIZATION_TYPES;
  primaryType: 'TransferWithAuthorization';
  message: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
};

/** The connected wallet, read live at signing time. */
export type Wallet = {
  account(): { address?: Address; chainId?: number };
  signTypedData(td: TypedDataToSign): Promise<Hex>;
  switchChain(chainId: number): Promise<void>;
};

export type PaymentPolicy = {
  usdc: Address;
  maxAmount: bigint;
  /** The reviewer's payee when known from config. */
  payTo?: Address;
  /** The token's EIP-712 name and version (default USDC_DOMAIN). */
  domain?: { name: string; version: string };
};
/** What the user confirms before anything is signed. */
export type Price = { amount: bigint; payTo: Address; asset: Address; maxTimeoutSeconds: number };
/** The EIP-3009 authorization as sent (decimal strings). */
export type Authorization = { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex };
export type Attestation = { releaseHash: Hex; agentId: string; verdict: 'pass' | 'problems'; timestamp: number; reportURI: string };
export type ReviewAnswer = { kind: 'attested'; attestation: Attestation } | { kind: 'job'; jobId: string; paid: boolean; /** Settlement tx from PAYMENT-RESPONSE. */ transaction?: Hex };
export type JobStatus = {
  status: 'queued' | 'running' | 'done' | 'failed';
  releaseHash: Hex;
  attestationTx?: Hex;
  reportURI?: string;
  verdict?: 'pass' | 'problems';
  error?: string;
};

/** The reviewer could not be asked or answered with an error; nothing was signed. Safe to retry. */
export class ReviewerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
/** The payment requirements fail a check; nothing was signed. */
export class PaymentRefused extends Error {}
/** The user did not confirm the price; nothing was signed. */
export class Cancelled extends Error {}
/** No wallet is connected; nothing was signed. */
export class NoWallet extends Error {}
/** The wallet was on another chain; it was asked to switch to Arbitrum One and nothing was signed. */
export class WrongChain extends Error {}
/** The signed authorization differs from what was checked; it was dropped unsent. */
export class SignatureMismatch extends Error {}
/** The reviewer refused the signed payment (402); an honest reviewer moved nothing. */
export class PaymentRejected extends Error {
  constructor(
    message: string,
    readonly authorization: Authorization,
  ) {
    super(message);
  }
}
/** A signed payment was sent and got no clear answer: it may have settled. Never re-signed automatically. */
export class MaybePaid extends Error {
  readonly nonce: Hex;
  constructor(
    message: string,
    readonly authorization: Authorization,
    readonly status?: number,
    readonly transaction?: Hex,
  ) {
    super(message);
    this.nonce = authorization.nonce;
  }
}

const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const HASH = /^0x[0-9a-fA-F]{64}$/;
/** Reviewer-supplied text shown to the user: a bounded single string. */
const text = (x: unknown, fallback: string) => (typeof x === 'string' && x.trim() ? x.slice(0, 300) : fallback);

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function base64Json(header: string): unknown {
  const bin = atob(header);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}
function toBase64Json(x: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(x));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function parseAttestation(x: unknown, releaseHash: Hex): Attestation {
  if (!obj(x) || typeof x.releaseHash !== 'string' || (x.verdict !== 'pass' && x.verdict !== 'problems') || typeof x.reportURI !== 'string')
    throw new ReviewerError('the reviewer answered with something that is not an attestation');
  if (x.releaseHash.toLowerCase() !== releaseHash.toLowerCase()) throw new ReviewerError('the reviewer answered with an attestation for another release');
  return { releaseHash, agentId: String(x.agentId ?? ''), verdict: x.verdict, timestamp: Number(x.timestamp ?? 0), reportURI: x.reportURI };
}
function jobId(x: unknown): string {
  const id = obj(x) ? x.jobId : undefined;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new ReviewerError('the reviewer answered without a valid job id');
  return id;
}

/** Why these requirements may not be signed, or undefined. */
function refusal(r: Record<string, unknown>, policy: PaymentPolicy, releaseHash: Hex): string | undefined {
  if ('maxAmountRequired' in r) return 'x402 version 1 requirements (maxAmountRequired) are not supported';
  if (r.scheme !== 'exact') return `scheme ${String(r.scheme)} is not "exact"`;
  if (r.network !== NETWORK) return `network ${String(r.network)} is not Arbitrum One (${NETWORK})`;
  if (typeof r.asset !== 'string' || !isAddress(r.asset, { strict: false }) || getAddress(r.asset) !== getAddress(policy.usdc)) return 'the asset is not USDC on Arbitrum One';
  if (typeof r.payTo !== 'string' || !isAddress(r.payTo, { strict: false })) return 'the payee is not an address';
  if (policy.payTo && getAddress(r.payTo) !== getAddress(policy.payTo)) return "the payee is not the reviewer's configured payee";
  const t = r.maxTimeoutSeconds;
  if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > MAX_TIMEOUT_SECONDS) return `the validity is not a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}`;
  if (typeof r.amount !== 'string' || !/^\d{1,30}$/.test(r.amount) || BigInt(r.amount) === 0n) return 'the amount is not a positive USDC amount';
  if (BigInt(r.amount) > policy.maxAmount) return `the price ${formatUnits(BigInt(r.amount), 6)} USDC is above the ${formatUnits(policy.maxAmount, 6)} USDC this app signs for`;
  const extra = r.extra;
  if (!obj(extra)) return 'the requirements carry no EIP-712 domain';
  if (typeof extra.releaseHash !== 'string' || extra.releaseHash.toLowerCase() !== releaseHash.toLowerCase()) return 'the payment is not bound to this release';
  if (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== 'eip3009') return 'only EIP-3009 transfers are signed';
  const domain = policy.domain ?? USDC_DOMAIN;
  if (extra.name !== domain.name || extra.version !== domain.version) return `the EIP-712 domain is not ${domain.name} version ${domain.version}`;
  return undefined;
}

/** The x402 v2 answer of a 402 (PAYMENT-REQUIRED header, else the body), or why it is refused. */
function paymentRequired(res: Response, body: unknown): Record<string, unknown> {
  let required: unknown = body;
  const header = res.headers.get('payment-required');
  if (header) {
    try {
      required = base64Json(header);
    } catch {
      throw new PaymentRefused('the reviewer sent an unreadable PAYMENT-REQUIRED header');
    }
  }
  if (!obj(required)) throw new PaymentRefused('the reviewer sent no payment requirements');
  if (required.x402Version !== 2) throw new PaymentRefused(`x402 version ${String(required.x402Version)} is not supported (version 2 only)`);
  if (!Array.isArray(required.accepts) || required.accepts.length === 0) throw new PaymentRefused('the reviewer offered no way to pay');
  return required;
}

/** The settlement transaction from a PAYMENT-RESPONSE header, if it is a well-formed tx hash. */
function settlementTx(res: Response): Hex | undefined {
  const header = res.headers.get('payment-response');
  if (!header) return undefined;
  try {
    const r = base64Json(header);
    return obj(r) && typeof r.transaction === 'string' && HASH.test(r.transaction) ? (r.transaction as Hex) : undefined;
  } catch {
    return undefined;
  }
}

function nonce(): Hex {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** Why the signed authorization or its signer differs from what was checked, or undefined. */
async function signedMismatch(td: TypedDataToSign, a: Authorization, signature: Hex, signer: Address, price: Price, nowSec: number): Promise<string | undefined> {
  try {
    if (getAddress(a.from) !== getAddress(signer)) return 'signer';
    if (getAddress(a.to) !== getAddress(price.payTo)) return 'payee';
    if (BigInt(a.value) !== price.amount) return 'value';
    const vb = BigInt(a.validBefore);
    if (vb <= BigInt(nowSec) || vb - BigInt(nowSec) > BigInt(price.maxTimeoutSeconds)) return 'validity';
    if (!HASH.test(a.nonce)) return 'nonce';
    // An EOA signature (65 bytes) must recover to the payer; contract wallets (ERC-1271) are checked by USDC itself.
    if (/^0x[0-9a-fA-F]{130}$/.test(signature)) {
      const recovered = await recoverTypedDataAddress({ ...td, signature });
      if (getAddress(recovered) !== getAddress(a.from)) return 'signature is from another account';
    }
  } catch {
    return 'malformed authorization';
  }
  return undefined;
}

export type PayOptions = {
  policy: PaymentPolicy;
  /** Shows the price and resolves true only on the user's confirm click. */
  confirm(price: Price): Promise<boolean>;
  /** Called with the signed authorization before it is sent (persist it as "maybe paid"). */
  onSigned?(a: Authorization): void;
  fetch?: typeof globalThis.fetch;
  /** Unix seconds (tests). */
  now?(): number;
  signal?: AbortSignal;
};

// AbortSignal.any needs Safari 17.4+ / Chrome 116+ / Firefox 124+ (the app's browser floor).
const timeout = (ms: number, signal?: AbortSignal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/**
 * Asks `endpoint` (the reviewer's POST /review URL) for a review of `body.contenthash`. A free answer (this
 * reviewer's attestation, or its job for the release) is returned as is; a 402 is checked, confirmed by the user,
 * signed in the wallet and sent once. Throws one of the errors above.
 */
export async function payForReview(endpoint: string, body: { contenthash: Hex }, wallet: Wallet, o: PayOptions): Promise<ReviewAnswer> {
  const f = o.fetch ?? globalThis.fetch;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const releaseHash = keccak256(body.contenthash);
  const post = (headers: Record<string, string>, ms: number) =>
    f(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ contenthash: body.contenthash }), signal: timeout(ms, o.signal) });

  let res: Response;
  try {
    res = await post({}, REQUEST_TIMEOUT_MS);
  } catch (e) {
    if (o.signal?.aborted) throw e;
    throw new ReviewerError('the reviewer could not be reached');
  }
  const first = await readJson(res);
  if (res.status === 200) return { kind: 'attested', attestation: parseAttestation(obj(first) ? first.attestation : undefined, releaseHash) };
  if (res.status === 202) return { kind: 'job', jobId: jobId(first), paid: false };
  if (res.status !== 402) throw new ReviewerError(text(obj(first) ? first.message : undefined, `the reviewer answered HTTP ${res.status}`), res.status);

  const required = paymentRequired(res, first);
  const reasons: string[] = [];
  let req: Record<string, unknown> | undefined;
  for (const r of required.accepts as unknown[]) {
    if (!obj(r)) continue;
    const why = refusal(r, o.policy, releaseHash);
    if (!why) {
      req = r;
      break;
    }
    reasons.push(why);
  }
  if (!req) throw new PaymentRefused(`refusing to sign: ${reasons.join('; ') || 'no payment offered'}`);
  const domain = o.policy.domain ?? USDC_DOMAIN;
  const price: Price = { amount: BigInt(req.amount as string), payTo: getAddress(req.payTo as string), asset: getAddress(req.asset as string), maxTimeoutSeconds: req.maxTimeoutSeconds as number };

  if (!(await o.confirm(price))) throw new Cancelled('payment not confirmed');

  const { address, chainId } = wallet.account();
  if (!address) throw new NoWallet('connect a wallet to pay');
  if (chainId !== ARBITRUM_ONE) {
    try {
      await wallet.switchChain(ARBITRUM_ONE);
    } catch {
      // the user may refuse; either way nothing is signed now
    }
    throw new WrongChain('your wallet was on another network: switch it to Arbitrum One, then confirm again');
  }

  const t = now();
  const authorization: Authorization = {
    from: getAddress(address),
    to: price.payTo,
    value: price.amount.toString(),
    validAfter: String(t - 600),
    validBefore: String(t + price.maxTimeoutSeconds),
    nonce: nonce(),
  };
  const td: TypedDataToSign = {
    domain: { name: domain.name, version: domain.version, chainId: ARBITRUM_ONE, verifyingContract: getAddress(o.policy.usdc) },
    types: AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: authorization.from,
      to: authorization.to,
      value: price.amount,
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  };
  const signature = await wallet.signTypedData(td);
  const bad = await signedMismatch(td, authorization, signature, address, price, now());
  if (bad) throw new SignatureMismatch(`the signed payment does not match what was checked (${bad}); it was not sent`);

  o.onSigned?.(authorization);
  const header = toBase64Json({ x402Version: 2, ...(required.resource ? { resource: required.resource } : {}), accepted: req, payload: { signature, authorization } });
  let paid: Response;
  try {
    paid = await post({ 'payment-signature': header }, PAID_TIMEOUT_MS);
  } catch {
    throw new MaybePaid('the reviewer did not answer the paid request', authorization);
  }
  const answer = await readJson(paid);
  const settled = settlementTx(paid);
  if (paid.status === 202) {
    try {
      return { kind: 'job', jobId: jobId(answer), paid: true, ...(settled ? { transaction: settled } : {}) };
    } catch {
      throw new MaybePaid('the reviewer accepted the payment without a valid job id', authorization, 202, settled);
    }
  }
  if (paid.status === 200) {
    try {
      return { kind: 'attested', attestation: parseAttestation(obj(answer) ? answer.attestation : undefined, releaseHash) };
    } catch {
      throw new MaybePaid('the reviewer answered the paid request with something that is not an attestation', authorization, 200, settled);
    }
  }
  if (paid.status === 402) {
    const why = obj(answer) && typeof answer.error === 'string' ? answer.error : undefined;
    throw new PaymentRejected(`the reviewer refused the payment${why ? `: ${text(why, '')}` : ''}`, authorization);
  }
  const tx = obj(answer) && typeof answer.transaction === 'string' && HASH.test(answer.transaction) ? (answer.transaction as Hex) : settled;
  throw new MaybePaid(text(obj(answer) ? answer.message : undefined, `the reviewer answered HTTP ${paid.status}`), authorization, paid.status, tx);
}

const STATUSES = ['queued', 'running', 'done', 'failed'] as const;
function parseJob(x: unknown, releaseHash?: Hex): JobStatus {
  if (!obj(x) || !STATUSES.includes(x.status as JobStatus['status']) || typeof x.releaseHash !== 'string')
    throw new ReviewerError('the reviewer answered with something that is not a job status');
  if (releaseHash && x.releaseHash.toLowerCase() !== releaseHash.toLowerCase()) throw new ReviewerError('the job is for another release');
  return {
    status: x.status as JobStatus['status'],
    releaseHash: x.releaseHash as Hex,
    ...(typeof x.attestationTx === 'string' && HASH.test(x.attestationTx) ? { attestationTx: x.attestationTx as Hex } : {}),
    ...(typeof x.reportURI === 'string' ? { reportURI: x.reportURI } : {}),
    ...(x.verdict === 'pass' || x.verdict === 'problems' ? { verdict: x.verdict } : {}),
    ...(typeof x.error === 'string' ? { error: text(x.error, 'failed') } : {}),
  };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/**
 * Polls GET `<endpoint>/<jobId>` and yields each state until the job is done or failed. Throws ReviewerError when
 * the reviewer cannot be reached or does not know the job (no payment is ever involved).
 */
export async function* watchJob(
  endpoint: string,
  id: string,
  o: { fetch?: typeof globalThis.fetch; intervalMs?: number; signal?: AbortSignal; releaseHash?: Hex } = {},
): AsyncIterable<JobStatus> {
  const f = o.fetch ?? globalThis.fetch;
  const url = `${endpoint.replace(/\/+$/, '')}/${encodeURIComponent(id)}`;
  for (;;) {
    let res: Response;
    try {
      res = await f(url, { signal: timeout(REQUEST_TIMEOUT_MS, o.signal) });
    } catch (e) {
      if (o.signal?.aborted) throw e;
      throw new ReviewerError('the reviewer could not be reached');
    }
    const b = await readJson(res);
    if (!res.ok) throw new ReviewerError(text(obj(b) ? b.message : undefined, `the reviewer answered HTTP ${res.status}`), res.status);
    const s = parseJob(b, o.releaseHash);
    yield s;
    if (s.status === 'done' || s.status === 'failed') return;
    await sleep(o.intervalMs ?? polling.intervalMs, o.signal);
  }
}

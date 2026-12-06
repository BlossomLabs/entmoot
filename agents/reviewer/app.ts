// The reviewer service as a Hono app. POST /review resolves the release, answers with this agent's existing
// attestation (free) or the running job (free), and otherwise asks for an x402 payment in USDC on Arbitrum One
// bound to that release; a settled payment starts a job. GET /review/:id reports the job.
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { SettleError } from '@x402/core/types';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { x402ResourceServer } from '@x402/core/server';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { type Account, type Address, type Client, type Hex, getAddress, keccak256 } from 'viem';
import { getBalance } from 'viem/actions';
import { redact } from '../../gateway/app.ts';
import { type JobDeps, JobRunner, type JobStore, attestationOf, runJob, serial } from './jobs.ts';
import { releaseCid } from './ipfs.ts';
import { NotFound, type PackageControllers, type Subject, parseContenthash, resolveName } from './resolve.ts';

export const NETWORK = 'eip155:42161';

/**
 * Fails fast when the configured facilitator's `/supported` (read by `x402.initialize()`) does not list the x402 v2
 * `exact` scheme on Arbitrum One: every payment would otherwise be refused at verification.
 */
export function assertFacilitatorSupportsNetwork(x402: x402ResourceServer): void {
  if (!x402.getSupportedKind(2, NETWORK, 'exact')) {
    throw new Error(
      `the x402 facilitator does not list the x402 v2 "exact" scheme on ${NETWORK} in its /supported answer; payments for reviews could not be verified or settled. Use a facilitator that supports Arbitrum One (X402_FACILITATOR_URL) — see docs/reviews-runbook.md step 5`,
    );
  }
}
/** The hosted Entmoot web app: the one browser origin allowed to call the service (ENTMOOT_ORIGIN overrides it). */
export const DEFAULT_ENTMOOT_ORIGIN = 'https://unruggable-durin.blossom.deno.net';

/**
 * The CORS origin from ENTMOOT_ORIGIN (default DEFAULT_ENTMOOT_ORIGIN). It must be exactly an http(s) origin (scheme,
 * lower-case host, optional port; no path or trailing slash), or the service refuses to start.
 */
export function entmootOrigin(value: string | undefined): string {
  if (value === undefined) return DEFAULT_ENTMOOT_ORIGIN;
  let u: URL | undefined;
  try {
    u = new URL(value);
  } catch {
    u = undefined;
  }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== value)
    throw new Error(`ENTMOOT_ORIGIN must be an http(s) origin such as ${DEFAULT_ENTMOOT_ORIGIN} (no path or trailing slash)`);
  return value;
}

export const USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

export type AppConfig = {
  /** Arbitrum One client (reads and the attest transaction). */
  client: Client;
  /** The agent wallet: owner or operator of `agentId`, and the payTo address. */
  account: Account;
  agentId: bigint;
  reviewRegistry: Address;
  packageControllers: PackageControllers;
  /** Price in USDC, e.g. "1" or "1.50". */
  priceUsdc: string;
  /** x402 resource server with the exact EVM scheme registered for eip155:42161, initialised. */
  x402: x402ResourceServer;
  store: JobStore;
  job: JobDeps;
  /** Values that must never appear in a response (RPC URLs, API keys). */
  secrets: string[];
  maxConcurrentJobs?: number;
  /** Attest receipt wait before a job is left `running` and watched (default 5 minutes), and the watch interval. */
  receiptTimeoutMs?: number;
  watchIntervalMs?: number;
  /** Below this agent-wallet balance (wei) no payment is taken (503): a paid job could not attest. */
  minGasBalanceWei?: bigint;
  log?: (msg: string) => void;
  /** The browser origin allowed by CORS (default DEFAULT_ENTMOOT_ORIGIN). */
  entmootOrigin?: string;
};

const MAX_BODY_BYTES = 4096;

/** The EIP-3009 authorization a payment carries, as `payer:nonce`; undefined for other payload kinds. */
function paymentKey(p: PaymentPayload): string | undefined {
  const a = (p.payload as any)?.authorization;
  if (typeof a?.from !== 'string' || typeof a?.nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) return undefined;
  return `${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`;
}

export function createApp(cfg: AppConfig) {
  const { client, account, agentId, reviewRegistry, x402, store, secrets } = cfg;
  if (!/^\d+(\.\d{1,6})?$/.test(cfg.priceUsdc) || Number(cfg.priceUsdc) <= 0) throw new Error('PRICE_USDC must be a positive USDC amount');
  const log = cfg.log ?? (() => {});
  const chain = { client, account, agentId, reviewRegistry, secrets, serialTx: serial(), receiptTimeoutMs: cfg.receiptTimeoutMs, watchIntervalMs: cfg.watchIntervalMs, log };
  const runner = new JobRunner(store, (id) => runJob(store, id, cfg.job, chain), cfg.maxConcurrentJobs ?? 1);
  runner.resume();
  /** Paid requests being verified and settled, per release: a second one waits instead of paying twice. */
  const inflight = new Map<Hex, Promise<void>>();
  const safe = (msg: string) => redact(msg, secrets);

  async function paymentRequired(c: Context, requirements: PaymentRequirements[], error?: string) {
    const body = await x402.createPaymentRequiredResponse(
      requirements,
      { url: new URL('/review', c.req.url).toString(), description: 'Security review of a DAppNode release, attested in ReviewRegistry on Arbitrum One', mimeType: 'application/json' },
      error,
    );
    c.header('PAYMENT-REQUIRED', encodePaymentRequiredHeader(body));
    c.header('Cache-Control', 'no-store');
    return c.json(body, 402);
  }

  const app = new Hono();
  // CORS for the Entmoot origin only: it may send the x402 payment header (v2 PAYMENT-SIGNATURE, v1 X-PAYMENT) and
  // read the x402 answer headers. Other origins get no CORS headers at all, so browsers keep them out.
  const origin = entmootOrigin(cfg.entmootOrigin);
  const entmootCors = cors({
    origin,
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['content-type', 'payment-signature', 'x-payment'],
    exposeHeaders: ['payment-required', 'payment-response'],
    maxAge: 600,
  });
  app.use('*', async (c, next) => {
    if (c.req.header('origin') === origin) return entmootCors(c, next);
    await next();
    c.header('Vary', 'Origin', { append: true });
  });
  app.onError((e, c) => {
    log(`${c.req.method} ${c.req.path}: ${safe(String(e?.message ?? e))}`);
    return c.json({ message: 'internal error' }, 500);
  });

  app.get('/', (c) =>
    c.json({ service: 'unruggable reviewer', agentId: agentId.toString(), network: NETWORK, priceUsdc: cfg.priceUsdc, reviewRegistry, payTo: getAddress(account.address) }),
  );

  app.post('/review', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ message: 'body too large' }, 413) }), async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ message: 'expected JSON { name } or { contenthash }' }, 400);
    }
    let subject: Subject;
    if (typeof body?.name === 'string' && body.contenthash === undefined) {
      try {
        subject = await resolveName(client, cfg.packageControllers, body.name);
      } catch (e: any) {
        if (e instanceof NotFound) return c.json({ message: e.message }, 404);
        log(`resolve ${body.name}: ${safe(String(e?.message ?? e))}`);
        return c.json({ message: 'name resolution failed' }, 502);
      }
    } else if (body?.contenthash !== undefined && body.name === undefined) {
      const ch = parseContenthash(body.contenthash);
      if (!ch || !releaseCid(ch)) return c.json({ message: 'contenthash must be a raw ENSIP-7 IPFS contenthash (0xe301…)' }, 400);
      subject = { contenthash: ch };
    } else return c.json({ message: 'expected JSON { name } or { contenthash }' }, 400);
    if (!releaseCid(subject.contenthash)) return c.json({ message: 'the release contenthash is not an IPFS UnixFS directory' }, 422);
    const releaseHash = keccak256(subject.contenthash);

    for (;;) {
      // Free answers first, before any payment is looked at.
      let existing;
      try {
        existing = await attestationOf(client, reviewRegistry, releaseHash, agentId);
      } catch (e: any) {
        log(`attestation read: ${safe(String(e?.message ?? e))}`);
        return c.json({ message: 'chain read failed' }, 502);
      }
      if (existing) return c.json({ attestation: existing }, 200);
      const current = store.current(releaseHash);
      if (current) return c.json({ jobId: current.id }, 202);
      const pending = inflight.get(releaseHash);
      if (pending) {
        await pending;
        continue;
      }

      try {
        if ((await getBalance(client, { address: account.address })) < (cfg.minGasBalanceWei ?? 0n)) {
          log('agent wallet balance below MIN_GAS_WEI: refusing payments');
          return c.json({ message: 'the reviewer cannot attest right now (agent wallet out of gas); try later' }, 503);
        }
      } catch (e: any) {
        log(`balance read: ${safe(String(e?.message ?? e))}`);
        return c.json({ message: 'chain read failed' }, 502);
      }

      const requirements = await x402.buildPaymentRequirements({ scheme: 'exact', payTo: account.address, price: `$${cfg.priceUsdc}`, network: NETWORK, extra: { releaseHash } });
      const header = c.req.header('payment-signature');
      if (!header) return paymentRequired(c, requirements);
      let payload: PaymentPayload;
      try {
        payload = decodePaymentSignatureHeader(header);
      } catch {
        return paymentRequired(c, requirements, 'invalid PAYMENT-SIGNATURE header');
      }
      // v1 payloads carry no `accepted` requirements, so the release binding (extra.releaseHash) would not be checked
      if (payload.x402Version !== 2) return paymentRequired(c, requirements, 'unsupported x402 version (2 required)');
      const matched = x402.findMatchingRequirements(requirements, payload);
      if (!matched) return paymentRequired(c, requirements, "payment does not match this release's requirements");
      const key = paymentKey(payload);
      if (!key) return paymentRequired(c, requirements, 'unsupported payment payload');
      if (store.paymentUsed(key)) return paymentRequired(c, requirements, 'payment already used');
      // Another paid request may have started while requirements were built: re-check synchronously, then lock.
      if (inflight.has(releaseHash) || store.current(releaseHash)) continue;
      let unlock!: () => void;
      inflight.set(releaseHash, new Promise<void>((r) => (unlock = r)));
      store.reservePayment(key, releaseHash);
      try {
        const verified = await x402.verifyPayment(payload, matched).catch(() => ({ isValid: false, invalidReason: 'verification unavailable' }));
        if (!verified.isValid) {
          store.releasePayment(key);
          return paymentRequired(c, requirements, `payment invalid: ${safe(String(verified.invalidReason ?? 'unknown'))}`);
        }
        // Settlement is "refused" (nothing moved, the payment may be retried) only when the facilitator says so
        // without a transaction. A pending settlement or one with a broadcast transaction may have moved funds.
        const unknown = (payer?: string, tx?: string, why = 'unknown') => {
          store.notePayment(key, { outcome: 'unknown', payer, tx: tx || undefined });
          log(`settle ${key} outcome unknown (${safe(why)})${tx ? ` tx ${tx}` : ''}`);
          return c.json({ message: 'settlement outcome unknown; the payment cannot be reused, contact the operator', ...(tx ? { transaction: tx } : {}) }, 502);
        };
        const refusedOrUnknown = (r: { errorReason?: string; transaction?: string; payer?: string }) =>
          r.transaction || r.errorReason === 'settlement_pending' ? unknown(r.payer, r.transaction, r.errorReason) : (store.releasePayment(key), paymentRequired(c, requirements, 'settlement failed'));
        let settled;
        try {
          settled = await x402.settlePayment(payload, matched);
        } catch (e: any) {
          if (e instanceof SettleError) return refusedOrUnknown(e as any);
          return unknown(undefined, undefined, String(e?.message ?? e));
        }
        if (!settled.success) return refusedOrUnknown(settled);
        // persisted before the job exists: a crash right here still leaves payer and tx for a refund
        store.notePayment(key, { outcome: 'settled', payer: settled.payer, tx: settled.transaction });
        const job = store.create(subject, { key, payer: settled.payer, tx: settled.transaction });
        runner.enqueue(job.id);
        c.header('PAYMENT-RESPONSE', encodePaymentResponseHeader(settled));
        return c.json({ jobId: job.id }, 202);
      } finally {
        inflight.delete(releaseHash);
        unlock();
      }
    }
  });

  app.get('/review/:id', (c) => {
    const job = store.get(c.req.param('id'));
    if (!job) return c.json({ message: 'unknown job' }, 404);
    const done = job.status === 'done';
    return c.json({
      status: job.status,
      releaseHash: job.releaseHash,
      ...(job.attestationTx && done ? { attestationTx: job.attestationTx } : {}),
      ...(done && job.reportURI ? { reportURI: job.reportURI } : {}),
      ...(done && job.verdict ? { verdict: job.verdict } : {}),
      ...(job.status === 'failed' ? { error: safe(job.error ?? 'failed') } : {}),
    });
  });

  return { app, runner, store };
}

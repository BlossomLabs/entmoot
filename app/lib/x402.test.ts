// The browser's x402 client (spec §10 "Reviewers"): checks before signing, checks after signing, chain guard,
// and the wire format the reviewer service (agents/reviewer/app.ts) decodes.
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { type Address, type Hex, getAddress, keccak256, verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';
import {
  ARBITRUM_ONE,
  Cancelled,
  MAX_PRICE,
  MaybePaid,
  PaymentRefused,
  PaymentRejected,
  SignatureMismatch,
  WrongChain,
  type Wallet,
  payForReview,
  watchJob,
} from './x402';

const USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const PAY_TO: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const CH: Hex = `0xe30101701220${'ab'.repeat(32)}`;
const RELEASE_HASH = keccak256(CH);
const ENDPOINT = 'https://reviewer.example/review';
const NOW = 1_800_000_000;

const payer = privateKeyToAccount(generatePrivateKey());

const requirement = (over: Record<string, unknown> = {}) => ({
  scheme: 'exact',
  network: 'eip155:42161',
  asset: USDC,
  amount: '1000000',
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: 'USD Coin', version: '2', releaseHash: RELEASE_HASH },
  ...over,
});
const required = (accepts: unknown[], over: Record<string, unknown> = {}) => ({
  x402Version: 2,
  resource: { url: ENDPOINT, description: 'Security review', mimeType: 'application/json' },
  accepts,
  ...over,
});
const b64 = (x: unknown) => btoa(JSON.stringify(x));
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const r402 = (body: unknown) => json(402, body, { 'PAYMENT-REQUIRED': b64(body) });

function wallet(o: { chainId?: number; sign?: Wallet['signTypedData'] } = {}) {
  const signTypedData = vi.fn(o.sign ?? ((td: Parameters<Wallet['signTypedData']>[0]) => payer.signTypedData(td as any)));
  const switchChain = vi.fn(async () => {});
  const w: Wallet = { account: () => ({ address: payer.address, chainId: o.chainId ?? ARBITRUM_ONE }), signTypedData, switchChain };
  return { w, signTypedData, switchChain };
}

/** A reviewer that asks for `first` without a payment and answers `paid` with one. */
function reviewer(first: Response | (() => Response), paid: () => Response | Promise<Response> = () => json(202, { jobId: 'job-1' })) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    if (h.get('payment-signature')) return paid();
    return typeof first === 'function' ? first() : first.clone();
  });
}

const policy = { usdc: USDC, maxAmount: MAX_PRICE };
const opts = (fetch: typeof globalThis.fetch, over: Record<string, unknown> = {}) => ({
  policy,
  confirm: vi.fn(async () => true),
  fetch,
  now: () => NOW,
  ...over,
});

describe('payForReview: before signing', () => {
  it('refuses an x402 v1 answer without signing', async () => {
    const v1 = { x402Version: 1, accepts: [{ ...requirement(), maxAmountRequired: '1000000' }] };
    const f = reviewer(r402(v1));
    const { w, signTypedData } = wallet();
    const o = opts(f);
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, o)).rejects.toBeInstanceOf(PaymentRefused);
    expect(signTypedData).not.toHaveBeenCalled();
    expect(o.confirm).not.toHaveBeenCalled();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('refuses a v2 requirement that still carries the v1 maxAmountRequired', async () => {
    const f = reviewer(r402(required([requirement({ maxAmountRequired: '1000000' })])));
    const { w, signTypedData } = wallet();
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, opts(f))).rejects.toBeInstanceOf(PaymentRefused);
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-Arbitrum network', { network: 'eip155:8453' }],
    ['another asset', { asset: '0x0000000000000000000000000000000000000001' }],
    ['another scheme', { scheme: 'upto' }],
    ['a price above the maximum', { amount: (MAX_PRICE + 1n).toString() }],
    ['a zero price', { amount: '0' }],
    ['a validity over 600 s', { maxTimeoutSeconds: 601 }],
    ['a fractional validity', { maxTimeoutSeconds: 1.5 }],
    ['another release', { extra: { name: 'USD Coin', version: '2', releaseHash: keccak256('0x01') } }],
    ['a USDC domain name other than native USDC', { extra: { name: 'USD Coin (fake)', version: '2', releaseHash: RELEASE_HASH } }],
    ['a USDC domain version other than native USDC', { extra: { name: 'USD Coin', version: '1', releaseHash: RELEASE_HASH } }],
    ['a permit2 transfer', { extra: { name: 'USD Coin', version: '2', releaseHash: RELEASE_HASH, assetTransferMethod: 'permit2' } }],
  ])('refuses %s before any signature', async (_what, over) => {
    const f = reviewer(r402(required([requirement(over)])));
    const { w, signTypedData } = wallet();
    const o = opts(f);
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, o)).rejects.toBeInstanceOf(PaymentRefused);
    expect(signTypedData).not.toHaveBeenCalled();
    expect(o.confirm).not.toHaveBeenCalled();
  });

  it('refuses a payee other than the known one', async () => {
    const f = reviewer(r402(required([requirement()])));
    const { w, signTypedData } = wallet();
    const o = opts(f, { policy: { ...policy, payTo: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' as Address } });
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, o)).rejects.toBeInstanceOf(PaymentRefused);
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it('signs nothing when the user does not confirm the price', async () => {
    const f = reviewer(r402(required([requirement()])));
    const { w, signTypedData } = wallet();
    const o = opts(f, { confirm: vi.fn(async () => false) });
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, o)).rejects.toBeInstanceOf(Cancelled);
    expect(o.confirm).toHaveBeenCalledWith({ amount: 1_000_000n, payTo: getAddress(PAY_TO), asset: USDC, maxTimeoutSeconds: 300 });
    expect(signTypedData).not.toHaveBeenCalled();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('on the wrong chain asks the wallet to switch to Arbitrum One and signs nothing', async () => {
    const f = reviewer(r402(required([requirement()])));
    const { w, signTypedData, switchChain } = wallet({ chainId: 1 });
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, opts(f))).rejects.toBeInstanceOf(WrongChain);
    expect(switchChain).toHaveBeenCalledWith(ARBITRUM_ONE);
    expect(signTypedData).not.toHaveBeenCalled();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('answers an existing attestation or a running job for free', async () => {
    const att = { releaseHash: RELEASE_HASH, agentId: '7', verdict: 'pass', timestamp: NOW, reportURI: 'ipfs://r' };
    const { w, signTypedData } = wallet();
    expect(await payForReview(ENDPOINT, { contenthash: CH }, w, opts(reviewer(json(200, { attestation: att }))))).toEqual({ kind: 'attested', attestation: att });
    expect(await payForReview(ENDPOINT, { contenthash: CH }, w, opts(reviewer(json(202, { jobId: 'j9' }))))).toEqual({ kind: 'job', jobId: 'j9', paid: false });
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it('an attestation for another release is an error, not a free review', async () => {
    const att = { releaseHash: keccak256('0x02'), agentId: '7', verdict: 'pass', timestamp: NOW, reportURI: 'ipfs://r' };
    const { w } = wallet();
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, opts(reviewer(json(200, { attestation: att }))))).rejects.toThrow(/another release/);
  });
});

describe('payForReview: signing and after', () => {
  it('signs an EIP-3009 authorization that matches the checked requirements and sends it once', async () => {
    const req = requirement();
    const f = reviewer(r402(required([req])));
    const { w, signTypedData } = wallet();
    const onSigned = vi.fn();
    const r = await payForReview(ENDPOINT, { contenthash: CH }, w, opts(f, { onSigned }));
    expect(r).toEqual({ kind: 'job', jobId: 'job-1', paid: true });
    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(2);

    const [url, init] = f.mock.calls[1] as [string, RequestInit];
    expect(url).toBe(ENDPOINT);
    expect(JSON.parse(String(init.body))).toEqual({ contenthash: CH });
    const payload = decodePaymentSignatureHeader(new Headers(init.headers).get('payment-signature')!);
    expect(payload.x402Version).toBe(2);
    expect(payload.accepted).toEqual(req);
    const a = (payload.payload as any).authorization;
    expect(getAddress(a.to)).toBe(getAddress(PAY_TO));
    expect(a.value).toBe('1000000');
    expect(a.validBefore).toBe(String(NOW + 300));
    expect(getAddress(a.from)).toBe(payer.address);
    expect(a.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    // the signature is a valid USDC transferWithAuthorization signature on Arbitrum One
    const ok = await verifyTypedData({
      address: payer.address,
      domain: { name: 'USD Coin', version: '2', chainId: 42161, verifyingContract: USDC },
      types: {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      primaryType: 'TransferWithAuthorization',
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
      signature: (payload.payload as any).signature,
    });
    expect(ok).toBe(true);
    // recorded before it was sent
    expect(onSigned).toHaveBeenCalledWith(expect.objectContaining({ nonce: a.nonce, from: payer.address, validBefore: String(NOW + 300) }));
    expect(onSigned.mock.invocationCallOrder[0]).toBeLessThan(f.mock.invocationCallOrder[1]);
  });

  it('reads the settlement transaction from PAYMENT-RESPONSE; a malformed one is ignored', async () => {
    const tx = `0x${'ab'.repeat(32)}`;
    const ok = reviewer(r402(required([requirement()])), () => json(202, { jobId: 'job-1' }, { 'PAYMENT-RESPONSE': b64({ success: true, transaction: tx, network: 'eip155:42161', payer: payer.address }) }));
    expect(await payForReview(ENDPOINT, { contenthash: CH }, wallet().w, opts(ok))).toEqual({ kind: 'job', jobId: 'job-1', paid: true, transaction: tx });
    const bad = reviewer(r402(required([requirement()])), () => json(202, { jobId: 'job-1' }, { 'PAYMENT-RESPONSE': b64({ success: true, transaction: 'javascript:alert(1)' }) }));
    expect(await payForReview(ENDPOINT, { contenthash: CH }, wallet().w, opts(bad))).toEqual({ kind: 'job', jobId: 'job-1', paid: true });
    const junk = reviewer(r402(required([requirement()])), () => json(202, { jobId: 'job-1' }, { 'PAYMENT-RESPONSE': '%%%' }));
    expect(await payForReview(ENDPOINT, { contenthash: CH }, wallet().w, opts(junk))).toEqual({ kind: 'job', jobId: 'job-1', paid: true });
  });

  it('a maybe-paid answer carries the PAYMENT-RESPONSE transaction when the body has none', async () => {
    const tx = `0x${'ac'.repeat(32)}`;
    const f = reviewer(r402(required([requirement()])), () => json(500, { message: 'internal error' }, { 'PAYMENT-RESPONSE': b64({ success: true, transaction: tx }) }));
    const err = await payForReview(ENDPOINT, { contenthash: CH }, wallet().w, opts(f)).catch((e) => e);
    expect(err).toBeInstanceOf(MaybePaid);
    expect(err.transaction).toBe(tx);
  });

  it('drops a signature made by another account unsent', async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const f = reviewer(r402(required([requirement()])));
    const { w } = wallet({ sign: (td) => other.signTypedData(td as any) });
    const onSigned = vi.fn();
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, opts(f, { onSigned }))).rejects.toBeInstanceOf(SignatureMismatch);
    expect(f).toHaveBeenCalledTimes(1);
    expect(onSigned).not.toHaveBeenCalled();
  });

  it('drops the authorization unsent when the clock moved past its validity while the wallet was open', async () => {
    const f = reviewer(r402(required([requirement()])));
    let t = NOW;
    const { w } = wallet({
      sign: async (td) => {
        t = NOW + 400; // the user left the wallet prompt open; validBefore (NOW + 300) has passed
        return payer.signTypedData(td as any);
      },
    });
    await expect(payForReview(ENDPOINT, { contenthash: CH }, w, opts(f, { now: () => t }))).rejects.toBeInstanceOf(SignatureMismatch);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a paid request without an answer is "maybe paid" with the authorization nonce', async () => {
    const f = reviewer(r402(required([requirement()])), () => {
      throw new TypeError('network down');
    });
    const { w } = wallet();
    const err = await payForReview(ENDPOINT, { contenthash: CH }, w, opts(f)).catch((e) => e);
    expect(err).toBeInstanceOf(MaybePaid);
    expect(err.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('a paid request answered 502 is "maybe paid" and carries the settlement transaction', async () => {
    const tx = `0x${'cd'.repeat(32)}`;
    const f = reviewer(r402(required([requirement()])), () => json(502, { message: 'settlement outcome unknown', transaction: tx }));
    const { w } = wallet();
    const err = await payForReview(ENDPOINT, { contenthash: CH }, w, opts(f)).catch((e) => e);
    expect(err).toBeInstanceOf(MaybePaid);
    expect(err.status).toBe(502);
    expect(err.transaction).toBe(tx);
  });

  it('a payment refused after signing (402) is reported, not retried', async () => {
    const f = reviewer(r402(required([requirement()])), () => r402(required([requirement()], { error: 'payment invalid: insufficient_funds' })));
    const { w, signTypedData } = wallet();
    const err = await payForReview(ENDPOINT, { contenthash: CH }, w, opts(f)).catch((e) => e);
    expect(err).toBeInstanceOf(PaymentRejected);
    expect(err.message).toMatch(/insufficient_funds/);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe('watchJob', () => {
  it('yields job states until the job is done', async () => {
    const states = [
      { status: 'queued', releaseHash: RELEASE_HASH },
      { status: 'running', releaseHash: RELEASE_HASH },
      { status: 'done', releaseHash: RELEASE_HASH, attestationTx: `0x${'ee'.repeat(32)}`, reportURI: 'ipfs://r', verdict: 'pass' },
    ];
    const f = vi.fn(async () => json(200, states.shift()));
    const seen: string[] = [];
    for await (const s of watchJob(ENDPOINT, 'job-1', { fetch: f, intervalMs: 1, releaseHash: RELEASE_HASH })) seen.push(s.status);
    expect(seen).toEqual(['queued', 'running', 'done']);
    expect(f).toHaveBeenCalledWith(`${ENDPOINT}/job-1`, expect.anything());
  });

  it('refuses a job for another release', async () => {
    const f = vi.fn(async () => json(200, { status: 'queued', releaseHash: keccak256('0x02') }));
    const it = watchJob(ENDPOINT, 'job-1', { fetch: f, intervalMs: 1, releaseHash: RELEASE_HASH })[Symbol.asyncIterator]();
    await expect(it.next()).rejects.toThrow(/another release/);
  });
});

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import type { ReactNode } from 'react';
import { type Address, type Hex, keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, renderRoutes } from '../../test/app/render';
import type { Release } from '../lib/packages';
import type { ReviewerJson } from '../lib/reviews-api';
import { polling } from '../lib/x402';

const USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const PAY_TO: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const CH = `0xe30101701220${'22'.repeat(32)}` as Hex;
const RELEASE_HASH = keccak256(CH);
const ENDPOINT = 'https://reviewer.example/review';
const KEY = `review:7:${CH}`;
const TX = `0x${'ee'.repeat(32)}`;

const resolveRelease = vi.fn();
vi.mock('../lib/packages', async (orig) => ({
  ...(await orig<typeof import('../lib/packages')>()),
  resolveRelease: (...a: unknown[]) => resolveRelease(...a),
}));
const fetchReviews = vi.fn();
const fetchReviewers = vi.fn();
vi.mock('../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../lib/reviews-api')>()),
  fetchReviews: (...a: unknown[]) => fetchReviews(...a),
  fetchReviewers: (...a: unknown[]) => fetchReviewers(...a),
}));
vi.mock('../lib/deployments', () => ({ deployment: () => ({ l2: { usdc: USDC } }) }));
vi.mock('../config', () => ({ fallbackReviewer: () => undefined }));

const payer = privateKeyToAccount(generatePrivateKey());
const signTypedData = vi.fn((td: any) => payer.signTypedData(td));
const switchChain = vi.fn(async () => {});
let chainId = 42161;
vi.mock('../lib/wallet', () => ({
  WalletProvider: ({ children }: { children: ReactNode }) => children,
  useWallet: () => ({
    status: 'connected',
    address: payer.address,
    chainId,
    connectors: [{ id: 'injected', name: 'Browser wallet' }],
    connect: vi.fn(),
    disconnect: vi.fn(),
    wallet: { account: () => ({ address: payer.address, chainId }), signTypedData, switchChain },
  }),
}));

const { default: Review } = await import('./review');

const release: Release = {
  contenthash: CH,
  cid: 'bafyrelease',
  texts: { version: '3.0.29' },
  steps: [
    { id: 'colibri', status: 'ok' },
    { id: 'proof', status: 'ok' },
    { id: 'ipfs', status: 'pending' },
  ],
};
const reviewer: ReviewerJson = {
  agentId: '7',
  owner: PAY_TO,
  agentURI: 'ipfs://bafyagent',
  approved: true,
  reputation: { count: 1, value: 100 },
  pool: { missed: 0, feedbackFailed: 0 },
  registration: {
    name: 'Blossom Labs DAppNode reviewer',
    endpoints: [
      { name: 'web', url: 'https://reviewer.example/' },
      { name: 'x402', url: ENDPOINT, version: '2' },
    ],
  },
  recent: [],
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const required = {
  x402Version: 2,
  resource: { url: ENDPOINT, description: 'Security review', mimeType: 'application/json' },
  accepts: [
    {
      scheme: 'exact',
      network: 'eip155:42161',
      asset: USDC,
      amount: '1000000',
      payTo: PAY_TO,
      maxTimeoutSeconds: 300,
      extra: { name: 'USD Coin', version: '2', releaseHash: RELEASE_HASH },
    },
  ],
};
const r402 = () => json(402, required, { 'PAYMENT-REQUIRED': btoa(JSON.stringify(required)) });

type Call = { method: string; url: string; paid: boolean };
let calls: Call[];
/** The reviewer server: `post(paid)` answers POST /review, `job()` answers GET /review/:id. */
function serve(post: (paid: boolean, n: number) => Response | Promise<Response>, job: (n: number) => Response = () => json(404, { message: 'unknown job' })) {
  let posts = 0;
  let gets = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const paid = !!new Headers(init?.headers).get('payment-signature');
      calls.push({ method, url, paid });
      if (method === 'POST') return post(paid, posts++);
      return job(gets++);
    }),
  );
}
const posts = () => calls.filter((c) => c.method === 'POST');

const routes = [{ path: '/review/:ns/:name/:version', element: <Review /> }];
const open = () => renderRoutes('/review/dnp/prysm/3.0.29', routes);

beforeEach(() => {
  calls = [];
  chainId = 42161;
  polling.intervalMs = 5;
  localStorage.clear();
  for (const f of [resolveRelease, fetchReviews, fetchReviewers, signTypedData, switchChain]) f.mockClear();
  resolveRelease.mockReset().mockResolvedValue(release);
  fetchReviews.mockReset().mockResolvedValue({ reviews: [], unvetted: 0, skipped: 0, indexedAt: 1, openClaims: 0 });
  fetchReviewers.mockReset().mockResolvedValue([reviewer]);
  serve(() => json(500, { message: 'unexpected' }));
});
afterEach(() => vi.unstubAllGlobals());

describe('Request a review', () => {
  it('takes the contenthash from the verified resolve of the release on this route', async () => {
    open();
    await screen.findByText('Blossom Labs DAppNode reviewer');
    expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', '3.0.29', expect.anything());
    expect(screen.getByText(/Not yet proven|From Entmoot's index/)).toBeInTheDocument();
  });

  it('an existing attestation by the reviewer shows "Already reviewed — free" and no pay button', async () => {
    fetchReviews.mockResolvedValue({
      reviews: [{ agentId: '7', verdict: 'pass', timestamp: 1_800_000_000, reportURI: 'ipfs://bafyreport', approvedAtAttestation: true, covered: true, coveredUntil: null, missed: false, closed: false }],
      unvetted: 0,
      skipped: 0,
      indexedAt: 1,
    });
    open();
    expect(await screen.findByText('Already reviewed — free')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /request a review|pay/i })).toBeNull();
    expect(posts()).toHaveLength(0);
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it('pays after the user confirms the price, then follows the job to the attestation', async () => {
    serve(
      (paid) => (paid ? json(202, { jobId: 'job-1' }) : r402()),
      (n) => (n === 0 ? json(200, { status: 'running', releaseHash: RELEASE_HASH }) : json(200, { status: 'done', releaseHash: RELEASE_HASH, attestationTx: TX, reportURI: 'ipfs://bafyreport', verdict: 'pass' })),
    );
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    const pay = await screen.findByRole('button', { name: 'Sign and pay 1 USDC' });
    expect(signTypedData).not.toHaveBeenCalled();
    expect(screen.getByText(PAY_TO)).toBeInTheDocument();
    fireEvent.click(pay);
    expect(await screen.findByText('Good to go')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /attestation/i })).toHaveAttribute('href', `https://arbiscan.io/tx/${TX}`);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    expect(posts().map((c) => c.paid)).toEqual([false, true]);
    const stored = JSON.parse(localStorage.getItem(KEY)!);
    expect(stored).toMatchObject({ state: 'job', jobId: 'job-1', endpoint: ENDPOINT });
  });

  it('labels the reviewer server\'s "Attested" answer as From the reviewer, not yet proven (I4)', async () => {
    serve(
      (paid) => (paid ? json(202, { jobId: 'job-1' }) : r402()),
      () => json(200, { status: 'done', releaseHash: RELEASE_HASH, attestationTx: TX, reportURI: 'ipfs://bafyreport', verdict: 'pass' }),
    );
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign and pay 1 USDC' }));
    const attested = await screen.findByText('Attested');
    const box = attested.closest('div')!;
    const label = within(box).getByText('From the reviewer');
    expect(label.closest('[data-trust]')).toHaveAttribute('data-trust', 'not-yet-proven');
  });

  it('labels the reviewer server\'s "Already reviewed — free" answer as From the reviewer (I4)', async () => {
    serve(() => json(200, { attestation: { releaseHash: RELEASE_HASH, agentId: '7', verdict: 'pass', timestamp: 1_800_000_000, reportURI: 'ipfs://r' } }));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    const heading = await screen.findByText('Already reviewed — free');
    const label = within(heading.parentElement!).getByText('From the reviewer');
    expect(label.closest('[data-trust]')).toHaveAttribute('data-trust', 'not-yet-proven');
    expect(within(heading.parentElement!).queryByText('Verified')).toBeNull();
  });

  it('resumes polling a stored job after a reload and never pays again', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, state: 'job', endpoint: ENDPOINT, jobId: 'job-1', paid: true }));
    serve(
      (paid) => (paid ? json(202, { jobId: 'job-2' }) : r402()),
      (n) => (n === 0 ? json(200, { status: 'running', releaseHash: RELEASE_HASH }) : json(200, { status: 'done', releaseHash: RELEASE_HASH, attestationTx: TX, reportURI: 'ipfs://bafyreport', verdict: 'problems' })),
    );
    open();
    expect(await screen.findByText(/Reviewing/)).toBeInTheDocument();
    expect(await screen.findByText('Problems found')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'GET').map((c) => c.url)).toContain(`${ENDPOINT}/job-1`);
    expect(posts()).toHaveLength(0);
    expect(signTypedData).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /request a review|sign and pay/i })).toBeNull();
  });

  it('a reviewer error before payment offers a retry that does not sign', async () => {
    serve((paid, n) => (n === 0 ? json(503, { message: 'the reviewer cannot attest right now' }) : r402()));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    expect(await screen.findByText(/cannot attest right now/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Sign and pay 1 USDC' })).toBeInTheDocument();
    expect(posts().map((c) => c.paid)).toEqual([false, false]);
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it('a reviewer 5xx after a signed payment is stored as "maybe paid" with the nonce; checking again never re-signs', async () => {
    serve(
      (paid, n) => (paid ? json(502, { message: 'settlement outcome unknown' }) : n === 0 ? r402() : json(202, { jobId: 'job-1' })),
      () => json(200, { status: 'running', releaseHash: RELEASE_HASH }),
    );
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign and pay 1 USDC' }));
    expect(await screen.findByText(/may have gone through/)).toBeInTheDocument();
    const paidHeader = (vi.mocked(fetch).mock.calls.find(([, i]) => new Headers(i?.headers).get('payment-signature'))![1] as RequestInit).headers;
    const nonce = (decodePaymentSignatureHeader(new Headers(paidHeader).get('payment-signature')!).payload as any).authorization.nonce;
    expect(screen.getByText(nonce)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ state: 'maybe-paid', nonce });
    expect(screen.queryByRole('button', { name: /sign and pay/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/Reviewing/)).toBeInTheDocument();
    expect(posts().map((c) => c.paid)).toEqual([false, true, false]);
    expect(signTypedData).toHaveBeenCalledTimes(1);
  });

  it('a "maybe paid" job survives a reload and is shown, not paid again', async () => {
    const nonce = `0x${'12'.repeat(32)}`;
    localStorage.setItem(KEY, JSON.stringify({ v: 1, state: 'maybe-paid', endpoint: ENDPOINT, nonce, from: payer.address, validBefore: '1800000300' }));
    open();
    expect(await screen.findByText(/may have gone through/)).toBeInTheDocument();
    expect(screen.getByText(nonce)).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Request a review' })).toBeNull();
  });

  it('on the wrong chain asks the wallet to switch and signs nothing', async () => {
    chainId = 1;
    serve(() => r402());
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign and pay 1 USDC' }));
    await waitFor(() => expect(switchChain).toHaveBeenCalledWith(42161));
    expect(await screen.findByText(/Arbitrum One/, { selector: '[role=alert], [role=alert] *' })).toBeInTheDocument();
    expect(signTypedData).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(1);
  });

  it('a release that could not be verified offers no review request', async () => {
    resolveRelease.mockRejectedValue(new Error('proof failed'));
    open();
    expect(await screen.findByText(/couldn.t verify/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request a review' })).toBeNull();
  });

  it('after the confirm click only "Waiting for your wallet…" shows until the wallet answers', async () => {
    const sig = deferred<Hex>();
    signTypedData.mockImplementationOnce(() => sig.promise);
    serve((paid) => (paid ? json(202, { jobId: 'job-1' }) : r402()), () => json(200, { status: 'running', releaseHash: RELEASE_HASH }));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request a review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign and pay 1 USDC' }));
    expect(await screen.findByText('Waiting for your wallet…')).toBeInTheDocument();
    for (const name of [/sign and pay/i, /cancel/i, /disconnect/i]) expect(screen.queryByRole('button', { name })).toBeNull();
    sig.resolve(await payer.signTypedData(signTypedData.mock.calls[0][0]));
    expect(await screen.findByText(/Reviewing/)).toBeInTheDocument();
  });

  it('a double click on "Request a review" sends one request', async () => {
    serve(() => r402());
    open();
    const b = await screen.findByRole('button', { name: 'Request a review' });
    act(() => {
      b.click();
      b.click();
    });
    await screen.findByRole('button', { name: 'Sign and pay 1 USDC' });
    expect(posts()).toHaveLength(1);
  });
});

describe('an earlier signed payment that may still settle', () => {
  const soon = () => String(Math.floor(Date.now() / 1000) + 300);
  const NONCE = `0x${'34'.repeat(32)}`;
  const stored = (state: 'maybe-paid' | 'refused', validBefore = soon()) =>
    JSON.stringify(
      state === 'maybe-paid'
        ? { v: 1, state, endpoint: ENDPOINT, nonce: NONCE, from: payer.address, validBefore }
        : { v: 1, state, endpoint: ENDPOINT, nonce: NONCE, validBefore, reason: 'the reviewer refused the payment' },
    );

  it('is still warned about after Check again → wrong chain → Try again', async () => {
    chainId = 1;
    localStorage.setItem(KEY, stored('maybe-paid'));
    serve(() => r402());
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/may still settle/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and pay 1 USDC' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Sign and pay 1 USDC' });
    expect(screen.getByText(/may still settle/)).toBeInTheDocument();
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it('stored after the page was mounted (another tab) is warned about at confirm', async () => {
    serve(() => r402());
    open();
    const b = await screen.findByRole('button', { name: 'Request a review' });
    localStorage.setItem(KEY, stored('maybe-paid')); // no storage event in this tab
    fireEvent.click(b);
    await screen.findByRole('button', { name: 'Sign and pay 1 USDC' });
    expect(screen.getByText(/may still settle/)).toBeInTheDocument();
  });

  it('written by another tab shows up here through the storage event', async () => {
    open();
    await screen.findByRole('button', { name: 'Request a review' });
    localStorage.setItem(KEY, stored('maybe-paid'));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: localStorage.getItem(KEY) }));
    });
    expect(await screen.findByText(/may have gone through/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request a review' })).toBeNull();
  });

  it('a refused payment still valid is warned about, and its copy does not promise nothing moved', async () => {
    localStorage.setItem(KEY, stored('refused'));
    serve(() => r402());
    open();
    expect(await screen.findByText(/refused your signed payment/)).toBeInTheDocument();
    expect(screen.queryByText(/should not have moved/)).toBeNull();
    expect(screen.getByText(/can still be used until/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Request again' }));
    await screen.findByRole('button', { name: 'Sign and pay 1 USDC' });
    expect(screen.getByText(/may still settle/)).toBeInTheDocument();
  });

  it('an expired one is not warned about', async () => {
    localStorage.setItem(KEY, stored('refused', String(Math.floor(Date.now() / 1000) - 10)));
    serve(() => r402());
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Request again' }));
    await screen.findByRole('button', { name: 'Sign and pay 1 USDC' });
    expect(screen.queryByText(/may still settle/)).toBeNull();
  });
});

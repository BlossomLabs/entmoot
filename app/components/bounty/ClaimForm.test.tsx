import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { type Address, type Hex, BaseError, ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, keccak256, toBytes } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderRoutes } from '../../../test/app/render';
import type { Release } from '../../lib/packages';
import type { ReviewListJson } from '../../lib/reviews-api';
import { bountyPoolAbi } from '../../lib/wallet';

const POOL: Address = '0x1111111111111111111111111111111111111111';
const CH = `0xe30101701220${'22'.repeat(32)}` as Hex;
const TX = `0x${'ee'.repeat(32)}` as Hex;
const REPORT = 'The setup wizard defaults the fee recipient to the packager address.';

const resolveRelease = vi.fn();
const readRootText = vi.fn();
vi.mock('../../lib/packages', async (orig) => ({
  ...(await orig<typeof import('../../lib/packages')>()),
  resolveRelease: (...a: unknown[]) => resolveRelease(...a),
  readRootText: (...a: unknown[]) => readRootText(...a),
}));
const fetchReviews = vi.fn();
vi.mock('../../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../../lib/reviews-api')>()),
  fetchReviews: (...a: unknown[]) => fetchReviews(...a),
}));
const fetchPackages = vi.fn();
const fetchPackage = vi.fn();
vi.mock('../../lib/index-api', async (orig) => ({
  ...(await orig<typeof import('../../lib/index-api')>()),
  fetchPackages: (...a: unknown[]) => fetchPackages(...a),
  fetchPackage: (...a: unknown[]) => fetchPackage(...a),
}));
vi.mock('../../lib/deployments', () => ({ deployment: () => ({ l2: { bountyPool: POOL } }) }));

const simulate = vi.fn();
const send = vi.fn();
const switchChain = vi.fn(async () => {});
let chainId = 42161;
let status: 'connected' | 'disconnected' = 'connected';
const ADDRESS: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
vi.mock('../../lib/wallet', async (orig) => ({
  ...(await orig<typeof import('../../lib/wallet')>()),
  WalletProvider: ({ children }: { children: ReactNode }) => children,
  useWallet: () => ({
    status,
    address: status === 'connected' ? ADDRESS : undefined,
    chainId,
    connectors: [{ id: 'injected', name: 'Browser wallet' }],
    connect: vi.fn(),
    disconnect: vi.fn(),
    wallet: { account: () => ({ address: ADDRESS, chainId }), signTypedData: vi.fn(), switchChain },
    claim: { simulate, send },
  }),
}));

const { default: ClaimForm, claimRevertReason, contactLink, MAX_REPORT_BYTES } = await import('./ClaimForm');

const release: Release = {
  contenthash: CH,
  cid: 'bafyrelease',
  texts: {},
  steps: [
    { id: 'colibri', status: 'ok' },
    { id: 'proof', status: 'ok' },
    { id: 'ipfs', status: 'pending' },
  ],
};
const covered: ReviewListJson = {
  reviews: [{ agentId: '7', verdict: 'pass', timestamp: 1_800_000_000, reportURI: 'ipfs://bafyreport', approvedAtAttestation: true, covered: true, coveredUntil: 1_807_776_000, missed: false, closed: false }],
  unvetted: 0,
  skipped: 0,
  indexedAt: 1,
  openClaims: 0,
};
const notCovered: ReviewListJson = { ...covered, reviews: [{ ...covered.reviews[0], covered: false, coveredUntil: null }] };

let fetchCalls: { url: string; body?: unknown }[];
const open = (path = '/bounty?ns=dnp&name=prysm&version=3.0.29') => renderRoutes(path, [{ path: '/bounty', element: <ClaimForm /> }]);
const filed = () => screen.findByRole('button', { name: 'File claim on Arbitrum' });

beforeEach(() => {
  chainId = 42161;
  status = 'connected';
  fetchCalls = [];
  for (const f of [simulate, send, switchChain]) f.mockReset();
  simulate.mockResolvedValue(undefined);
  send.mockResolvedValue(TX);
  resolveRelease.mockReset().mockResolvedValue(release);
  readRootText.mockReset().mockResolvedValue('mailto:security@blossom.example');
  fetchReviews.mockReset().mockResolvedValue(covered);
  fetchPackages.mockReset().mockResolvedValue([]);
  fetchPackage.mockReset().mockResolvedValue({ ns: 'dnp', name: 'prysm', categories: [], versions: 1, versionsList: [] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), body: init?.body });
      return new Response('{}', { status: 404 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function writeReport(text = REPORT) {
  fireEvent.change(await screen.findByLabelText('Your report'), { target: { value: text } });
}

describe('ClaimForm', () => {
  it('sends claim(keccak256(contenthash), keccak256(report bytes)) to the pool after a passing simulation', async () => {
    open();
    await writeReport();
    expect(await screen.findByText(keccak256(toBytes(REPORT)))).toBeInTheDocument();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const args = { pool: POOL, releaseHash: keccak256(CH), evidenceHash: keccak256(toBytes(REPORT)) };
    expect(simulate).toHaveBeenCalledWith(args);
    expect(send).toHaveBeenCalledWith(args);
    expect(simulate.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', '3.0.29', expect.anything());
    expect(await screen.findByRole('link', { name: /arbiscan/i })).toHaveAttribute('href', `https://arbiscan.io/tx/${TX}`);
    expect(screen.getByRole('button', { name: 'File claim on Arbitrum' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'File another claim' }));
    expect(screen.getByLabelText('Your report')).toHaveValue('');
    expect(screen.queryByText(keccak256(toBytes(REPORT)))).toBeNull();
  });

  it('hashes a report file from its bytes', async () => {
    open();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
    const file = new File([bytes], 'report.pdf', { type: 'application/pdf' });
    fireEvent.change(await screen.findByLabelText('Or a report file'), { target: { files: [file] } });
    expect(await screen.findByText(keccak256(bytes))).toBeInTheDocument();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalledWith({ pool: POOL, releaseHash: keccak256(CH), evidenceHash: keccak256(bytes) }));
  });

  it('refuses a report file over 10 MB', async () => {
    open();
    const file = new File(['x'], 'huge.bin');
    Object.defineProperty(file, 'size', { value: MAX_REPORT_BYTES + 1 });
    fireEvent.change(await screen.findByLabelText('Or a report file'), { target: { files: [file] } });
    expect(await screen.findByText(/larger than 10 MB/)).toBeInTheDocument();
    expect(await filed()).toBeDisabled();
  });

  it('never sends the report anywhere: no request carries it', async () => {
    open();
    await writeReport();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalled());
    for (const c of fetchCalls) {
      expect(c.url).not.toContain('fee recipient');
      expect(String(c.body ?? '')).not.toContain('fee recipient');
    }
    const passed = JSON.stringify([...resolveRelease.mock.calls, ...fetchReviews.mock.calls, ...simulate.mock.calls, ...send.mock.calls, ...readRootText.mock.calls]);
    expect(passed).not.toContain('fee recipient');
  });

  it('on the wrong chain shows a switch prompt and never simulates or sends', async () => {
    chainId = 1;
    open();
    await writeReport();
    expect(await filed()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Arbitrum One' }));
    expect(switchChain).toHaveBeenCalledWith(42161);
    fireEvent.click(await filed());
    expect(simulate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('without a wallet asks to connect and sends nothing', async () => {
    status = 'disconnected';
    open();
    await writeReport();
    expect(await screen.findByRole('button', { name: 'Connect Browser wallet' })).toBeInTheDocument();
    expect(await filed()).toBeDisabled();
  });

  it('a release with no covered review shows "Not covered — a claim would revert" and disables submit', async () => {
    fetchReviews.mockResolvedValue(notCovered);
    open();
    await writeReport();
    expect(await screen.findByText('Not covered — a claim would revert')).toBeInTheDocument();
    expect(await filed()).toBeDisabled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it('shows the revert reason when the simulation fails, and sends nothing', async () => {
    const data = encodeErrorResult({ abi: bountyPoolAbi, errorName: 'NotCovered', args: [keccak256(CH)] });
    simulate.mockRejectedValue(
      new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: bountyPoolAbi, data, functionName: 'claim' }), {
        abi: bountyPoolAbi,
        functionName: 'claim',
        args: [keccak256(CH), keccak256(toBytes(REPORT))],
        contractAddress: POOL,
      }),
    );
    open();
    await writeReport();
    fireEvent.click(await filed());
    expect(await screen.findByRole('alert')).toHaveTextContent(/no approved reviewer's good-to-go review .* is covered now/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('a release that fails verification shows no claim form', async () => {
    resolveRelease.mockResolvedValue({ ...release, steps: [{ id: 'colibri', status: 'ok' }, { id: 'proof', status: 'failed' }, { id: 'ipfs', status: 'pending' }] });
    open();
    expect(await screen.findByText(/Couldn't verify this release/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'File claim on Arbitrum' })).toBeNull();
  });

  it('picks a release namespace, then name, then version, and resolves it by versionName rules', async () => {
    open('/bounty');
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'public' } });
    fireEvent.change(screen.getByLabelText('Package'), { target: { value: 'geth' } });
    fireEvent.change(screen.getByLabelText('Version or tag'), { target: { value: '1.0.0-rc.1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check release' }));
    expect(await screen.findByText(/invalid tag/)).toBeInTheDocument();
    expect(resolveRelease).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Version or tag'), { target: { value: '1.2.3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check release' }));
    await waitFor(() => expect(resolveRelease).toHaveBeenCalledWith('public', 'geth', '1.2.3', expect.anything()));
    expect(await screen.findByText('v1-2-3.geth.public.dappnode.blossomlabs.eth')).toBeInTheDocument();
  });

  it('shows the verified security contact as a mailto link', async () => {
    open();
    const link = await screen.findByRole('link', { name: 'security@blossom.example' });
    expect(link).toHaveAttribute('href', 'mailto:security@blossom.example');
    expect(screen.getByText(/security-contact/)).toBeInTheDocument();
    expect(screen.getAllByText('Verified').length).toBeGreaterThan(0);
  });

  it('shows an unsafe security contact as plain text', async () => {
    readRootText.mockResolvedValue('javascript:alert(1)');
    open();
    expect(await screen.findByText('javascript:alert(1)')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /javascript/ })).toBeNull();
  });
});

describe('contactLink', () => {
  it('links only mailto, https and bare email addresses', () => {
    expect(contactLink('mailto:a@b.org')).toBe('mailto:a@b.org');
    expect(contactLink('https://x.org/security')).toBe('https://x.org/security');
    expect(contactLink('a@b.org')).toBe('mailto:a@b.org');
    expect(contactLink('http://x.org')).toBeUndefined();
    expect(contactLink('javascript:alert(1)')).toBeUndefined();
    expect(contactLink('data:text/html,hi')).toBeUndefined();
    expect(contactLink('Signal: +1 555')).toBeUndefined();
  });
});

describe('claimRevertReason', () => {
  it('names an EmptyEvidence revert', () => {
    const data = encodeErrorResult({ abi: bountyPoolAbi, errorName: 'EmptyEvidence' });
    const e = new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: bountyPoolAbi, data, functionName: 'claim' }), { abi: bountyPoolAbi, functionName: 'claim', args: [keccak256(CH), `0x${'00'.repeat(32)}`] });
    expect(claimRevertReason(e)).toMatch(/report hash is empty/i);
  });
  it('falls back to the short message', () => {
    expect(claimRevertReason(new BaseError('User rejected the request.'))).toBe('User rejected the request.');
    expect(claimRevertReason(new Error('boom'))).toBe('boom');
  });
});

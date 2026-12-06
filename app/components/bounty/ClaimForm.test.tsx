import { fireEvent, screen, waitFor } from '@testing-library/react';
import { Link } from 'react-router';
import type { ReactNode } from 'react';
import { type Address, type Hex, BaseError, ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, keccak256, toBytes } from 'viem';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { renderRoutes } from '../../../test/app/render';
import type { Release } from '../../lib/packages';
import type { ReviewListJson } from '../../lib/reviews-api';
import { bountyPoolAbi } from '../../lib/wallet';
import { evidenceCommitment } from '../../../reviews/evidence';

const POOL: Address = '0x1111111111111111111111111111111111111111';
const CH = `0xe30101701220${'22'.repeat(32)}` as Hex;
const TX = `0x${'ee'.repeat(32)}` as Hex;
const REPORT = 'The setup wizard defaults the fee recipient to the packager address.';
const SALT = `0x${'5a'.repeat(32)}` as Hex;
vi.mock('../../../reviews/evidence', async (orig) => ({
  ...(await orig<typeof import('../../../reviews/evidence')>()),
  newSalt: () => SALT,
}));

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
const ADDRESS2: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
/** What wallet.account() answers live (the wallet may change after render). */
let live: { address: Address; chainId: number };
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
    wallet: { account: () => live, signTypedData: vi.fn(), switchChain },
    claim: { simulate, send },
  }),
}));

const { default: ClaimForm, claimRevertReason, contactLink, MAX_REPORT_BYTES, RECEIPT_URL_TTL_MS } = await import('./ClaimForm');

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

const commit = (claimant: Address, bytes: Uint8Array) => evidenceCommitment(claimant, SALT, bytes);

beforeEach(() => {
  chainId = 42161;
  live = { address: ADDRESS, chainId: 42161 };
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

/** Stubs the receipt download: object URLs, and the link click (jsdom can't navigate to a blob: URL). */
function stubDownload(create: (b: Blob) => string = () => 'blob:receipt', revoke: (url: string) => void = () => {}) {
  const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  URL.createObjectURL = create;
  URL.revokeObjectURL = revoke;
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  onTestFinished(() => {
    vi.useRealTimers();
    click.mockRestore();
    Object.assign(URL, { createObjectURL: saved.create, revokeObjectURL: saved.revoke });
  });
}

async function writeReport(text = REPORT) {
  fireEvent.change(await screen.findByLabelText('Your report'), { target: { value: text } });
}

describe('ClaimForm', () => {
  it('sends claim(keccak256(contenthash), commitment(account, salt, report)) to the pool after a passing simulation', async () => {
    open();
    await writeReport();
    expect(await screen.findByText(keccak256(toBytes(REPORT)))).toBeInTheDocument();
    expect(screen.getByText(SALT)).toBeInTheDocument();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const args = { pool: POOL, claimant: ADDRESS, releaseHash: keccak256(CH), evidenceHash: commit(ADDRESS, toBytes(REPORT)) };
    expect(simulate).toHaveBeenCalledWith(args);
    expect(send).toHaveBeenCalledWith(args);
    expect(simulate.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', '3.0.29', expect.anything());
    expect(await screen.findByRole('link', { name: /arbiscan/i })).toHaveAttribute('href', `https://arbiscan.io/tx/${TX}`);
    expect(screen.getByRole('button', { name: 'File claim on Arbitrum' })).toBeDisabled();
    // the receipt was not downloaded: "File another claim" warns first and keeps everything
    fireEvent.click(screen.getByRole('button', { name: 'File another claim' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/haven't downloaded the claim receipt/);
    expect(screen.getByText(keccak256(toBytes(REPORT)))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard the receipt and file another claim' }));
    expect(screen.getByLabelText('Your report')).toHaveValue('');
    expect(screen.queryByText(keccak256(toBytes(REPORT)))).toBeNull();
  });

  it('after the receipt was downloaded, "File another claim" starts over without a warning', async () => {
    stubDownload();
    open();
    await writeReport();
    fireEvent.click(await filed());
    fireEvent.click(await screen.findByRole('button', { name: 'Download claim receipt' }));
    fireEvent.click(screen.getByRole('button', { name: 'File another claim' }));
    expect(screen.queryByText(/haven't downloaded the claim receipt/)).toBeNull();
    expect(screen.getByLabelText('Your report')).toHaveValue('');
  });

  it('guards leaving the page while the sent claim\'s receipt is not downloaded', async () => {
    stubDownload();
    const leave = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    open();
    await writeReport();
    expect(leave()).toBe(false); // nothing sent yet
    fireEvent.click(await filed());
    await screen.findByRole('button', { name: 'Download claim receipt' });
    expect(leave()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Download claim receipt' }));
    expect(leave()).toBe(false);
  });

  it('revokes the receipt download URL only after a delay, not while the download starts', async () => {
    const revoke = vi.fn();
    stubDownload(undefined, revoke);
    open();
    await writeReport();
    fireEvent.click(await filed());
    const download = await screen.findByRole('button', { name: 'Download claim receipt' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(download);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(RECEIPT_URL_TTL_MS - 1);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revoke).toHaveBeenCalledWith('blob:receipt');
  });

  it('hashes a report file from its bytes', async () => {
    open();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
    const file = new File([bytes], 'report.pdf', { type: 'application/pdf' });
    fireEvent.change(await screen.findByLabelText('Or a report file'), { target: { files: [file] } });
    expect(await screen.findByText(keccak256(bytes))).toBeInTheDocument();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalledWith({ pool: POOL, claimant: ADDRESS, releaseHash: keccak256(CH), evidenceHash: commit(ADDRESS, bytes) }));
  });

  it('while a file is the report, the text box is cleared and disabled until the file is removed', async () => {
    open();
    await writeReport();
    const file = new File([new Uint8Array([1, 2, 3])], 'report.bin');
    fireEvent.change(await screen.findByLabelText('Or a report file'), { target: { files: [file] } });
    expect(await screen.findByText(keccak256(new Uint8Array([1, 2, 3])))).toBeInTheDocument();
    expect(screen.getByLabelText('Your report')).toHaveValue('');
    expect(screen.getByLabelText('Your report')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove the file' }));
    expect(screen.getByLabelText('Your report')).toBeEnabled();
  });

  it('offers a claim receipt (claimant, salt, hashes, tx) as a local download after sending', async () => {
    const blobs: Blob[] = [];
    stubDownload((b) => (blobs.push(b), 'blob:receipt'));
    open();
    await writeReport();
    fireEvent.click(await filed());
    fireEvent.click(await screen.findByRole('button', { name: 'Download claim receipt' }));
    expect(blobs).toHaveLength(1);
    expect(JSON.parse(await blobs[0].text())).toEqual({
      releaseHash: keccak256(CH),
      claimant: ADDRESS,
      salt: SALT,
      reportHash: keccak256(toBytes(REPORT)),
      evidenceHash: commit(ADDRESS, toBytes(REPORT)),
      chainId: 42161,
      pool: POOL,
      txHash: TX,
    });
  });

  it('an account change between simulation and sending recomputes the commitment; nothing stale is sent', async () => {
    simulate.mockImplementationOnce(async () => {
      live = { address: ADDRESS2, chainId: 42161 };
    });
    open();
    await writeReport();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(simulate.mock.calls[1][0]).toMatchObject({ claimant: ADDRESS2, evidenceHash: commit(ADDRESS2, toBytes(REPORT)) });
    expect(send).toHaveBeenCalledWith({ pool: POOL, claimant: ADDRESS2, releaseHash: keccak256(CH), evidenceHash: commit(ADDRESS2, toBytes(REPORT)) });
  });

  it('the live chain decides: rendered on Arbitrum One but the wallet now on another chain → no simulation, no send', async () => {
    live = { address: ADDRESS, chainId: 1 };
    open();
    await writeReport();
    fireEvent.click(await filed());
    expect(await screen.findByRole('alert')).toHaveTextContent(/not on Arbitrum One/);
    expect(simulate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('disables filing while the picker no longer matches the checked release', async () => {
    open();
    await writeReport();
    expect(await filed()).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Version or tag'), { target: { value: '3.0.30' } });
    expect(await filed()).toBeDisabled();
    expect(screen.getByText(/Check the release again/)).toBeInTheDocument();
  });

  it('follows a change of ?ns&name&version', async () => {
    renderRoutes('/bounty?ns=dnp&name=prysm&version=3.0.29', [
      {
        path: '/bounty',
        element: (
          <>
            <ClaimForm />
            <Link to="/bounty?ns=public&name=geth&version=1.2.3">other</Link>
          </>
        ),
      },
    ]);
    await waitFor(() => expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', '3.0.29', expect.anything()));
    fireEvent.click(screen.getByRole('link', { name: 'other' }));
    await waitFor(() => expect(resolveRelease).toHaveBeenCalledWith('public', 'geth', '1.2.3', expect.anything()));
    expect(screen.getByLabelText('Package')).toHaveValue('geth');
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
      expect(c.url + String(c.body ?? '')).not.toContain(SALT.slice(2));
    }
    const passed = JSON.stringify([...resolveRelease.mock.calls, ...fetchReviews.mock.calls, ...simulate.mock.calls, ...send.mock.calls, ...readRootText.mock.calls]);
    expect(passed).not.toContain('fee recipient');
    expect(passed).not.toContain(SALT.slice(2));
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

  it("the index's \"not covered\" is a warning, not a gate: filing stays possible and still goes through the simulation (M6)", async () => {
    fetchReviews.mockResolvedValue(notCovered);
    open();
    await writeReport();
    const warning = await screen.findByText(/Entmoot's index shows no covered review/);
    expect(warning.closest('[role="note"]')).not.toBeNull();
    expect(await filed()).toBeEnabled();
    fireEvent.click(await filed());
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(simulate.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
  });

  it('not covered on the index and the simulation reverts: nothing is sent (M6)', async () => {
    fetchReviews.mockResolvedValue(notCovered);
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
    expect(await screen.findByRole('alert')).toHaveTextContent(/NotCovered/);
    expect(send).not.toHaveBeenCalled();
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
    expect(contactLink('mailto:a@b.org?cc=evil@x.org&body=hi')).toBe('mailto:a@b.org');
    expect(contactLink('mailto:%ZZ')).toBeUndefined();
    expect(contactLink('mailto:a%40b.org')).toBe('mailto:a@b.org');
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

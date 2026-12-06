import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Link } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, renderRoutes } from '../../test/app/render';
import type { PackageDetail } from '../lib/index-api';
import { InvalidNameError, ReleaseError, type Release } from '../lib/packages';
import type { ReleaseFile } from '../lib/release';

const fetchPackage = vi.fn();
const resolveRelease = vi.fn();
const releaseManifest = vi.fn();
const releaseFiles = vi.fn();
const downloadFile = vi.fn();
vi.mock('../lib/index-api', async (orig) => ({
  ...(await orig<typeof import('../lib/index-api')>()),
  fetchPackage: (...a: unknown[]) => fetchPackage(...a),
}));
vi.mock('../lib/packages', async (orig) => ({
  ...(await orig<typeof import('../lib/packages')>()),
  resolveRelease: (...a: unknown[]) => resolveRelease(...a),
}));
vi.mock('../lib/release', async (orig) => ({
  ...(await orig<typeof import('../lib/release')>()),
  releaseManifest: (...a: unknown[]) => releaseManifest(...a),
  releaseFiles: (...a: unknown[]) => releaseFiles(...a),
  downloadFile: (...a: unknown[]) => downloadFile(...a),
}));
const fetchReviews = vi.fn();
const fetchClaims = vi.fn();
const fetchPool = vi.fn();
const fetchReviewers = vi.fn();
vi.mock('../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../lib/reviews-api')>()),
  fetchReviews: (...a: unknown[]) => fetchReviews(...a),
  fetchClaims: (...a: unknown[]) => fetchClaims(...a),
  fetchPool: (...a: unknown[]) => fetchPool(...a),
  fetchReviewers: (...a: unknown[]) => fetchReviewers(...a),
}));
const { default: Version } = await import('./version');

const NAME = 'v3-0-29.prysm.dnp.dappnode.blossomlabs.eth';
const CH = ('0xe30101701220' + '22'.repeat(32)) as `0x${string}`;
const release = (texts: Record<string, string> = { version: '3.0.29' }): Release => ({
  contenthash: CH,
  cid: 'bafyrelease',
  texts,
  steps: [
    { id: 'colibri', status: 'ok' },
    { id: 'proof', status: 'ok' },
    { id: 'ipfs', status: 'pending' },
  ],
});
const files: ReleaseFile[] = [
  { name: 'dappnode_package.json', size: 2048, cid: 'bafkmanifest' },
  { name: 'prysm.dnp.dappnode.eth_3.0.29_linux-amd64.txz', size: 150_000_000, cid: 'bafyimage' },
];
const detail: PackageDetail = {
  ns: 'dnp',
  name: 'prysm',
  categories: [],
  latest: '3.0.29',
  versions: 1,
  versionsList: [{ version: '3.0.29', contenthash: CH, index: 0 }],
};

const routes = [{ path: '/packages/:ns/:name/:version', element: <Version /> }];
const status = (id: string) => within(screen.getByTestId(`step-${id}`));

beforeEach(() => {
  for (const f of [fetchPackage, resolveRelease, releaseManifest, releaseFiles, downloadFile, fetchReviews, fetchClaims, fetchPool, fetchReviewers]) f.mockReset();
  fetchReviews.mockResolvedValue({ reviews: [], unvetted: 0, skipped: 0, indexedAt: 1, openClaims: 0 });
  fetchClaims.mockResolvedValue([]);
  fetchPool.mockResolvedValue({ balance: '50000000', caps: { critical: '30000000', high: '10000000', medium: '3000000' } });
  fetchReviewers.mockResolvedValue([]);
  fetchPackage.mockResolvedValue(detail);
  resolveRelease.mockResolvedValue(release());
  releaseFiles.mockResolvedValue(files);
  releaseManifest.mockResolvedValue({ upstreamVersion: 'v7.3.1' });
});

describe('Version', () => {
  it('shows colibri, proof and ipfs going from pending to ok', async () => {
    const r = deferred<Release>();
    const f = deferred<ReleaseFile[]>();
    resolveRelease.mockReturnValue(r.promise);
    releaseFiles.mockReturnValue(f.promise);
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);

    for (const id of ['colibri', 'proof', 'ipfs']) expect(status(id).getByText('Checking…')).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
    await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
    expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', '3.0.29', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect((resolveRelease.mock.calls[0][3] as { kind?: string }).kind).toBeUndefined();

    await act(async () => r.resolve(release()));
    await waitFor(() => expect(status('colibri').getByText('Passed')).toBeInTheDocument());
    expect(status('proof').getByText('Passed')).toBeInTheDocument();
    expect(status('ipfs').getByText('Checking…')).toBeInTheDocument();
    expect(screen.getByText('Verified')).toBeInTheDocument();
    expect(screen.queryByText('Content-checked')).toBeNull();
    expect(releaseFiles).toHaveBeenCalledWith('bafyrelease', expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await act(async () => f.resolve(files));
    await waitFor(() => expect(status('ipfs').getByText('Passed')).toBeInTheDocument());
    expect(screen.getAllByText('Content-checked').length).toBeGreaterThan(0);
    expect(screen.getByText('Verified')).toBeInTheDocument();
  });

  it("on an UnverifiedError shows Couldn't verify and no Verified label", async () => {
    resolveRelease.mockRejectedValue(
      new ReleaseError('could not resolve', [
        { id: 'colibri', status: 'failed', detail: 'Colibri could not verify eth_call' },
        { id: 'proof', status: 'pending' },
        { id: 'ipfs', status: 'pending' },
      ]),
    );
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't verify");
    expect(alert).toHaveTextContent('Colibri could not verify eth_call');
    expect(status('colibri').getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.queryByText('Content-checked')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
    expect(releaseFiles).not.toHaveBeenCalled();
  });

  it('on a failed IPFS check shows Couldn\'t verify and drops the Verified label', async () => {
    releaseFiles.mockRejectedValue(new Error('block bafy does not match its CID'));
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('block bafy does not match its CID');
    expect(status('ipfs').getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.queryByText('Content-checked')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
  });

  it('a bad version in the URL is an error, not a lookup', async () => {
    resolveRelease.mockRejectedValue(new InvalidNameError('invalid version "3..x"'));
    renderRoutes('/packages/dnp/prysm/3..x', routes);
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid/);
    expect(resolveRelease).not.toHaveBeenCalled();
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('GetRelease shows the npx command with a copy button', async () => {
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    expect(screen.getByText(`npx entmoot pull ${NAME}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
    expect(screen.getAllByText(NAME).length).toBeGreaterThan(0);
  });

  it('downloads a file with progress and Cancel', async () => {
    let signal: AbortSignal | undefined;
    let progress: ((d: number, t: number) => void) | undefined;
    downloadFile.mockImplementation((_c: string, _n: string, p: (d: number, t: number) => void, s: AbortSignal) => {
      signal = s;
      progress = p;
      return new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
    });
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    const button = await screen.findByRole('button', { name: 'Download dappnode_package.json' });
    fireEvent.click(button);
    expect(downloadFile).toHaveBeenCalledWith('bafkmanifest', 'dappnode_package.json', expect.any(Function), expect.any(AbortSignal));
    act(() => progress!(1024, 2048));
    expect(screen.getByRole('progressbar', { name: 'dappnode_package.json download' })).toHaveAttribute('value', '1024');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel download of dappnode_package.json' }));
    expect(signal!.aborted).toBe(true);
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
  });

  it('renders the SecurityBanner when the security text record is set', async () => {
    resolveRelease.mockResolvedValue(release({ version: '3.0.29', security: 'CVE-2026-1: update to 3.0.30' }));
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    expect(await screen.findByRole('note')).toHaveTextContent('CVE-2026-1: update to 3.0.30');
  });

  it('no SecurityBanner without a security record', async () => {
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    await screen.findByText('Verified');
    expect(screen.queryByText('Security notice')).toBeNull();
  });

  it('resolves a tag by name inference (no kind)', async () => {
    renderRoutes('/packages/dnp/prysm/quickbeam', routes);
    await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
    expect(resolveRelease.mock.calls[0].slice(0, 3)).toEqual(['dnp', 'prysm', 'quickbeam']);
    expect((resolveRelease.mock.calls[0][3] as { kind?: string }).kind).toBeUndefined();
    expect(screen.getByText('npx entmoot pull quickbeam.prysm.dnp.dappnode.blossomlabs.eth')).toBeInTheDocument();
  });

  it('resolves a tag that starts with a digit (2024) as a tag', async () => {
    renderRoutes('/packages/dnp/prysm/2024', routes);
    await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
    expect(resolveRelease.mock.calls[0].slice(0, 3)).toEqual(['dnp', 'prysm', '2024']);
    expect((resolveRelease.mock.calls[0][3] as { kind?: string }).kind).toBeUndefined();
    expect(screen.getByText('npx entmoot pull 2024.prysm.dnp.dappnode.blossomlabs.eth')).toBeInTheDocument();
  });

  it('resolves a non-plain version as a version with ?kind=version', async () => {
    renderRoutes('/packages/dnp/prysm/1.0.0-rc.1?kind=version', routes);
    await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
    expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', '1.0.0-rc.1', expect.objectContaining({ kind: 'version' }));
    expect(screen.getByText('npx entmoot pull v1-0-0-rc-1.prysm.dnp.dappnode.blossomlabs.eth')).toBeInTheDocument();
  });

  it('shows the verified security record even when the IPFS check fails, without the Verified label', async () => {
    resolveRelease.mockResolvedValue(release({ version: '3.0.29', security: 'CVE-2026-1: update to 3.0.30' }));
    releaseFiles.mockRejectedValue(new Error('block bafy does not match its CID'));
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    expect(await screen.findByRole('alert')).toHaveTextContent('block bafy does not match its CID');
    expect(screen.getByRole('note')).toHaveTextContent('CVE-2026-1: update to 3.0.30');
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('navigating from a verified version to another shows no Verified until the new one passes', async () => {
    const b = deferred<Release>();
    resolveRelease.mockImplementation((_ns: string, _n: string, v: string) =>
      v === '3.0.29' ? Promise.resolve(release()) : b.promise,
    );
    renderRoutes('/packages/dnp/prysm/3.0.29', [
      {
        path: '/packages/:ns/:name/:version',
        element: (
          <>
            <Version />
            <Link to="/packages/dnp/prysm/3.0.30">next version</Link>
          </>
        ),
      },
    ]);
    expect(await screen.findByText('Verified')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'next version' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('prysm 3.0.30'));
    expect(screen.queryByText('Verified')).toBeNull();
    expect(status('colibri').getByText('Checking…')).toBeInTheDocument();
    await act(async () => b.resolve({ ...release({ version: '3.0.30' }), cid: 'bafyother' }));
    expect(await screen.findByText('Verified')).toBeInTheDocument();
  });

  it('aborts the check when it unmounts', async () => {
    resolveRelease.mockReturnValue(new Promise(() => {}));
    const { unmount } = renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
    const signal = (resolveRelease.mock.calls[0][3] as { signal: AbortSignal }).signal;
    unmount();
    await waitFor(() => expect(signal.aborted).toBe(true));
  });

  it("labels index facts as From Entmoot's index", async () => {
    renderRoutes('/packages/dnp/prysm/3.0.29', routes);
    expect(await screen.findByText('Tagged latest')).toBeInTheDocument();
    expect(screen.getByText('Tagged latest').closest('[data-index-fact]')).toHaveTextContent("From Entmoot's index");
  });

  describe('reviews', () => {
    const review = (agentId: string) => ({
      agentId,
      verdict: 'pass',
      timestamp: 1_796_000_000,
      reportURI: 'ipfs://bafyreport',
      approvedAtAttestation: true,
      covered: true,
      coveredUntil: 1_796_000_000 + 90 * 86_400,
      missed: false,
      closed: false,
    });

    it('shows "Reviewed by N agents · X USDC at stake · no open claims" for the verified contenthash', async () => {
      fetchReviews.mockResolvedValue({ reviews: [review('1'), review('2')], unvetted: 0, skipped: 0, indexedAt: 1, openClaims: 0 });
      renderRoutes('/packages/dnp/prysm/3.0.29', routes);
      const line = await screen.findByText('Reviewed by 2 agents · 30 USDC at stake · no open claims');
      expect(fetchReviews).toHaveBeenCalledWith(CH, expect.any(AbortSignal));
      expect(fetchClaims).not.toHaveBeenCalled();
      const section = line.closest('section')!;
      expect(within(section).getByText("From Entmoot's index")).toBeInTheDocument();
      expect(within(section).queryByText('Verified')).toBeNull();
      // the index never changes the release's verified status
      expect(screen.getAllByText('Verified')).toHaveLength(1);
    });

    it('asks the index only after the resolve, with the contenthash it verified', async () => {
      const r = deferred<Release>();
      resolveRelease.mockReturnValue(r.promise);
      renderRoutes('/packages/dnp/prysm/3.0.29', routes);
      await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
      expect(fetchReviews).not.toHaveBeenCalled();
      const other = ('0xe30101701220' + '77'.repeat(32)) as `0x${string}`;
      await act(async () => r.resolve({ ...release(), contenthash: other }));
      await waitFor(() => expect(fetchReviews).toHaveBeenCalledWith(other, expect.any(AbortSignal)));
    });

    it('links Request a review with the encoded path and kind (M7)', async () => {
      renderRoutes('/packages/dnp/prysm/1.0.0-rc.1?kind=version', routes);
      expect(await screen.findByRole('link', { name: 'Request a review' })).toHaveAttribute('href', '/review/dnp/prysm/1.0.0-rc.1?kind=version');
    });

    it('shows no review line when the resolve failed', async () => {
      resolveRelease.mockRejectedValue(
        new ReleaseError('could not resolve', [
          { id: 'colibri', status: 'failed', detail: 'Colibri could not verify eth_call' },
          { id: 'proof', status: 'pending' },
          { id: 'ipfs', status: 'pending' },
        ]),
      );
      renderRoutes('/packages/dnp/prysm/3.0.29', routes);
      await screen.findByRole('alert');
      expect(fetchReviews).not.toHaveBeenCalled();
      expect(screen.queryByText(/Reviewed by|No reviews yet/)).toBeNull();
    });
  });
});

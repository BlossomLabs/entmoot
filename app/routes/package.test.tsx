import { screen, waitFor, within, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, renderRoutes } from '../../test/app/render';
import { IndexError, type PackageDetail } from '../lib/index-api';
import { ReleaseError, type Release } from '../lib/packages';
import type { DappnodeManifest } from '../lib/release';

const fetchPackage = vi.fn();
const resolveRelease = vi.fn();
const releaseManifest = vi.fn();
const releaseFiles = vi.fn();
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
}));
const fetchReviewsBatch = vi.fn();
vi.mock('../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../lib/reviews-api')>()),
  fetchReviewsBatch: (...a: unknown[]) => fetchReviewsBatch(...a),
}));
const { default: Package } = await import('./package');

const CH = '0xe30101701220' + '11'.repeat(32);
const detail = (o: Partial<PackageDetail> = {}): PackageDetail => ({
  ns: 'dnp',
  name: 'prysm',
  shortDescription: 'Indexed short description',
  categories: ['Indexed category'],
  latest: '3.0.29',
  quickbeam: '3.1.0',
  versions: 3,
  versionsList: [
    { version: '3.0.28', contenthash: CH as `0x${string}`, index: 0 },
    { version: '3.0.29', contenthash: CH as `0x${string}`, index: 1 },
    { version: '3.1.0', contenthash: CH as `0x${string}`, index: 2 },
  ],
  ...o,
});
const latest: Release = {
  contenthash: CH as `0x${string}`,
  cid: 'bafylatest',
  texts: { version: '3.0.29' },
  steps: [
    { id: 'colibri', status: 'ok' },
    { id: 'proof', status: 'ok' },
    { id: 'ipfs', status: 'pending' },
  ],
};
const manifest: DappnodeManifest = {
  shortDescription: 'Verified short description',
  description: 'Validate with Prysm, from the verified manifest.',
  categories: ['ETH2.0'],
  links: { homepage: 'https://prysm.example/' },
  upstreamVersion: 'v7.3.1',
  license: 'GPL-3.0',
  author: 'DAppNode Association',
};

const routes = [{ path: '/packages/:ns/:name', element: <Package /> }];

beforeEach(() => {
  for (const f of [fetchPackage, resolveRelease, releaseManifest, releaseFiles, fetchReviewsBatch]) f.mockReset();
  fetchReviewsBatch.mockResolvedValue({});
  fetchPackage.mockResolvedValue(detail());
  resolveRelease.mockResolvedValue(latest);
  releaseManifest.mockResolvedValue(manifest);
  releaseFiles.mockResolvedValue([]);
});

describe('Package', () => {
  it('builds the header from the verified latest manifest', async () => {
    renderRoutes('/packages/dnp/prysm', routes);
    expect(await screen.findByText('Verified short description')).toBeInTheDocument();
    expect(resolveRelease).toHaveBeenCalledWith('dnp', 'prysm', undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(releaseManifest).toHaveBeenCalledWith('bafylatest', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const header = screen.getByRole('region', { name: 'prysm' });
    expect(within(header).queryByText('Indexed short description')).toBeNull();
    expect(within(header).getByText('Verified')).toBeInTheDocument();
    expect(within(header).getByText('Content-checked')).toBeInTheDocument();
    expect(within(header).getByText('ETH2.0')).toBeInTheDocument();
    expect(within(header).getByText('prysm.dnp.dappnode.blossomlabs.eth')).toBeInTheDocument();
    expect(screen.getByText('Validate with Prysm, from the verified manifest.')).toBeInTheDocument();
    expect(screen.getByText('v7.3.1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'homepage' })).toHaveAttribute('href', 'https://prysm.example/');
    expect(screen.getByRole('link', { name: 'Check latest release' })).toHaveAttribute('href', '/packages/dnp/prysm/3.0.29');
  });

  it("shows the index card, labelled From Entmoot's index, while the latest release is checked", async () => {
    resolveRelease.mockReturnValue(new Promise(() => {}));
    renderRoutes('/packages/dnp/prysm', routes);
    const header = await screen.findByRole('region', { name: 'prysm' });
    expect(await within(header).findByText('Indexed short description')).toBeInTheDocument();
    expect(within(header).getByText("From Entmoot's index")).toBeInTheDocument();
    expect(within(header).getByText(/Checking the latest release/)).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it("says Couldn't verify, with the detail, and shows no Verified label when the check fails", async () => {
    resolveRelease.mockRejectedValue(
      new ReleaseError('could not resolve', [
        { id: 'colibri', status: 'failed', detail: 'Colibri could not verify eth_call' },
        { id: 'proof', status: 'pending' },
        { id: 'ipfs', status: 'pending' },
      ]),
    );
    renderRoutes('/packages/dnp/prysm', routes);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't verify");
    expect(alert).toHaveTextContent('Colibri could not verify eth_call');
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.getByText('Indexed short description')).toBeInTheDocument();
    expect(screen.getAllByText("From Entmoot's index").length).toBeGreaterThan(0);
  });

  it('keeps the verified tag but not the manifest when the manifest check fails', async () => {
    releaseManifest.mockRejectedValue(new Error('block bafy does not match its CID'));
    renderRoutes('/packages/dnp/prysm', routes);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't verify");
    expect(alert).toHaveTextContent('block bafy does not match its CID');
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.queryByText('Content-checked')).toBeNull();
    expect(screen.getByText('Indexed short description')).toBeInTheDocument();
  });

  it('shows latest and quickbeam tags, quickbeam with an Unreleased badge', async () => {
    renderRoutes('/packages/dnp/prysm', routes);
    await screen.findByText('Verified short description');
    const header = screen.getByRole('region', { name: 'prysm' });
    expect(within(header).getByText(/latest → 3\.0\.29/)).toBeInTheDocument();
    expect(within(header).getByText(/quickbeam → 3\.1\.0/)).toBeInTheDocument();
    expect(within(header).getByText('Unreleased')).toBeInTheDocument();
    const row = screen.getByRole('link', { name: '3.1.0' }).closest('tr')!;
    expect(within(row).getByText('quickbeam')).toBeInTheDocument();
    expect(within(row).getByText('Unreleased')).toBeInTheDocument();
    const latestRow = screen.getByRole('link', { name: '3.0.29' }).closest('tr')!;
    expect(within(latestRow).getByText('latest')).toBeInTheDocument();
    expect(within(latestRow).queryByText('Unreleased')).toBeNull();
  });

  it('no Unreleased badge when quickbeam is the latest release', async () => {
    fetchPackage.mockResolvedValue(detail({ quickbeam: '3.0.29' }));
    renderRoutes('/packages/dnp/prysm', routes);
    await screen.findByText('Verified short description');
    expect(screen.queryByText('Unreleased')).toBeNull();
  });

  it('lists versions newest first, each linking to its version page', async () => {
    renderRoutes('/packages/dnp/prysm', routes);
    const link = await screen.findByRole('link', { name: '3.0.29' });
    expect(link).toHaveAttribute('href', '/packages/dnp/prysm/3.0.29');
    const versionLinks = within(screen.getByRole('table', { name: 'Versions' }))
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(versionLinks).toEqual(['3.1.0', '3.0.29', '3.0.28']);
    expect(screen.getAllByText('v3-0-29').length).toBeGreaterThan(0);
  });

  it('shows each version\'s review count from one index request (M5)', async () => {
    const CH2 = ('0xe30101701220' + '99'.repeat(32)) as `0x${string}`;
    const CH3 = ('0xe30101701220' + '98'.repeat(32)) as `0x${string}`;
    fetchPackage.mockResolvedValue(
      detail({
        versionsList: [
          { version: '3.0.28', contenthash: CH3, index: 0 },
          { version: '3.0.29', contenthash: CH2, index: 1 },
        ],
      }),
    );
    fetchReviewsBatch.mockResolvedValue({ [CH2]: { reviews: 2, covered: true, openClaims: 0 }, [CH3]: { reviews: 0, covered: false, openClaims: 0 } });
    renderRoutes('/packages/dnp/prysm', routes);
    const table = await screen.findByRole('table', { name: 'Versions' });
    expect(within(table).getByRole('columnheader', { name: 'Reviews' })).toBeInTheDocument();
    expect(await within(table).findByText('2 reviews')).toBeInTheDocument();
    expect(within(table).getByText('No reviews')).toBeInTheDocument();
    expect(fetchReviewsBatch).toHaveBeenCalledTimes(1);
    expect(fetchReviewsBatch).toHaveBeenCalledWith([CH2, CH3], expect.any(AbortSignal));
  });

  it('shows the first 20 versions, then all on request', async () => {
    const versionsList = Array.from({ length: 25 }, (_, i) => ({ version: `1.0.${i}`, contenthash: CH as `0x${string}`, index: i }));
    fetchPackage.mockResolvedValue(detail({ versionsList, versions: 25, latest: '1.0.24', quickbeam: undefined }));
    renderRoutes('/packages/dnp/prysm', routes);
    await screen.findByRole('link', { name: '1.0.24' });
    expect(screen.queryByRole('link', { name: '1.0.4' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 25' }));
    expect(screen.getByRole('link', { name: '1.0.0' })).toBeInTheDocument();
  });

  it('links a non-plain indexed version with ?kind=version, plain ones as-is', async () => {
    fetchPackage.mockResolvedValue(
      detail({ versionsList: [...detail().versionsList, { version: '3.2.0-rc.1', contenthash: CH as `0x${string}`, index: 3 }] }),
    );
    renderRoutes('/packages/dnp/prysm', routes);
    expect(await screen.findByRole('link', { name: '3.2.0-rc.1' })).toHaveAttribute('href', '/packages/dnp/prysm/3.2.0-rc.1?kind=version');
    expect(screen.getByRole('link', { name: '3.0.28' })).toHaveAttribute('href', '/packages/dnp/prysm/3.0.28');
  });

  it('refuses an invalid package name without any lookup', () => {
    renderRoutes('/packages/dnp/Bad_Name', routes);
    expect(screen.getByRole('alert')).toHaveTextContent('is not a package name');
    expect(resolveRelease).not.toHaveBeenCalled();
    expect(fetchPackage).not.toHaveBeenCalled();
  });

  it('drops manifest links that are not http(s) at render time', async () => {
    releaseManifest.mockResolvedValue({ ...manifest, links: { homepage: 'https://prysm.example/', evil: 'javascript:alert(1)' } });
    renderRoutes('/packages/dnp/prysm', routes);
    expect(await screen.findByRole('link', { name: 'homepage' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'evil' })).toBeNull();
  });

  it('says when the package is not in the index', async () => {
    fetchPackage.mockRejectedValue(new IndexError('not found', 404));
    resolveRelease.mockReturnValue(new Promise(() => {}));
    renderRoutes('/packages/dnp/nope', routes);
    expect(await screen.findByText(/isn't in Entmoot's index/)).toBeInTheDocument();
  });

  it('aborts the latest-release check when it unmounts', async () => {
    const d = deferred<Release>();
    resolveRelease.mockReturnValue(d.promise);
    const { unmount } = renderRoutes('/packages/dnp/prysm', routes);
    await waitFor(() => expect(resolveRelease).toHaveBeenCalled());
    const signal = (resolveRelease.mock.calls[0][3] as { signal: AbortSignal }).signal;
    unmount();
    await waitFor(() => expect(signal.aborted).toBe(true));
  });
});

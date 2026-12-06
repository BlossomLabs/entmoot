import { screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { type Address, type Hex, keccak256 } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderRoutes } from '../../test/app/render';
import { IndexError } from '../lib/index-api';
import type { Release } from '../lib/packages';
import type { ClaimJson } from '../lib/reviews-api';

const POOL: Address = '0x1111111111111111111111111111111111111111';
const CH = `0xe30101701220${'22'.repeat(32)}` as Hex;
const CLAIMANT: Hex = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

const resolveRelease = vi.fn();
const readRootText = vi.fn();
vi.mock('../lib/packages', async (orig) => ({
  ...(await orig<typeof import('../lib/packages')>()),
  resolveRelease: (...a: unknown[]) => resolveRelease(...a),
  readRootText: (...a: unknown[]) => readRootText(...a),
}));
const fetchReviews = vi.fn();
const fetchPool = vi.fn();
const fetchClaims = vi.fn();
vi.mock('../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../lib/reviews-api')>()),
  fetchReviews: (...a: unknown[]) => fetchReviews(...a),
  fetchPool: (...a: unknown[]) => fetchPool(...a),
  fetchClaims: (...a: unknown[]) => fetchClaims(...a),
}));
vi.mock('../lib/index-api', async (orig) => ({
  ...(await orig<typeof import('../lib/index-api')>()),
  fetchPackages: async () => [],
  fetchPackage: async () => ({ ns: 'dnp', name: 'prysm', categories: [], versions: 0, versionsList: [] }),
}));
vi.mock('../lib/deployments', () => ({ deployment: () => ({ l2: { bountyPool: POOL } }) }));
vi.mock('../lib/wallet', async (orig) => ({
  ...(await orig<typeof import('../lib/wallet')>()),
  WalletProvider: ({ children }: { children: ReactNode }) => children,
  useWallet: () => ({
    status: 'disconnected',
    connectors: [],
    connect: vi.fn(),
    disconnect: vi.fn(),
    wallet: { account: () => ({}), signTypedData: vi.fn(), switchChain: vi.fn() },
    claim: { simulate: vi.fn(), send: vi.fn() },
  }),
}));

const { default: Bounty } = await import('./bounty');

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
const claims: ClaimJson[] = [
  { id: '0', releaseHash: keccak256(CH), claimant: CLAIMANT, evidenceHash: `0x${'ab'.repeat(32)}`, filedAt: 1_800_100_000, status: 'pending' },
  { id: '1', releaseHash: keccak256(CH), claimant: CLAIMANT, evidenceHash: `0x${'cd'.repeat(32)}`, filedAt: 1_800_000_000, status: 'accepted' },
];

const open = (path = '/bounty') => renderRoutes(path, [{ path: '/bounty', element: <Bounty /> }]);

beforeEach(() => {
  resolveRelease.mockReset().mockResolvedValue(release);
  readRootText.mockReset().mockResolvedValue('security@blossom.example');
  fetchReviews.mockReset().mockResolvedValue({ reviews: [], unvetted: 0, skipped: 0, indexedAt: 1, openClaims: 0 });
  fetchPool.mockReset().mockResolvedValue({ balance: '50000000', caps: { critical: '30000000', high: '10000000', medium: '3000000' }, indexedAt: 1 });
  fetchClaims.mockReset().mockResolvedValue(claims);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
});
afterEach(() => vi.unstubAllGlobals());

describe('Bounty page', () => {
  it('shows the pool balance and severity caps from the index, labelled not yet proven', async () => {
    open();
    const pool = screen.getByRole('region', { name: 'Bounty pool' });
    expect(await within(pool).findByText('50 USDC')).toBeInTheDocument();
    expect(within(pool).getByText('up to 30 USDC')).toBeInTheDocument();
    expect(within(pool).getByText('up to 10 USDC')).toBeInTheDocument();
    expect(within(pool).getByText('up to 3 USDC')).toBeInTheDocument();
    expect(within(pool).getByText("From Entmoot's index")).toBeInTheDocument();
    expect(within(pool).queryByText('Verified')).toBeNull();
  });

  it('says so while the index is still being built', async () => {
    fetchPool.mockRejectedValue(new IndexError('not ready', 503));
    open();
    expect(await screen.findByText(/still being built/)).toBeInTheDocument();
  });

  it('shows the agreed coverage scope ("what counts as a bug")', () => {
    open();
    const rules = screen.getByRole('region', { name: 'What the bounty covers' });
    for (const text of [
      /Something malicious or hidden: an image not built from the upstream version the manifest names, extra binaries, undisclosed data sent elsewhere/,
      /Packaging mistakes that put users at risk: keys or secrets shipped; admin panels or RPC ports exposed by default; privileged containers or host access the manifest doesn't disclose; setup-wizard defaults that can lose funds/,
      /Vulnerabilities already public at attestation time: an advisory \(CVE \/ GitHub advisory\) published before the attestation timestamp, with a fixed version available/,
      /The release not matching what it claims: upstream version, platforms, listed files/,
      /Vulnerabilities disclosed after the attestation, in dependencies or upstream/,
      /Bugs in the upstream software itself/,
      /Risks the release discloses itself \(manifest, warnings, disclaimer\)/,
      /Attacks that require control of the box already/,
      /critical.*funds or keys at risk, or malicious content/,
      /high.*users exposed by default/,
      /medium.*a mismatch with no direct harm/,
      /low.*info.*never claimable/i,
      /90 days/,
      /private key inside a program or library.*remains in scope for the bounty/,
    ])
      expect(within(rules).getAllByText(text).length).toBeGreaterThan(0);
  });

  it('lists the claims of the verified release from the index', async () => {
    open('/bounty?ns=dnp&name=prysm&version=3.0.29');
    const list = screen.getByRole('region', { name: 'Claims' });
    expect(await within(list).findByText('Pending')).toBeInTheDocument();
    expect(within(list).getByText('Accepted')).toBeInTheDocument();
    expect(within(list).getByText("From Entmoot's index")).toBeInTheDocument();
    expect(fetchClaims).toHaveBeenCalledWith(CH, expect.anything());
  });

  it('asks for a release before listing claims', () => {
    open();
    expect(within(screen.getByRole('region', { name: 'Claims' })).getByText(/Pick a release/)).toBeInTheDocument();
    expect(fetchClaims).not.toHaveBeenCalled();
  });
});

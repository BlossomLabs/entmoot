import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderRoutes } from '../../../test/app/render';
import { IndexError } from '../../lib/index-api';
import type { ClaimJson, PoolJson, ReviewJson, ReviewListJson, ReviewerJson } from '../../lib/reviews-api';
import { reviewLine } from '../../lib/reviews-api';

const fetchReviews = vi.fn();
const fetchClaims = vi.fn();
const fetchPool = vi.fn();
const fetchReviewers = vi.fn();
vi.mock('../../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../../lib/reviews-api')>()),
  fetchReviews: (...a: unknown[]) => fetchReviews(...a),
  fetchClaims: (...a: unknown[]) => fetchClaims(...a),
  fetchPool: (...a: unknown[]) => fetchPool(...a),
  fetchReviewers: (...a: unknown[]) => fetchReviewers(...a),
}));
const { ReviewList, ReleaseReviews, VersionReviewStatus } = await import('./ReviewList');

const CH = `0xe30101701220${'22'.repeat(32)}` as const;
const T = 1_796_000_000; // 2026-11-30
const review = (o: Partial<ReviewJson> = {}): ReviewJson => ({
  agentId: '1',
  verdict: 'pass',
  timestamp: T,
  reportURI: 'ipfs://bafyreport',
  approvedAtAttestation: true,
  covered: true,
  coveredUntil: T + 90 * 86_400,
  missed: false,
  closed: false,
  ...o,
});
const list = (reviews: ReviewJson[], o: Partial<ReviewListJson> = {}): ReviewListJson => ({ reviews, unvetted: 0, skipped: 0, indexedAt: 1, ...o });
const pool: PoolJson = { balance: '50000000', caps: { critical: '30000000', high: '10000000', medium: '3000000' } };
const claim = (status: ClaimJson['status'], id = '0'): ClaimJson => ({
  id,
  releaseHash: `0x${'33'.repeat(32)}`,
  claimant: `0x${'44'.repeat(20)}`,
  evidenceHash: `0x${'55'.repeat(32)}`,
  filedAt: T,
  status,
});
const reviewer: ReviewerJson = {
  agentId: '1',
  owner: `0x${'66'.repeat(20)}`,
  agentURI: 'ipfs://bafyreg',
  approved: true,
  reputation: { count: 2, value: 100 },
  pool: { missed: 0, feedbackFailed: 0 },
  registration: { name: 'Blossom Labs DAppNode reviewer', endpoints: [] },
  recent: [],
};

describe('reviewLine', () => {
  it('reads "Reviewed by N agents · X USDC at stake · no open claims"', () => {
    expect(reviewLine(list([review(), review({ agentId: '2' })]), pool, [])).toBe('Reviewed by 2 agents · 30 USDC at stake · no open claims');
  });
  it('counts only reviewers approved when they attested, and open claims only', () => {
    const l = list([review(), review({ agentId: '9', approvedAtAttestation: false })]);
    expect(reviewLine(l, { ...pool, balance: '20000000' }, [claim('pending'), claim('rejected', '1')])).toBe(
      'Reviewed by 1 agent · 20 USDC at stake · 1 open claim',
    );
  });
  it('says when nothing is covered, and leaves out what is unknown', () => {
    expect(reviewLine(list([review({ covered: false })]), pool, [])).toBe('Reviewed by 1 agent · not covered by the bounty · no open claims');
    expect(reviewLine(list([]), pool, [])).toBe('No reviews yet · not covered by the bounty · no open claims');
    expect(reviewLine(list([review()]))).toBe('Reviewed by 1 agent');
  });
});

describe('ReviewList', () => {
  it('shows each review with verdict, dates and report link, labelled not yet proven', () => {
    renderRoutes('/', [
      {
        path: '/',
        element: (
          <ReviewList
            list={list([review(), review({ agentId: '2', verdict: 'problems', covered: false, coveredUntil: null, reportURI: 'javascript:alert(1)' })], { unvetted: 3 })}
            reviewers={[reviewer]}
          />
        ),
      },
    ]);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const a = within(items[0]);
    expect(a.getByText('Blossom Labs DAppNode reviewer')).toBeInTheDocument();
    expect(a.getByText(/ERC-8004 agent #1/)).toBeInTheDocument();
    expect(a.getByText('Good to go')).toBeInTheDocument();
    expect(a.getByText(/Covered until 2027-02-28/)).toBeInTheDocument();
    expect(a.getByRole('link', { name: /Read report/ })).toHaveAttribute('href', 'https://gateway.ipfs.dappnode.io/ipfs/bafyreport');
    const b = within(items[1]);
    expect(b.getByText('Agent #2')).toBeInTheDocument();
    expect(b.getByText('Problems found')).toBeInTheDocument();
    expect(b.queryByRole('link', { name: /Read report/ })).toBeNull();
    expect(screen.getByText(/3 more agents attested.*not approved by the bounty pool/)).toBeInTheDocument();
    expect(screen.getByText("From Entmoot's index")).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('empty state', () => {
    renderRoutes('/', [{ path: '/', element: <ReviewList list={list([])} /> }]);
    expect(screen.getByText(/No reviews from approved reviewers yet/)).toBeInTheDocument();
  });
});

describe('ReleaseReviews', () => {
  beforeEach(() => {
    for (const f of [fetchReviews, fetchClaims, fetchPool, fetchReviewers]) f.mockReset();
    fetchReviews.mockResolvedValue(list([review()]));
    fetchClaims.mockResolvedValue([]);
    fetchPool.mockResolvedValue(pool);
    fetchReviewers.mockResolvedValue([reviewer]);
  });

  it('loads the index for the given contenthash and shows the line', async () => {
    renderRoutes('/', [{ path: '/', element: <ReleaseReviews contenthash={CH} requestReviewPath="/review/dnp/prysm/3.0.29" /> }]);
    expect(screen.getByRole('status')).toHaveTextContent(/Loading reviews/);
    expect(await screen.findByText('Reviewed by 1 agent · 30 USDC at stake · no open claims')).toBeInTheDocument();
    expect(fetchReviews).toHaveBeenCalledWith(CH, expect.any(AbortSignal));
    expect(fetchClaims).toHaveBeenCalledWith(CH, expect.any(AbortSignal));
    expect(screen.getByRole('link', { name: 'Request a review' })).toHaveAttribute('href', '/review/dnp/prysm/3.0.29');
  });

  it('shows an error with a retry, and says when the index is still being built', async () => {
    fetchReviews.mockRejectedValue(new IndexError('boom', 500));
    renderRoutes('/', [{ path: '/', element: <ReleaseReviews contenthash={CH} requestReviewPath="/r" /> }]);
    expect(await screen.findByText(/Couldn't load reviews/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a 503 means the index is not built yet', async () => {
    fetchReviews.mockRejectedValue(new IndexError('the review index has not been built yet', 503));
    renderRoutes('/', [{ path: '/', element: <ReleaseReviews contenthash={CH} requestReviewPath="/r" /> }]);
    expect(await screen.findByText(/still being built/)).toBeInTheDocument();
  });
});

describe('VersionReviewStatus', () => {
  beforeEach(() => {
    fetchReviews.mockReset();
  });
  it('shows a short count per version', async () => {
    fetchReviews.mockResolvedValue(list([review(), review({ agentId: '2' })]));
    renderRoutes('/', [{ path: '/', element: <VersionReviewStatus contenthash={CH} /> }]);
    expect(await screen.findByText('2 reviews')).toBeInTheDocument();
  });
  it('none', async () => {
    fetchReviews.mockResolvedValue(list([]));
    renderRoutes('/', [{ path: '/', element: <VersionReviewStatus contenthash={CH} /> }]);
    expect(await screen.findByText('No reviews')).toBeInTheDocument();
  });
});

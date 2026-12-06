import { fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, renderRoutes } from '../../test/app/render';
import { IndexError } from '../lib/index-api';
import type { RecentReview, ReviewerJson } from '../lib/reviews-api';

const fetchReviewers = vi.fn();
vi.mock('../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../lib/reviews-api')>()),
  fetchReviewers: (...a: unknown[]) => fetchReviewers(...a),
}));
const { default: Home } = await import('./home');

// CIDv1 dag-pb directory contenthashes
const CH = (n: number) => `0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f${n.toString(16).padStart(2, '0')}` as const;
const reviewer = (id: string, name: string | undefined, recent: RecentReview[]): ReviewerJson => ({
  agentId: id,
  owner: '0x1111111111111111111111111111111111111111',
  agentURI: `ipfs://bafy${id}`,
  approved: true,
  reputation: { count: 0, value: 0 },
  pool: { missed: 0, feedbackFailed: 0 },
  ...(name ? { registration: { name, endpoints: [] } } : {}),
  recent,
});
const routes = [{ path: '/', element: <Home /> }];
const latest = () => screen.getByRole('region', { name: 'Latest reviews' });

beforeEach(() => fetchReviewers.mockReset().mockResolvedValue([]));

describe('Home', () => {
  it('search box navigates to /packages?q=', () => {
    renderRoutes('/', routes);
    fireEvent.change(screen.getByLabelText('Package name'), { target: { value: 'prysm beacon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/packages?q=prysm+beacon');
  });

  it('an empty search goes to the package list', () => {
    renderRoutes('/', routes);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/packages$/);
  });

  it('links the dnp and public namespaces', () => {
    renderRoutes('/', routes);
    expect(screen.getByRole('link', { name: 'dnp.dappnode.blossomlabs.eth' })).toHaveAttribute('href', '/packages/dnp');
    expect(screen.getByRole('link', { name: 'public.dappnode.blossomlabs.eth' })).toHaveAttribute('href', '/packages/public');
  });

  it('says what Entmoot is', () => {
    renderRoutes('/', routes);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('check for yourself');
  });
});

describe('Home: latest reviews (spec §6)', () => {
  it('lists the newest reviews across reviewers, newest first, capped, labelled From Entmoot\'s index', async () => {
    fetchReviewers.mockResolvedValue([
      reviewer('1', 'Blossom reviewer', [
        { contenthash: CH(1), verdict: 'pass', timestamp: 1_765_000_000 },
        { contenthash: CH(2), verdict: 'problems', timestamp: 1_765_300_000 },
        { contenthash: CH(3), verdict: 'pass', timestamp: 1_764_000_000 },
      ]),
      reviewer('7', undefined, [
        { contenthash: CH(4), verdict: 'pass', timestamp: 1_765_200_000 },
        { contenthash: CH(5), verdict: 'pass', timestamp: 1_763_000_000 },
        { contenthash: CH(6), verdict: 'pass', timestamp: 1_762_000_000 },
      ]),
    ]);
    renderRoutes('/', routes);
    const items = await within(latest()).findAllByRole('listitem');
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveTextContent('Blossom reviewer');
    expect(items[0]).toHaveTextContent('Problems found');
    expect(items[1]).toHaveTextContent('Agent #7');
    expect(items[1]).toHaveTextContent('Good to go');
    expect(items[2]).toHaveTextContent('Blossom reviewer');
    expect(within(latest()).getByText("From Entmoot's index").closest('[data-trust]')).toHaveAttribute('data-trust', 'not-yet-proven');
    expect(within(latest()).queryByText('Verified')).toBeNull();
    expect(within(latest()).getByRole('link', { name: /All reviewers/ })).toHaveAttribute('href', '/reviewers');
  });

  it('loading, then empty', async () => {
    const d = deferred<ReviewerJson[]>();
    fetchReviewers.mockReturnValue(d.promise);
    renderRoutes('/', routes);
    expect(within(latest()).getByRole('status')).toHaveTextContent(/Loading reviews/);
    d.resolve([reviewer('1', 'A', [])]);
    expect(await within(latest()).findByText(/No reviews yet/)).toBeInTheDocument();
  });

  it('error with retry', async () => {
    fetchReviewers.mockRejectedValueOnce(new IndexError('HTTP 500', 500)).mockResolvedValueOnce([
      reviewer('1', 'A', [{ contenthash: CH(1), verdict: 'pass', timestamp: 1_765_000_000 }]),
    ]);
    renderRoutes('/', routes);
    const alert = await within(latest()).findByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't load the latest reviews/);
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await within(latest()).findAllByRole('listitem')).toHaveLength(1);
  });

  it('says the index is still being built on 503', async () => {
    fetchReviewers.mockRejectedValueOnce(new IndexError('catching up', 503));
    renderRoutes('/', routes);
    expect(await within(latest()).findByText(/still being built/)).toBeInTheDocument();
  });
});

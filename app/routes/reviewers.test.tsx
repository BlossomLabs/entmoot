import { fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, renderRoutes } from '../../test/app/render';
import { IndexError } from '../lib/index-api';
import type { ReviewerJson } from '../lib/reviews-api';

const fetchReviewers = vi.fn();
vi.mock('../lib/reviews-api', async (orig) => ({
  ...(await orig<typeof import('../lib/reviews-api')>()),
  fetchReviewers: (...a: unknown[]) => fetchReviewers(...a),
}));
const { default: Reviewers } = await import('./reviewers');

const reviewer = (id: string, name?: string): ReviewerJson => ({
  agentId: id,
  owner: '0x1111111111111111111111111111111111111111',
  agentURI: `ipfs://bafy${id}`,
  approved: true,
  reputation: { count: 1, value: 100 },
  pool: { missed: 0, feedbackFailed: 0 },
  ...(name ? { registration: { name, endpoints: [] } } : {}),
  recent: [],
});
const routes = [{ path: '/reviewers', element: <Reviewers /> }];

beforeEach(() => fetchReviewers.mockReset());

describe('Reviewers page', () => {
  it('lists approved reviewers with name, ERC-8004 id, reputation and a Not yet proven label', async () => {
    fetchReviewers.mockResolvedValue([reviewer('1', 'Blossom Labs DAppNode reviewer'), reviewer('12')]);
    renderRoutes('/reviewers', routes);
    expect(screen.getByRole('heading', { level: 1, name: 'Reviewer agents' })).toBeInTheDocument();
    const cards = await screen.findAllByRole('article');
    expect(cards).toHaveLength(2);
    expect(within(cards[0]).getByRole('heading', { name: 'Blossom Labs DAppNode reviewer' })).toBeInTheDocument();
    expect(within(cards[0]).getByText(/ERC-8004 agent #1/)).toBeInTheDocument();
    expect(within(cards[0]).getByText(/1 feedback from the bounty pool · average 100/)).toBeInTheDocument();
    expect(within(cards[1]).getByRole('heading', { name: 'Agent #12' })).toBeInTheDocument();
    expect(screen.getAllByText("From Entmoot's index").length).toBeGreaterThan(0);
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('loading, then empty', async () => {
    const d = deferred<ReviewerJson[]>();
    fetchReviewers.mockReturnValue(d.promise);
    renderRoutes('/reviewers', routes);
    expect(screen.getByRole('status')).toHaveTextContent(/Loading reviewers/);
    d.resolve([]);
    expect(await screen.findByText(/No approved reviewers yet/)).toBeInTheDocument();
  });

  it('error with retry', async () => {
    fetchReviewers.mockRejectedValueOnce(new IndexError('HTTP 500', 500)).mockResolvedValueOnce([reviewer('1')]);
    renderRoutes('/reviewers', routes);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't load reviewers/);
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Agent #1' })).toBeInTheDocument();
  });

  it('503: the index is still being built', async () => {
    fetchReviewers.mockRejectedValueOnce(new IndexError('the review index has not been built yet', 503));
    renderRoutes('/reviewers', routes);
    expect(await screen.findByText(/still being built/)).toBeInTheDocument();
    expect(fetchReviewers).toHaveBeenCalledTimes(1);
  });
});

import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderRoutes } from '../../../test/app/render';
import type { ReviewerJson } from '../../lib/reviews-api';
import ReviewerCard from './ReviewerCard';

const base: ReviewerJson = {
  agentId: '7',
  owner: '0x1111111111111111111111111111111111111111',
  agentURI: 'ipfs://bafyreg',
  approved: true,
  reputation: { count: 3, value: 33.5 },
  pool: { missed: 1, feedbackFailed: 1 },
  registration: {
    name: 'Blossom Labs DAppNode reviewer',
    description: 'Reviews DAppNode releases.',
    endpoints: [
      { name: 'x402', url: 'https://reviewer.example/review', version: '2' },
      { name: 'bad', url: 'javascript:alert(1)' },
    ],
  },
  recent: [{ contenthash: `0xe30101701220${'22'.repeat(32)}`, verdict: 'pass', timestamp: 1_796_000_000 }],
};
const render = (r: ReviewerJson) => renderRoutes('/', [{ path: '/', element: <ReviewerCard reviewer={r} /> }]);

describe('ReviewerCard', () => {
  it('shows name, ERC-8004 id, reputation and the pool record, labelled not yet proven', () => {
    render(base);
    expect(screen.getByRole('heading', { name: 'Blossom Labs DAppNode reviewer' })).toBeInTheDocument();
    expect(screen.getByText(/ERC-8004 agent #7/)).toBeInTheDocument();
    expect(screen.getByText(/3 feedback from the bounty pool · average 33.5/)).toBeInTheDocument();
    expect(screen.getByText(/Missed 1 accepted bug/)).toBeInTheDocument();
    expect(screen.getByText(/1 negative feedback rejected by ERC-8004/)).toBeInTheDocument();
    expect(screen.getByText("From Entmoot's index")).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.getByText('Good to go')).toBeInTheDocument();
    expect(screen.getByText('2026-11-30')).toBeInTheDocument();
  });

  it('links only http(s) endpoints', () => {
    render(base);
    expect(screen.getByRole('link', { name: /x402/ })).toHaveAttribute('href', 'https://reviewer.example/review');
    expect(screen.queryByRole('link', { name: /bad/ })).toBeNull();
    expect(screen.queryByText(/javascript:/)).toBeNull();
  });

  it('a non-IPFS or unread registration shows the agentURI only, as text', () => {
    render({ ...base, agentURI: 'https://agent.example/reg.json', registration: undefined });
    expect(screen.getByRole('heading', { name: 'Agent #7' })).toBeInTheDocument();
    expect(screen.getByText('https://agent.example/reg.json')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /agent\.example/ })).toBeNull();
  });

  it('no feedback yet', () => {
    render({ ...base, reputation: { count: 0, value: 0 }, pool: { missed: 0, feedbackFailed: 0 }, recent: [] });
    expect(screen.getByText(/No feedback from the bounty pool yet/)).toBeInTheDocument();
    expect(screen.getByText(/No reviews yet/)).toBeInTheDocument();
  });
});

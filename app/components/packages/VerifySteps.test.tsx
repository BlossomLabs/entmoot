import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { VerifyStep } from '../../lib/packages';
import VerifySteps from './VerifySteps';

const steps = (c: VerifyStep['status'], p: VerifyStep['status'], i: VerifyStep['status'], detail?: string): VerifyStep[] => [
  { id: 'colibri', status: c, ...(c === 'failed' && detail ? { detail } : {}) },
  { id: 'proof', status: p, ...(p === 'failed' && detail ? { detail } : {}) },
  { id: 'ipfs', status: i, ...(i === 'failed' && detail ? { detail } : {}) },
];

describe('VerifySteps', () => {
  it('does not claim the resolver accepted a proof when the gateway request failed', () => {
    render(<VerifySteps steps={steps('ok', 'failed', 'pending', 'The proof gateway request failed (HTTP 503).')} />);
    const proof = screen.getByTestId('step-proof');
    expect(proof).toHaveTextContent('Storage proof verification');
    expect(proof).toHaveTextContent('must verify');
    expect(proof).not.toHaveTextContent('Storage proof accepted');
    expect(proof).not.toHaveTextContent('Ethereum checked');
    expect(screen.getByTestId('step-ipfs')).toHaveTextContent('Not checked');
  });

  it('lists the three checks in order, with their status as text', () => {
    render(<VerifySteps steps={steps('ok', 'pending', 'pending')} />);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(within(screen.getByTestId('step-colibri')).getByText('Passed')).toBeInTheDocument();
    expect(within(screen.getByTestId('step-proof')).getByText('Checking…')).toBeInTheDocument();
    expect(within(screen.getByTestId('step-ipfs')).getByText('Checking…')).toBeInTheDocument();
  });

  it('shows Couldn\'t verify with the failed step\'s detail', () => {
    render(<VerifySteps steps={steps('failed', 'pending', 'pending', 'Colibri could not verify eth_call')} />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't verify");
    expect(screen.getByRole('alert')).toHaveTextContent('Colibri could not verify eth_call');
    expect(within(screen.getByTestId('step-colibri')).getByText('Failed')).toBeInTheDocument();
    // later steps did not run
    expect(within(screen.getByTestId('step-proof')).getByText('Not checked')).toBeInTheDocument();
  });

  it('shows an error that is not a step failure as Couldn\'t verify too', () => {
    render(<VerifySteps steps={steps('pending', 'pending', 'pending')} error="invalid version" />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't verify");
    expect(screen.getByRole('alert')).toHaveTextContent('invalid version');
  });
});

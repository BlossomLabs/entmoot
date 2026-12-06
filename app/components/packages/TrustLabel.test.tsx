import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import TrustLabel from './TrustLabel';

describe('TrustLabel', () => {
  it('says Verified for Colibri + resolver proof', () => {
    render(<TrustLabel kind="verified" />);
    expect(screen.getByText('Verified')).toBeInTheDocument();
  });

  it('says Content-checked for IPFS-checked content, never Verified', () => {
    render(<TrustLabel kind="content-checked" />);
    expect(screen.getByText('Content-checked')).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('says Not yet proven by default, or names the source', () => {
    const { rerender } = render(<TrustLabel kind="not-yet-proven" />);
    expect(screen.getByText('Not yet proven')).toBeInTheDocument();
    rerender(<TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>);
    expect(screen.getByText("From Entmoot's index")).toBeInTheDocument();
    expect(screen.getByText("From Entmoot's index").closest('[data-trust]')).toHaveAttribute('data-trust', 'not-yet-proven');
  });

  it('explains itself in a tooltip', () => {
    render(<TrustLabel kind="verified" />);
    expect(screen.getByText('Verified').closest('[title]')?.getAttribute('title')).toMatch(/Colibri/);
  });
});

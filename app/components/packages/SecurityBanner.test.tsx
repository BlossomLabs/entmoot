import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import SecurityBanner from './SecurityBanner';

describe('SecurityBanner', () => {
  it('shows the security text record', () => {
    render(<SecurityBanner text="CVE-2026-1 in a dependency. Update to 3.0.30." />);
    expect(screen.getByRole('note')).toHaveTextContent('Security notice');
    expect(screen.getByRole('note')).toHaveTextContent('CVE-2026-1 in a dependency. Update to 3.0.30.');
    expect(screen.getByRole('note')).toHaveTextContent('security');
  });

  it('renders nothing without text', () => {
    const { container } = render(<SecurityBanner text={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});

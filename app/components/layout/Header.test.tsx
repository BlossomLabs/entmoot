import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import Header from './Header';

function renderHeader() {
  return render(
    <MemoryRouter>
      <Header />
    </MemoryRouter>,
  );
}

describe('Header', () => {
  it('shows the logo and brand name', () => {
    const { container } = renderHeader();
    expect(container.querySelector('img[src="/entmoot-logo.svg"]')).not.toBeNull();
    expect(screen.getByText('entmoot')).toBeInTheDocument();
  });

  it('links Packages, Reviews and Bounty', () => {
    renderHeader();
    expect(screen.getByRole('link', { name: 'Packages' })).toHaveAttribute('href', '/packages');
    expect(screen.getByRole('link', { name: 'Reviews' })).toHaveAttribute('href', '/reviewers');
    expect(screen.getByRole('link', { name: 'Bounty' })).toHaveAttribute('href', '/bounty');
  });

  it('shows Names as disabled, coming soon', () => {
    renderHeader();
    const names = screen.getByText('Names — coming soon');
    expect(names).toHaveAttribute('aria-disabled', 'true');
    expect(names.closest('a')).toBeNull();
  });
});

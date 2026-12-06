import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { PackageCard as Card } from '../../lib/index-api';
import PackageCard, { PackageAvatar, initials } from './PackageCard';

const card = (o: Partial<Card> = {}): Card => ({ ns: 'dnp', name: 'mev-boost', categories: ['Economic incentive'], versions: 11, ...o });

function renderRow(c: Card) {
  return render(
    <MemoryRouter>
      <table>
        <tbody>
          <PackageCard card={c} />
        </tbody>
      </table>
    </MemoryRouter>,
  );
}

describe('PackageCard', () => {
  it('shows initials when there is no avatar', () => {
    const { container } = renderRow(card());
    expect(screen.getByText('MB')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('uses the indexed avatar when there is one', () => {
    const { container } = renderRow(card({ avatarCid: 'bafkreiavatar' }));
    expect(container.querySelector('img')).toHaveAttribute('src', '/api/avatar/bafkreiavatar');
  });

  it('links to the package and shows latest, versions and categories', () => {
    renderRow(card({ latest: '0.3.2', shortDescription: 'Outsource block construction' }));
    expect(screen.getByRole('link', { name: /mev-boost/ })).toHaveAttribute('href', '/packages/dnp/mev-boost');
    expect(screen.getByText('0.3.2')).toBeInTheDocument();
    expect(screen.getByText('11')).toBeInTheDocument();
    expect(screen.getByText('Economic incentive')).toBeInTheDocument();
    expect(screen.getByText('Outsource block construction')).toBeInTheDocument();
  });

  it('makes initials from the name', () => {
    expect(initials('prysm')).toBe('PR');
    expect(initials('mev-boost')).toBe('MB');
    expect(initials('nethermind-xdai-node')).toBe('NX');
  });

  it('falls back to initials when the image fails', () => {
    render(<PackageAvatar name="geth" src={undefined} size={44} />);
    expect(screen.getByText('GE')).toBeInTheDocument();
  });
});

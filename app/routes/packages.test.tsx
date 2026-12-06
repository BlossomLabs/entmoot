import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderRoutes } from '../../test/app/render';
import type { PackageCard } from '../lib/index-api';

const fetchPackages = vi.fn();
vi.mock('../lib/index-api', async (orig) => ({
  ...(await orig<typeof import('../lib/index-api')>()),
  fetchPackages: (...a: unknown[]) => fetchPackages(...a),
}));
const { default: Packages } = await import('./packages');

const card = (ns: 'dnp' | 'public', name: string, o: Partial<PackageCard> = {}): PackageCard => ({ ns, name, categories: [], versions: 1, ...o });
const DNP = [
  card('dnp', 'prysm', { shortDescription: 'Prysm Consensus Client + Validator Client', latest: '3.0.29', versions: 58, avatarCid: 'bafkprysm' }),
  card('dnp', 'geth', { shortDescription: 'Official Go implementation of the Ethereum protocol', latest: '0.1.51' }),
  card('dnp', 'mev-boost', { shortDescription: 'Lets consensus clients outsource block construction' }),
];
const PUBLIC = [card('public', 'grafana', { shortDescription: 'Dashboards' })];

const routes = [{ path: '/packages/:ns?', element: <Packages /> }];

beforeEach(() => {
  fetchPackages.mockReset();
  fetchPackages.mockImplementation(async (ns: string) => (ns === 'dnp' ? DNP : PUBLIC));
});

describe('Packages', () => {
  it('has a namespace tablist with dnp selected by default', async () => {
    renderRoutes('/packages', routes);
    const tabs = within(screen.getByRole('tablist', { name: 'Namespace' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual([expect.stringMatching(/^dnp/), expect.stringMatching(/^public/)]);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveAttribute('aria-selected', 'false');
    expect(await screen.findByRole('link', { name: /prysm/ })).toHaveAttribute('href', '/packages/dnp/prysm');
    expect(screen.getByRole('tabpanel')).toBeInTheDocument();
    await waitFor(() => expect(tabs[0]).toHaveTextContent('dnp · 3'));
  });

  it('switches to public', async () => {
    renderRoutes('/packages', routes);
    fireEvent.click(screen.getByRole('tab', { name: /public/ }));
    expect(await screen.findByRole('link', { name: /grafana/ })).toHaveAttribute('href', '/packages/public/grafana');
    expect(screen.getByRole('tab', { name: /public/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('link', { name: /prysm/ })).toBeNull();
  });

  it('opens the namespace in the URL', async () => {
    renderRoutes('/packages/public', routes);
    expect(await screen.findByRole('link', { name: /grafana/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /public/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('moves between tabs with the arrow keys', async () => {
    renderRoutes('/packages', routes);
    fireEvent.keyDown(screen.getByRole('tab', { name: /dnp/ }), { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: /public/ })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('tab', { name: /public/ })).toHaveFocus();
  });

  it('search filters by name and description', async () => {
    renderRoutes('/packages', routes);
    await screen.findByRole('link', { name: /prysm/ });
    const search = screen.getByLabelText('Search packages');
    fireEvent.change(search, { target: { value: 'GETH' } });
    expect(screen.getByRole('link', { name: /geth/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /prysm/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'block construction' } });
    expect(screen.getByRole('link', { name: /mev-boost/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /geth/ })).toBeNull();
  });

  it('takes the search from ?q=', async () => {
    renderRoutes('/packages?q=validator', routes);
    expect(await screen.findByRole('link', { name: /prysm/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /geth/ })).toBeNull();
    expect(screen.getByLabelText('Search packages')).toHaveValue('validator');
  });

  it('says when nothing matches', async () => {
    renderRoutes('/packages?q=zzz', routes);
    expect(await screen.findByText(/No packages match/)).toBeInTheDocument();
  });

  it('shows initials for a package without an avatar', async () => {
    renderRoutes('/packages', routes);
    const row = (await screen.findByRole('link', { name: /mev-boost/ })).closest('tr')!;
    expect(within(row).getByText('MB')).toBeInTheDocument();
    expect(row.querySelector('img')).toBeNull();
  });

  it("labels the list as Entmoot's index, not verified", async () => {
    renderRoutes('/packages', routes);
    await screen.findByRole('link', { name: /prysm/ });
    expect(screen.getByText("From Entmoot's index")).toBeInTheDocument();
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('shows loading, empty and error states', async () => {
    fetchPackages.mockImplementation(() => new Promise(() => {}));
    const a = renderRoutes('/packages', routes);
    expect(screen.getByText('Loading packages…')).toBeInTheDocument();
    a.unmount();

    fetchPackages.mockImplementation(async () => []);
    const b = renderRoutes('/packages', routes);
    expect(await screen.findByText(/No packages indexed yet/)).toBeInTheDocument();
    b.unmount();

    fetchPackages.mockImplementation(async () => {
      throw new Error('index unavailable');
    });
    renderRoutes('/packages', routes);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the package index");
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows not found for an unknown namespace', () => {
    renderRoutes('/packages/nope', routes);
    expect(screen.getByText(/Unknown namespace/)).toBeInTheDocument();
    expect(fetchPackages).not.toHaveBeenCalledWith('nope', expect.anything());
  });
});

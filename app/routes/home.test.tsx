import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderRoutes } from '../../test/app/render';
import Home from './home';

describe('Home', () => {
  it('search box navigates to /packages?q=', () => {
    renderRoutes('/', [{ path: '/', element: <Home /> }]);
    fireEvent.change(screen.getByLabelText('Package name'), { target: { value: 'prysm beacon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/packages?q=prysm+beacon');
  });

  it('an empty search goes to the package list', () => {
    renderRoutes('/', [{ path: '/', element: <Home /> }]);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/packages$/);
  });

  it('links the dnp and public namespaces', () => {
    renderRoutes('/', [{ path: '/', element: <Home /> }]);
    expect(screen.getByRole('link', { name: 'dnp.dappnode.blossomlabs.eth' })).toHaveAttribute('href', '/packages/dnp');
    expect(screen.getByRole('link', { name: 'public.dappnode.blossomlabs.eth' })).toHaveAttribute('href', '/packages/public');
  });

  it('says what Entmoot is', () => {
    renderRoutes('/', [{ path: '/', element: <Home /> }]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('check for yourself');
  });
});

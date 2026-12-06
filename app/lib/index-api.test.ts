import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexError, avatarUrl, fetchPackage, fetchPackages } from './index-api';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('index-api', () => {
  it('fetches the cards of a namespace', async () => {
    const fetch = vi.fn().mockResolvedValue(json([{ ns: 'dnp', name: 'prysm', categories: [], versions: 1 }]));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    expect(await fetchPackages('dnp', signal)).toEqual([{ ns: 'dnp', name: 'prysm', categories: [], versions: 1 }]);
    expect(fetch).toHaveBeenCalledWith('/api/packages?ns=dnp', { signal });
  });

  it('fetches one package', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ ns: 'dnp', name: 'prysm', categories: [], versions: 0, versionsList: [] }));
    vi.stubGlobal('fetch', fetch);
    await fetchPackage('dnp', 'prysm');
    expect(fetch.mock.calls[0][0]).toBe('/api/packages/dnp/prysm');
  });

  it('throws IndexError with the status and the server message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ message: 'not found' }, 404)));
    const e = await fetchPackage('dnp', 'nope').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(IndexError);
    expect(e).toMatchObject({ status: 404, message: 'not found' });
  });

  it('refuses an answer that is not a list of cards', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ nope: 1 })));
    await expect(fetchPackages('dnp')).rejects.toThrow(IndexError);
  });

  it('builds avatar URLs', () => {
    expect(avatarUrl('bafk1')).toBe('/api/avatar/bafk1');
    expect(avatarUrl(undefined)).toBeUndefined();
  });
});

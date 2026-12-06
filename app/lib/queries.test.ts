// @vitest-environment node
// M5: one shared definition per query, so the Version, Review, Package pages and the claim form share the cache.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const resolveRelease = vi.fn(async () => 'release');
vi.mock('./packages', async (orig) => ({ ...(await orig<typeof import('./packages')>()), resolveRelease: (...a: unknown[]) => resolveRelease(...(a as [])) }));
const fetchPackages = vi.fn(async () => []);
const fetchPackage = vi.fn(async () => ({}));
vi.mock('./index-api', async (orig) => ({
  ...(await orig<typeof import('./index-api')>()),
  fetchPackages: (...a: unknown[]) => fetchPackages(...(a as [])),
  fetchPackage: (...a: unknown[]) => fetchPackage(...(a as [])),
}));
const { packageQuery, packagesQuery, releaseQuery } = await import('./queries');

const signal = new AbortController().signal;

describe('shared queries', () => {
  it('releaseQuery: one key per release; kind only when given', async () => {
    expect(releaseQuery('dnp', 'prysm', '3.0.29').queryKey).toEqual(releaseQuery('dnp', 'prysm', '3.0.29', undefined).queryKey);
    expect(releaseQuery('dnp', 'prysm', '2024', 'tag').queryKey).not.toEqual(releaseQuery('dnp', 'prysm', '2024').queryKey);
    expect(releaseQuery('dnp', 'prysm').queryKey).toEqual(['release', 'dnp', 'prysm', null, null]);
    const q = releaseQuery('dnp', 'prysm', '3.0.29');
    expect(q.retry).toBe(false);
    await q.queryFn({ signal });
    expect(resolveRelease).toHaveBeenLastCalledWith('dnp', 'prysm', '3.0.29', { signal });
    await releaseQuery('dnp', 'prysm', '1.0.0-rc.1', 'version').queryFn({ signal });
    expect(resolveRelease).toHaveBeenLastCalledWith('dnp', 'prysm', '1.0.0-rc.1', { kind: 'version', signal });
  });

  it('packagesQuery and packageQuery read the index', async () => {
    expect(packagesQuery('dnp').queryKey).toEqual(['index', 'packages', 'dnp']);
    expect(packageQuery('dnp', 'prysm').queryKey).toEqual(['index', 'package', 'dnp', 'prysm']);
    await packagesQuery('public').queryFn({ signal });
    expect(fetchPackages).toHaveBeenLastCalledWith('public', signal);
    await packageQuery('dnp', 'prysm').queryFn({ signal });
    expect(fetchPackage).toHaveBeenLastCalledWith('dnp', 'prysm', signal);
  });

  it.each(['routes/version.tsx', 'routes/review.tsx', 'routes/package.tsx', 'routes/packages.tsx', 'components/bounty/ClaimForm.tsx'])(
    '%s uses the shared queries, no inline release or index query keys',
    (file) => {
      const src = readFileSync(join(__dirname, '..', file), 'utf8');
      expect(src).not.toMatch(/queryKey:\s*\[\s*'(release|index)'/);
      expect(src).toMatch(/from '\.\.\/(\.\.\/)?lib\/queries'/);
    },
  );
});

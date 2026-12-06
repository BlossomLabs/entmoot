// The TanStack Query definitions shared by several screens, so a release resolved (or an index entry read) on one
// page is the same cache entry on the next: Version, Review, Package and the claim form all use these.
import { type Ns, fetchPackage, fetchPackages } from './index-api';
import { type ReleaseKind, resolveRelease } from './packages';

/** The verified resolve of a release (`versionOrTag` and `kind` as in `versionName`; neither = the bare package). */
export const releaseQuery = (ns: Ns, name: string, versionOrTag?: string, kind?: ReleaseKind) => ({
  queryKey: ['release', ns, name, versionOrTag ?? null, kind ?? null] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => resolveRelease(ns, name, versionOrTag, kind ? { kind, signal } : { signal }),
  retry: false as const,
  staleTime: 60_000,
});

/** A namespace's package cards from Entmoot's index. */
export const packagesQuery = (ns: Ns) => ({
  queryKey: ['index', 'packages', ns] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchPackages(ns, signal),
  staleTime: 60_000,
});

/** One package with its version list from Entmoot's index. */
export const packageQuery = (ns: Ns, name: string) => ({
  queryKey: ['index', 'package', ns, name] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchPackage(ns, name, signal),
  staleTime: 60_000,
});

import { useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import PackageCard from '../components/packages/PackageCard';
import TrustLabel from '../components/packages/TrustLabel';
import { NAMESPACES, type Ns, type PackageCard as Card, fetchPackages, isNs } from '../lib/index-api';

export function meta() {
  return [{ title: 'Packages · Entmoot' }];
}

export const packagesQuery = (ns: Ns) => ({
  queryKey: ['index', 'packages', ns] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchPackages(ns, signal),
  staleTime: 60_000,
});

function matches(c: Card, q: string): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return c.name.toLowerCase().includes(needle) || (c.shortDescription?.toLowerCase().includes(needle) ?? false);
}

const byPopularity = (a: Card, b: Card) => b.versions - a.versions || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const tabClass = (selected: boolean) =>
  `min-h-11 cursor-pointer rounded-lg border px-4.5 text-[15px] ${
    selected ? 'border-navy bg-navy font-semibold text-white dark:border-[#00B1F4] dark:bg-[#00B1F4] dark:text-[#002C41]' : 'border-[#C2C2C2] bg-surface text-ink'
  }`;

export default function Packages() {
  const params = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const q = searchParams.get('q') ?? '';
  const ns = params.ns ?? 'dnp';
  const tabs = useRef<Record<string, HTMLButtonElement | null>>({});

  const dnp = useQuery(packagesQuery('dnp'));
  const pub = useQuery(packagesQuery('public'));

  if (!isNs(ns))
    return (
      <div className="flex flex-col gap-3">
        <h1 className="m-0 text-4xl font-bold">DAppNode packages</h1>
        <p role="alert">Unknown namespace “{ns}”. Packages live under dnp or public.</p>
      </div>
    );

  const queries = { dnp, public: pub };
  const current = queries[ns];
  const select = (next: Ns, focus = false) => {
    const search = searchParams.toString();
    navigate(`/packages/${next}${search ? `?${search}` : ''}`);
    if (focus) tabs.current[next]?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = NAMESPACES.indexOf(ns);
    const next =
      e.key === 'ArrowRight' ? NAMESPACES[(i + 1) % NAMESPACES.length]
      : e.key === 'ArrowLeft' ? NAMESPACES[(i - 1 + NAMESPACES.length) % NAMESPACES.length]
      : e.key === 'Home' ? NAMESPACES[0]
      : e.key === 'End' ? NAMESPACES[NAMESPACES.length - 1]
      : undefined;
    if (!next) return;
    e.preventDefault();
    select(next, true);
  };
  const setQuery = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set('q', value);
    else next.delete('q');
    setSearchParams(next, { replace: true });
  };

  const all = current.data ?? [];
  const shown = all.filter((c) => matches(c, q.trim())).sort(byPopularity);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="m-0 text-4xl font-bold">DAppNode packages</h1>
        <p className="m-0 max-w-[780px] leading-relaxed text-muted">
          Every release is an ENS name whose contenthash is the IPFS release. Published versions can never change; tags like{' '}
          <code className="font-mono text-sm">latest</code> can move.
        </p>
      </div>

      <p className="m-0 rounded-xl bg-[#E6F7FD] px-4.5 py-3.5 text-sm leading-relaxed text-[#002C41]">
        <strong>Copied from Aragon APM.</strong> New APM releases are copied every 10 minutes. Blossom Labs holds the publishing rights
        until DAppNode moves over.
      </p>

      <div className="flex flex-wrap items-center gap-3">
        <div role="tablist" aria-label="Namespace" className="flex gap-2">
          {NAMESPACES.map((n) => {
            const count = queries[n].data?.length;
            return (
              <button
                key={n}
                ref={(el) => {
                  tabs.current[n] = el;
                }}
                id={`tab-${n}`}
                type="button"
                role="tab"
                aria-selected={n === ns}
                aria-controls="packages-panel"
                tabIndex={n === ns ? 0 : -1}
                onClick={() => select(n)}
                onKeyDown={onKeyDown}
                className={tabClass(n === ns)}
              >
                {count === undefined ? n : `${n} · ${count}`}
              </button>
            );
          })}
        </div>
        <label htmlFor="pq" className="sr-only">
          Search packages
        </label>
        <input
          id="pq"
          type="search"
          value={q}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search packages"
          className="min-h-11 flex-[1_1_260px] rounded-lg border border-[#C2C2C2] bg-surface px-3.5 text-[15px] text-ink placeholder:text-muted"
        />
        <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
      </div>

      <section id="packages-panel" role="tabpanel" aria-labelledby={`tab-${ns}`} className="overflow-x-auto rounded-2xl border border-border bg-surface">
        {current.isPending ? (
          <p className="m-0 p-6 text-muted">Loading packages…</p>
        ) : current.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 p-6">
            <span>
              <strong>Couldn't load the package index.</strong> <span className="text-muted">{current.error.message}</span>
            </span>
            <button
              type="button"
              onClick={() => current.refetch()}
              className="min-h-11 cursor-pointer rounded-lg border border-[#C2C2C2] bg-surface px-4 font-medium text-ink"
            >
              Try again
            </button>
          </div>
        ) : all.length === 0 ? (
          <p className="m-0 p-6 text-muted">No packages indexed yet under {ns}. The index refreshes every 10 minutes.</p>
        ) : shown.length === 0 ? (
          <p className="m-0 p-6 text-muted">No packages match “{q}” under {ns}.</p>
        ) : (
          <table className="w-full min-w-[720px] border-collapse">
            <thead>
              <tr className="border-b border-border text-left text-[13px] text-muted">
                <th scope="col" className="px-4 py-3 font-semibold">Package</th>
                <th scope="col" className="px-4 py-3 font-semibold">latest</th>
                <th scope="col" className="px-4 py-3 font-semibold">Versions</th>
                <th scope="col" className="px-4 py-3 font-semibold">Categories</th>
                {/* Task 7: review badge column goes here. */}
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => (
                <PackageCard key={c.name} card={c} />
              ))}
            </tbody>
          </table>
        )}
      </section>
      {current.isSuccess && all.length > 0 && (
        <p className="m-0 text-[13px] text-muted">
          Showing {shown.length} of {all.length}. Names, descriptions and logos here come from Entmoot's index; open a package to check
          its latest release on Ethereum.
        </p>
      )}
    </div>
  );
}

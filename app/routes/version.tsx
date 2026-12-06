// One release (spec §6.4), checked live in the browser:
//   colibri + proof — resolveRelease through Colibri and the resolver (label "Verified");
//   ipfs            — the release's file list and manifest fetched and CID-checked against the verified
//                     contenthash (label "Content-checked").
// Any failure shows "Couldn't verify" with the failed step's detail, drops every positive label and offers no
// download. Facts from Entmoot's index (which tag points here) are labelled as such.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import GetRelease from '../components/packages/GetRelease';
import SecurityBanner from '../components/packages/SecurityBanner';
import TagBadge from '../components/packages/TagBadge';
import TrustLabel from '../components/packages/TrustLabel';
import VerifySteps, { failureOf } from '../components/packages/VerifySteps';
import { ReleaseReviews } from '../components/reviews/ReviewList';
import { type Ns, isNs } from '../lib/index-api';
import { type ReleaseKind, type VerifyStep, ReleaseError, resolveRelease, versionName } from '../lib/packages';
import { releaseFiles, releaseManifest } from '../lib/release';
import { packageQuery } from './package';

export function meta({ params }: { params: { name?: string; version?: string } }) {
  return [{ title: `${params.name ?? 'Package'} ${params.version ?? ''} · Entmoot` }];
}

const PENDING: VerifyStep[] = [
  { id: 'colibri', status: 'pending' },
  { id: 'proof', status: 'pending' },
  { id: 'ipfs', status: 'pending' },
];

const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function Version() {
  const params = useParams();
  const ns = params.ns;
  const name = params.name ?? '';
  const version = params.version ?? '';
  // versionName's own inference (only x.y.z is a version, so a tag like `2024` stays a tag); links to
  // indexed versions that are not plain x.y.z carry ?kind=version (see versionPath).
  const [search] = useSearchParams();
  const kind: ReleaseKind | undefined = search.get('kind') === 'version' ? 'version' : undefined;

  let ensName: string | undefined;
  let nameError: string | undefined;
  try {
    if (!isNs(ns)) throw new Error(`unknown namespace "${ns}"`);
    ensName = versionName(ns, name, version, kind);
  } catch (e) {
    nameError = message(e);
  }
  const valid = ensName !== undefined;
  const isTag = kind !== 'version' && !PLAIN_VERSION.test(version);

  const release = useQuery({
    queryKey: ['release', ns, name, version, kind] as const,
    queryFn: ({ signal }) => resolveRelease(ns as Ns, name, version, kind ? { kind, signal } : { signal }),
    enabled: valid,
    retry: false,
    staleTime: 60_000,
  });
  const cid = release.data?.cid;
  const files = useQuery({
    queryKey: ['files', cid] as const,
    queryFn: ({ signal }) => releaseFiles(cid!, { signal }),
    enabled: !!cid,
    retry: false,
    staleTime: Infinity,
  });
  const manifest = useQuery({
    queryKey: ['manifest', cid] as const,
    queryFn: ({ signal }) => releaseManifest(cid!, { signal }),
    enabled: !!cid,
    retry: false,
    staleTime: Infinity,
  });
  const index = useQuery({ ...packageQuery(ns as Ns, name), enabled: valid });

  // Steps: from the resolution, then the ipfs step from this page's own content checks of that CID.
  let steps: VerifyStep[] = PENDING;
  let error: string | undefined = nameError;
  if (release.isSuccess) {
    const ipfsError = files.error ?? manifest.error;
    const ipfs: VerifyStep = ipfsError
      ? { id: 'ipfs', status: 'failed', detail: message(ipfsError) }
      : { id: 'ipfs', status: files.isSuccess && manifest.isSuccess ? 'ok' : 'pending' };
    steps = release.data.steps.map((s) => (s.id === 'ipfs' ? ipfs : s));
  } else if (release.isError) {
    if (release.error instanceof ReleaseError) steps = release.error.steps;
    error = message(release.error);
  }
  const failed = failureOf(steps, error) !== undefined;
  const ok = (id: VerifyStep['id']) => steps.find((s) => s.id === id)?.status === 'ok';
  const verified = !failed && ok('colibri') && ok('proof');
  const contentChecked = verified && ok('ipfs');
  // Text records are part of the verified answer: shown once colibri and proof pass, whatever the ipfs step does.
  const recordsVerified = release.isSuccess && ok('colibri') && ok('proof');
  const texts = recordsVerified ? release.data!.texts : {};
  const m = contentChecked ? manifest.data : undefined;

  const title = `${name} ${version}`;
  const card = index.data;
  const indexTags = card ? [card.latest === version && 'latest', card.quickbeam === version && 'quickbeam'].filter((t): t is string => !!t) : [];

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-2.5">
        <span className="text-sm text-muted">
          <Link to="/packages">Packages</Link> / {isNs(ns) ? <Link to={`/packages/${ns}`}>{ns}</Link> : ns} /{' '}
          <Link to={`/packages/${ns}/${name}`}>{name}</Link> / {version}
        </span>
        <h1 className="m-0 break-words text-[40px] font-bold leading-tight">{title}</h1>
        {ensName && <span className="break-all font-mono text-sm text-muted">{ensName}</span>}
        <div className="flex flex-wrap items-center gap-2">
          {verified && <TrustLabel kind="verified" />}
          {contentChecked && <TrustLabel kind="content-checked" />}
          {isTag && verified && texts.version && <TagBadge tag={version} version={texts.version} />}
          {!failed && !verified && (
            <span role="status" className="text-sm text-muted">
              Checking on Ethereum…
            </span>
          )}
          {failed && <span className="text-sm font-semibold text-[#B42318] dark:text-[#FF9C94]">✕ Not verified</span>}
          {indexTags.length > 0 && (
            <span data-index-fact className="inline-flex flex-wrap items-center gap-2">
              {indexTags.map((t) => (
                <span key={t} className="inline-flex items-center gap-1.5 rounded-full bg-[#F3E8FD] px-3 py-1 text-[13px] font-semibold text-[#6B21A8] dark:bg-[#3B1D5C] dark:text-[#E4CCFF]">
                  {`Tagged ${t}`}
                </span>
              ))}
              {card?.quickbeam === version && card.latest !== version && <TagBadge tag="quickbeam" compact unreleased />}
              <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
            </span>
          )}
        </div>
      </div>

      <SecurityBanner text={texts.security} />

      <section aria-labelledby="how-h" className="flex flex-col gap-4.5 rounded-2xl border border-border bg-surface p-6">
        <div className="flex flex-wrap items-baseline gap-3">
          <h2 id="how-h" className="m-0 text-xl font-bold">
            How you know it's this release
          </h2>
          <span className="text-sm text-muted">Checked in your browser just now</span>
        </div>
        <VerifySteps steps={steps} error={error} />
        <p className="m-0 rounded-xl bg-[#FFF6DE] px-4.5 py-3.5 text-sm leading-relaxed text-[#002C41]">
          A proof shows what the publisher set, not that the release is safe to run. And it reflects Arbitrum as of a few hours ago: a
          tag moved since then isn't visible yet.
        </p>
      </section>

      {(texts.description || m) && (
        <section className="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-6">
          <h2 className="m-0 text-xl font-bold">About this release</h2>
          {texts.description && (
            <p className="m-0 whitespace-pre-line break-words text-[15px] leading-relaxed">
              {texts.description} <span className="text-xs text-muted">(text record of this version)</span>
            </p>
          )}
          {m && (
            <span className="flex flex-wrap items-center gap-2 text-sm text-muted">
              {[
                m.shortDescription,
                m.upstreamVersion && `Runs ${m.upstreamVersion}`,
                m.license && `License ${m.license}`,
              ]
                .filter(Boolean)
                .join(' · ')}
              <TrustLabel kind="content-checked" />
            </span>
          )}
        </section>
      )}

      {/* Reviews and claims from Entmoot's index, keyed by the contenthash this page verified; none if the resolve failed. */}
      {recordsVerified && (
        <ReleaseReviews
          key={release.data!.contenthash}
          contenthash={release.data!.contenthash}
          requestReviewPath={`/review/${encodeURIComponent(ns ?? '')}/${encodeURIComponent(name)}/${encodeURIComponent(version)}${kind ? `?kind=${kind}` : ''}`}
        />
      )}

      {ensName && <GetRelease key={ensName} ensName={ensName} title={title} files={contentChecked ? files.data : undefined} />}
    </div>
  );
}

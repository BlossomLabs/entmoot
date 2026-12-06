// A package (spec §6.3). Two sources, labelled apart:
//   - the header (avatar, description, categories, links, upstream version) comes from the `latest` release,
//     resolved through Colibri + the resolver proof (Verified) and its manifest CID-checked from IPFS
//     (Content-checked). The avatar is the release's avatar.png, also CID-checked in the browser.
//   - while that runs, or if it fails, the header shows Entmoot's index card, labelled "From Entmoot's index".
//     Tags other than the verified latest and the version list always come from the index.
import { type UseQueryResult, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Link, useParams } from 'react-router';
import { PackageAvatar } from '../components/packages/PackageCard';
import TagBadge from '../components/packages/TagBadge';
import TrustLabel from '../components/packages/TrustLabel';
import { CouldNotVerify, failureOf } from '../components/packages/VerifySteps';
import VersionList, { versionPath } from '../components/packages/VersionList';
import { type Ns, type PackageDetail, IndexError, avatarUrl, fetchPackage, isNs } from '../lib/index-api';
import { ReleaseError, checkPackageName, resolveRelease, versionName } from '../lib/packages';
import { type DappnodeManifest, type ReleaseFile, downloadFile, releaseFiles, releaseManifest } from '../lib/release';

export function meta({ params }: { params: { name?: string } }) {
  return [{ title: `${params.name ?? 'Package'} · Entmoot` }];
}

const AVATAR_FILE = 'avatar.png';
const MAX_AVATAR_BYTES = 1024 * 1024;

export const packageQuery = (ns: Ns, name: string) => ({
  queryKey: ['index', 'package', ns, name] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchPackage(ns, name, signal),
  staleTime: 60_000,
});

/** The release's avatar, streamed through downloadFile's CID checks into memory. */
async function verifiedAvatar(file: ReleaseFile, signal: AbortSignal): Promise<Blob> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const sink = new WritableStream<Uint8Array>({
    write(c) {
      chunks.push(c as Uint8Array<ArrayBuffer>);
    },
  });
  await downloadFile(file.cid, file.name, () => {}, signal, { sink });
  return new Blob(chunks, { type: 'image/png' });
}

function useObjectUrl(blob: Blob | undefined): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!blob || typeof URL.createObjectURL !== 'function') return setUrl(undefined);
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

function isHttpUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

const validName = (name: string | undefined): name is string => {
  try {
    checkPackageName(name ?? '');
    return true;
  } catch {
    return false;
  }
};

function About({ manifest }: { manifest: DappnodeManifest }) {
  const runs = manifest.upstreamVersion ?? manifest.upstream?.map((u) => (u.repo ? `${u.repo} ${u.version}` : u.version)).join(', ');
  // parseManifest already keeps only http(s) URLs; checked again here because these become hrefs.
  const links = Object.entries(manifest.links ?? {}).filter(([, href]) => isHttpUrl(href));
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-5">
      <span className="flex flex-wrap items-center gap-2">
        <strong className="text-base">About the latest release</strong>
        <TrustLabel kind="content-checked" />
      </span>
      {manifest.description && <p className="m-0 whitespace-pre-line break-words text-sm leading-relaxed">{manifest.description}</p>}
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1.5 text-sm">
        {runs && (
          <>
            <dt className="text-muted">Runs</dt>
            <dd className="m-0">{runs}</dd>
          </>
        )}
        {manifest.license && (
          <>
            <dt className="text-muted">License</dt>
            <dd className="m-0">{manifest.license}</dd>
          </>
        )}
        {manifest.author && (
          <>
            <dt className="text-muted">Author</dt>
            <dd className="m-0 break-words">{manifest.author}</dd>
          </>
        )}
      </dl>
      {links.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          {links.map(([k, href]) => (
            <a key={k} href={href} rel="noopener noreferrer nofollow" target="_blank">
              {k}
            </a>
          ))}
        </div>
      )}
      <span className="text-xs text-muted">From the release’s manifest, checked against its IPFS address.</span>
    </div>
  );
}

function IndexState({ ns, name, index }: { ns: Ns; name: string; index: UseQueryResult<PackageDetail> }) {
  if (index.isPending) return <p className="m-0 p-5 text-muted">Loading versions…</p>;
  if (index.isError) {
    if (index.error instanceof IndexError && index.error.status === 404)
      return (
        <p className="m-0 p-5 text-muted">
          {name} isn't in Entmoot's index under {ns}. If it was published in the last few minutes, try again shortly.
        </p>
      );
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 p-5">
        <span>
          <strong>Couldn't load the package index.</strong> <span className="text-muted">{index.error.message}</span>
        </span>
        <button
          type="button"
          onClick={() => index.refetch()}
          className="min-h-11 cursor-pointer rounded-lg border border-[#C2C2C2] bg-surface px-4 font-medium text-ink"
        >
          Try again
        </button>
      </div>
    );
  }
  return null;
}

export default function Package() {
  const params = useParams();
  const ns = params.ns;
  const name = params.name;
  const valid = isNs(ns) && validName(name);
  const titleId = useId();

  const index = useQuery({ ...packageQuery(ns as Ns, name ?? ''), enabled: valid });
  const latest = useQuery({
    queryKey: ['release', ns, name, null] as const,
    queryFn: ({ signal }) => resolveRelease(ns as Ns, name!, undefined, { signal }),
    enabled: valid,
    retry: false,
    staleTime: 60_000,
  });
  const cid = latest.data?.cid;
  const manifest = useQuery({
    queryKey: ['manifest', cid] as const,
    queryFn: ({ signal }) => releaseManifest(cid!, { signal }),
    enabled: !!cid,
    retry: false,
    staleTime: Infinity,
  });
  const files = useQuery({
    queryKey: ['files', cid] as const,
    queryFn: ({ signal }) => releaseFiles(cid!, { signal }),
    enabled: !!cid && manifest.isSuccess,
    retry: false,
    staleTime: Infinity,
  });
  const avatarFile = files.data?.find((f) => f.name === AVATAR_FILE && f.size <= MAX_AVATAR_BYTES);
  const avatar = useQuery({
    queryKey: ['avatar', avatarFile?.cid] as const,
    queryFn: ({ signal }) => verifiedAvatar(avatarFile!, signal),
    enabled: !!avatarFile,
    retry: false,
    staleTime: Infinity,
  });
  const avatarSrc = useObjectUrl(avatar.data);

  if (!valid)
    return (
      <div className="flex flex-col gap-3">
        <h1 className="m-0 text-4xl font-bold">Package not found</h1>
        <p role="alert">“{params.ns}/{params.name}” is not a package name.</p>
        <Link to="/packages">All packages</Link>
      </div>
    );

  const card = index.data;
  const releaseVerified = latest.isSuccess && latest.data.steps.every((s) => s.id === 'ipfs' || s.status === 'ok');
  const verified = releaseVerified && manifest.isSuccess;
  const failure = latest.isError
    ? latest.error instanceof ReleaseError
      ? failureOf(latest.error.steps, latest.error.message)
      : latest.error.message
    : manifest.isError
      ? manifest.error.message
      : undefined;
  const m = verified ? manifest.data : undefined;
  // Next to the Verified label only the verified version; otherwise the index's, under the index label.
  const latestVersion = verified ? latest.data.texts.version : card?.latest;
  const checkVersion = latestVersion ?? card?.latest;
  const description = m ? m.shortDescription : card?.shortDescription;
  const categories = m ? (m.categories ?? []) : (card?.categories ?? []);
  const quickbeam = card?.quickbeam;
  const unreleased = !!quickbeam && quickbeam !== card?.latest;
  const ensName = versionName(ns, name);

  return (
    <div className="flex flex-col gap-7">
      <section aria-labelledby={titleId} className="flex flex-wrap items-end gap-5">
        <div className="flex min-w-0 flex-[1_1_520px] items-start gap-5">
          <PackageAvatar name={name} src={verified ? avatarSrc : avatarUrl(card?.avatarCid)} size={88} />
          <div className="flex min-w-0 flex-col gap-2">
            <span className="text-sm text-muted">
              <Link to="/packages">Packages</Link> / <Link to={`/packages/${ns}`}>{ns}</Link> / {name}
            </span>
            <h1 id={titleId} className="m-0 break-words text-[40px] font-bold leading-tight">
              {name}
            </h1>
            {description && <span className="text-[17px]">{description}</span>}
            <span className="break-all font-mono text-[13px] text-muted">{ensName}</span>
            <div className="flex flex-wrap items-center gap-2">
              {latestVersion && <TagBadge tag="latest" version={latestVersion} />}
              {!verified && quickbeam && <TagBadge tag="quickbeam" version={quickbeam} unreleased={unreleased} />}
              {verified ? (
                <>
                  <TrustLabel kind="verified" />
                  <TrustLabel kind="content-checked" />
                </>
              ) : (
                card && <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
              )}
              {categories.map((c) => (
                <span key={c} className="rounded-full bg-[#EEEEEE] px-3 py-1 text-[13px] text-[#3D3D3D] dark:bg-[#2A2A2A] dark:text-[#D0D0D0]">
                  {c}
                </span>
              ))}
            </div>
            {verified && quickbeam && (
              <div className="flex flex-wrap items-center gap-2">
                <TagBadge tag="quickbeam" version={quickbeam} unreleased={unreleased} />
                <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
              </div>
            )}
            {!verified && !failure && (
              <span role="status" className="text-sm text-muted">
                Checking the latest release on Ethereum…
              </span>
            )}
          </div>
        </div>
        {checkVersion && (
          <Link
            to={versionPath(ns, name, checkVersion)}
            className="inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-5 text-[15px] font-semibold text-white no-underline hover:bg-primary-hover hover:text-white"
          >
            Check latest release
          </Link>
        )}
      </section>

      {failure && <CouldNotVerify what="the latest release" detail={failure} />}

      <div className="flex flex-wrap items-start gap-7">
        {card ? (
          <VersionList ns={ns} name={name} versions={card.versionsList} latest={card.latest} quickbeam={card.quickbeam} />
        ) : (
          <section className="min-w-0 flex-[999_1_600px] rounded-2xl border border-border bg-surface">
            <IndexState ns={ns} name={name} index={index} />
          </section>
        )}
        <aside className="flex flex-[1_1_300px] flex-col gap-4">
          {m ? (
            <About manifest={m} />
          ) : (
            <div className="rounded-2xl border border-border bg-surface p-5 text-sm text-muted">
              {failure ? 'The release details are shown once the latest release can be checked.' : 'Reading the latest release’s manifest from IPFS…'}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

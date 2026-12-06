// A package's published versions, newest first, from Entmoot's index (labelled as such).
import { CID } from 'multiformats/cid';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { hexToBytes, type Hex } from 'viem';
import type { Ns, VersionEntry } from '../../lib/index-api';
import { versionLabel } from '../../lib/packages';
import { VersionReviewStatus, reviewsBatchQuery } from '../reviews/ReviewList';
import TagBadge from './TagBadge';
import TrustLabel from './TrustLabel';

export const FIRST_VERSIONS = 20;

/** The release CID of an IPFS contenthash, for display. */
export function contenthashCid(ch: Hex): string | undefined {
  try {
    const b = hexToBytes(ch);
    if (b[0] !== 0xe3 || b[1] !== 0x01) return undefined;
    return CID.decode(b.subarray(2)).toV1().toString();
  } catch {
    return undefined;
  }
}

/**
 * The Version page path of an indexed version. Plain x.y.z versions are read as versions by name inference;
 * others (e.g. `1.0.0-rc.1`) carry `?kind=version`, so a tag like `2024` is never mistaken for a version.
 */
export function versionPath(ns: Ns, name: string, version: string): string {
  const path = `/packages/${ns}/${name}/${encodeURIComponent(version)}`;
  return /^\d+\.\d+\.\d+$/.test(version) ? path : `${path}?kind=version`;
}

const short = (s: string) => (s.length > 18 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s);
const label = (v: string) => {
  try {
    return versionLabel(v);
  } catch {
    return undefined;
  }
};

export default function VersionList({
  ns,
  name,
  versions,
  latest,
  quickbeam,
}: {
  ns: Ns;
  name: string;
  versions: VersionEntry[];
  latest?: string;
  quickbeam?: string;
}) {
  const [all, setAll] = useState(false);
  const headingId = useId();
  const sorted = [...versions].sort((a, b) => b.index - a.index);
  const shown = all ? sorted : sorted.slice(0, FIRST_VERSIONS);
  // one index request for the review counts of the rows shown (the API takes up to 100 per request)
  const chs = shown.slice(0, 100).map((v) => v.contenthash);
  const reviews = useQuery({ ...reviewsBatchQuery(chs), enabled: chs.length > 0 });
  return (
    <section className="min-w-0 flex-[999_1_600px] rounded-2xl border border-border bg-surface">
      <div className="flex flex-wrap items-baseline gap-3 px-5 pb-2 pt-5">
        <h2 id={headingId} className="m-0 text-[22px] font-bold">
          Versions
        </h2>
        <span className="text-sm text-muted">Each one is its own ENS name and can never change.</span>
        <span className="ml-auto">
          <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
        </span>
      </div>
      {sorted.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-muted">No versions published yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table aria-labelledby={headingId} className="w-full min-w-[680px] border-collapse">
            <thead>
              <tr className="border-b border-border text-left text-[13px] text-muted">
                <th scope="col" className="px-4 py-3 font-semibold">Version</th>
                <th scope="col" className="px-4 py-3 font-semibold">ENS label</th>
                <th scope="col" className="px-4 py-3 font-semibold">Release (IPFS)</th>
                <th scope="col" className="px-4 py-3 font-semibold">Tags</th>
                <th scope="col" className="px-4 py-3 font-semibold">Reviews</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((v) => {
                const cid = contenthashCid(v.contenthash);
                const isLatest = v.version === latest;
                const isQuickbeam = v.version === quickbeam;
                return (
                  <tr key={v.index} className="border-b border-border/60 text-sm last:border-b-0">
                    <td className="px-4 py-3.5">
                      <Link to={versionPath(ns, name, v.version)} className="font-semibold no-underline">
                        {v.version}
                      </Link>
                    </td>
                    <td className="px-4 py-3.5 font-mono text-[13px]">{label(v.version) ?? '—'}</td>
                    <td className="px-4 py-3.5 font-mono text-[13px] text-muted" title={cid}>
                      {cid ? short(cid) : '—'}
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="flex flex-wrap items-center gap-1.5">
                        {isLatest && <TagBadge tag="latest" compact />}
                        {isQuickbeam && <TagBadge tag="quickbeam" compact unreleased={!isLatest} />}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-[13px]">
                      <VersionReviewStatus loading={reviews.isPending} summary={reviews.data?.[v.contenthash.toLowerCase()]} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!all && sorted.length > FIRST_VERSIONS && (
        <div className="px-5 py-3.5">
          <button
            type="button"
            onClick={() => setAll(true)}
            className="min-h-11 cursor-pointer rounded-lg border border-[#C2C2C2] bg-surface px-4 font-medium text-ink"
          >
            Show all {sorted.length}
          </button>
        </div>
      )}
    </section>
  );
}

// Claims filed on one release, from Entmoot's index (labelled not yet proven). The release is the one the claim
// form resolved verified; nothing here changes it.
import { useQuery } from '@tanstack/react-query';
import type { Hex } from 'viem';
import { IndexError } from '../../lib/index-api';
import { type ClaimJson, isoDay } from '../../lib/reviews-api';
import TrustLabel from '../packages/TrustLabel';
import { claimsQuery } from '../reviews/ReviewList';

const STATUS: Record<ClaimJson['status'], string> = { pending: 'Pending', accepted: 'Accepted', rejected: 'Rejected' };
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function ClaimList({ contenthash }: { contenthash?: Hex }) {
  const claims = useQuery({ ...claimsQuery(contenthash ?? '0x'), enabled: !!contenthash });
  return (
    <section aria-labelledby="claims-h" className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-6">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="claims-h" className="m-0 text-xl font-bold">
          Claims
        </h2>
        <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
      </div>
      {!contenthash ? (
        <p className="m-0 text-muted">Pick a release above to see its claims.</p>
      ) : claims.isPending ? (
        <p role="status" className="m-0 text-muted">
          Loading claims…
        </p>
      ) : claims.isError ? (
        <p role="alert" className="m-0 text-muted">
          {claims.error instanceof IndexError && claims.error.status === 503
            ? 'The review index is still being built. Try again in a few minutes.'
            : `Couldn't load claims: ${message(claims.error)}`}
        </p>
      ) : claims.data.length === 0 ? (
        <p className="m-0 text-muted">No claims on this release yet.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {claims.data.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-sm">
              <strong>Claim #{c.id}</strong>
              <span className="rounded-full bg-[#F1F1F1] px-2.5 py-0.5 text-xs font-semibold text-[#3D3D3D] dark:bg-[#2A2A2A] dark:text-[#D0D0D0]">
                {STATUS[c.status] ?? c.status}
              </span>
              <span className="text-muted">Filed {isoDay(c.filedAt)}</span>
              <span className="text-muted">
                by <code className="font-mono">{short(c.claimant)}</code>
              </span>
              <span className="text-muted">
                report hash <code className="font-mono">{short(c.evidenceHash)}</code>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="m-0 text-xs text-muted">
        The pool owner sets an accepted claim's severity, payout and the reviewers who missed the bug; details are published once a patch is out.
      </p>
    </section>
  );
}

// One reviewer agent on the Reviewers page, from Entmoot's review index (labelled not yet proven). Its name,
// description and endpoints come from its ERC-8004 registration file, which the index reads only from IPFS
// with a CID check; they are the agent's own claims. Only http(s) endpoints are ever links.
import { useId } from 'react';
import { type ReviewerJson, isHttpUrl, isoDay, reviewerName } from '../../lib/reviews-api';
import { contenthashCid } from '../packages/VersionList';
import TrustLabel from '../packages/TrustLabel';
import { Verdict } from './ReviewList';

const short = (s: string) => (s.length > 18 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export default function ReviewerCard({ reviewer: r }: { reviewer: ReviewerJson }) {
  const headingId = useId();
  const name = reviewerName(r, r.agentId);
  const endpoints = (r.registration?.endpoints ?? []).filter((e) => isHttpUrl(e.url));
  return (
    <article aria-labelledby={headingId} className="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 id={headingId} className="m-0 break-words text-lg font-bold">
            {name}
          </h2>
          <span className="text-[13px] text-muted">
            ERC-8004 agent #{r.agentId} · owner <span className="font-mono">{short(r.owner)}</span> · approved by the bounty pool
          </span>
        </div>
        <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
      </div>

      {r.registration?.description && <p className="m-0 whitespace-pre-line break-words text-sm">{r.registration.description}</p>}

      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1.5 text-sm">
        <dt className="text-muted">Reputation</dt>
        <dd className="m-0">
          {r.reputation.count === 0
            ? 'No feedback from the bounty pool yet'
            : `${r.reputation.count} feedback from the bounty pool · average ${r.reputation.value}`}
        </dd>
        <dt className="text-muted">Pool record</dt>
        <dd className="m-0">
          {`Missed ${plural(r.pool.missed, 'accepted bug')}`}
          {r.pool.feedbackFailed > 0 && ` · ${r.pool.feedbackFailed} negative feedback rejected by ERC-8004`}
        </dd>
        {endpoints.length > 0 && (
          <>
            <dt className="text-muted">Endpoints</dt>
            <dd className="m-0 flex flex-wrap gap-x-4 gap-y-1">
              {endpoints.map((e) => (
                <a key={e.url} href={e.url} target="_blank" rel="noopener noreferrer nofollow" className="break-all">
                  {e.name ?? e.url}
                  {e.version ? ` v${e.version}` : ''}
                </a>
              ))}
            </dd>
          </>
        )}
        <dt className="text-muted">Registration</dt>
        <dd className="m-0 break-all font-mono text-[13px] text-muted">{r.agentURI}</dd>
      </dl>

      <div className="flex flex-col gap-1.5">
        <strong className="text-sm">Recent reviews</strong>
        {r.recent.length === 0 ? (
          <span className="text-sm text-muted">No reviews yet.</span>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
            {r.recent.map((x) => {
              const cid = contenthashCid(x.contenthash);
              return (
                <li key={x.contenthash} className="flex flex-wrap items-center gap-2">
                  <Verdict verdict={x.verdict} />
                  <span className="text-muted">{isoDay(x.timestamp)}</span>
                  <span className="font-mono text-[13px] text-muted" title={cid ?? x.contenthash}>
                    {short(cid ?? x.contenthash)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </article>
  );
}

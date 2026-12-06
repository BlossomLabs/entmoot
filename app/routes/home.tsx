import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import TrustLabel from '../components/packages/TrustLabel';
import { contenthashCid } from '../components/packages/VersionList';
import { Verdict, reviewersQuery } from '../components/reviews/ReviewList';
import { IndexError } from '../lib/index-api';
import { type RecentReview, type ReviewerJson, isoDay, reviewerName } from '../lib/reviews-api';

export function meta() {
  return [{ title: 'Entmoot' }];
}

const card = 'flex flex-col gap-4.5 rounded-2xl border border-border bg-surface p-8';
const kicker = 'm-0 text-[15px] font-bold uppercase tracking-[0.04em] text-purple';
const field =
  'min-h-11 flex-[1_1_220px] rounded-lg border border-[#C2C2C2] bg-surface px-3.5 text-[15px] text-ink placeholder:text-muted';
const button = 'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg bg-primary px-5 text-[15px] font-semibold text-white hover:bg-primary-hover';

const STEPS = [
  ['Records live on Arbitrum', 'Owners edit them there for cents. Package versions can never be changed once published.'],
  ['A gateway fetches a proof', 'Anyone can run one. A wrong proof fails, so the worst a gateway can do is not answer.'],
  ['Ethereum checks it', 'The resolver has no admin and no signing key. It only accepts what Arbitrum’s state really holds.'],
] as const;

/** How many reviews the home page shows. */
export const LATEST_REVIEWS = 5;

const short = (s: string) => (s.length > 18 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s);

/** The newest reviews across all approved reviewers (each reviewer's `recent` list from the review index). */
export function latestReviews(reviewers: readonly ReviewerJson[], n = LATEST_REVIEWS): (RecentReview & { reviewer: string })[] {
  return reviewers
    .flatMap((r) => r.recent.map((x) => ({ ...x, reviewer: reviewerName(r, r.agentId) })))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, n);
}

function LatestReviews() {
  const q = useQuery(reviewersQuery());
  let body;
  if (q.isPending) {
    body = (
      <p role="status" className="m-0 text-muted">
        Loading reviews…
      </p>
    );
  } else if (q.isError) {
    body =
      q.error instanceof IndexError && q.error.status === 503 ? (
        <p role="status" className="m-0 text-muted">
          The review index is still being built. Try again in a few minutes.
        </p>
      ) : (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <span>
            <strong>Couldn't load the latest reviews.</strong> <span className="text-muted">{q.error.message}</span>
          </span>
          <button
            type="button"
            onClick={() => q.refetch()}
            className="min-h-11 cursor-pointer rounded-lg border border-[#C2C2C2] bg-surface px-4 font-medium text-ink"
          >
            Try again
          </button>
        </div>
      );
  } else {
    const list = latestReviews(q.data);
    body =
      list.length === 0 ? (
        <p className="m-0 text-muted">No reviews yet.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-0 rounded-xl border border-border bg-surface px-5 py-1 p-0">
          {list.map((x) => {
            const cid = contenthashCid(x.contenthash);
            return (
              <li key={`${x.reviewer}-${x.contenthash}`} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-border/60 py-3 last:border-b-0">
                <strong className="min-w-0 flex-[1_1_200px] break-words">{x.reviewer}</strong>
                <Verdict verdict={x.verdict} />
                <span className="text-sm text-muted">{isoDay(x.timestamp)}</span>
                <span className="font-mono text-[13px] text-muted" title={cid ?? x.contenthash}>
                  {short(cid ?? x.contenthash)}
                </span>
              </li>
            );
          })}
        </ul>
      );
  }
  return (
    <section aria-labelledby="latest-reviews" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="latest-reviews" className="m-0 text-[28px] font-bold">
          Latest reviews
        </h2>
        <span className="flex flex-wrap items-center gap-3">
          <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
          <Link to="/reviewers" className="text-sm font-semibold">
            All reviewers →
          </Link>
        </span>
      </div>
      {body}
    </section>
  );
}

export default function Home() {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const search = (e: React.FormEvent) => {
    e.preventDefault();
    const query = q.trim();
    navigate(query ? `/packages?${new URLSearchParams({ q: query })}` : '/packages');
  };

  return (
    <div className="flex flex-col gap-12">
      <section className="flex max-w-[820px] flex-col gap-4">
        <h1 className="m-0 text-4xl font-bold leading-[1.12] md:text-[52px]">DAppNode packages you can check for yourself</h1>
        <p className="m-0 text-lg leading-relaxed text-muted md:text-xl">
          Records live on Arbitrum. Ethereum checks a storage proof for every answer, so the server that delivers them can go offline,
          but it can’t lie.
        </p>
      </section>

      <section className="grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))] gap-6">
        <div className={card}>
          <h2 className={kicker}>DAppNode packages</h2>
          <p className="m-0 text-[22px] font-semibold leading-snug">Find a package and check which release it points to</p>
          <form role="search" onSubmit={search} className="flex flex-wrap gap-2.5">
            <label htmlFor="pkg-q" className="sr-only">
              Package name
            </label>
            <input id="pkg-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="prysm, nethermind, geth…" className={field} />
            <button type="submit" className={button}>
              Search
            </button>
          </form>
          <p className="m-0 text-sm text-muted">
            Packages copied from Aragon APM, under{' '}
            <Link to="/packages/dnp" className="font-mono text-[13px]">
              dnp.dappnode.blossomlabs.eth
            </Link>{' '}
            and{' '}
            <Link to="/packages/public" className="font-mono text-[13px]">
              public.dappnode.blossomlabs.eth
            </Link>
            .
          </p>
        </div>
        <div className={card}>
          <h2 className={kicker}>Durin names</h2>
          <p className="m-0 text-[22px] font-semibold leading-snug">Look up a name, or move yours to Arbitrum</p>
          <p className="m-0 text-sm text-muted">Coming soon. The same checks, for any ENS name that points its records to Arbitrum.</p>
        </div>
      </section>

      <section className="flex flex-col gap-5">
        <h2 className="m-0 text-[28px] font-bold">How an answer is checked</h2>
        <ol className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-5 p-0">
          {STEPS.map(([title, body], i) => (
            <li key={title} className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-6">
              <span aria-hidden="true" className="flex h-9 w-9 items-center justify-center rounded-full bg-[#E6F7FD] font-bold text-primary">
                {i + 1}
              </span>
              <strong className="text-[17px]">{title}</strong>
              <span className="text-[15px] leading-normal text-muted">{body}</span>
            </li>
          ))}
        </ol>
        <p className="m-0 rounded-xl bg-[#FFF6DE] px-5 py-4 text-[15px] leading-normal text-[#002C41]">
          Changes take <strong>a few hours</strong> to show up on Ethereum, while Arbitrum’s state gets posted and confirmed there.
        </p>
      </section>

      <LatestReviews />
    </div>
  );
}

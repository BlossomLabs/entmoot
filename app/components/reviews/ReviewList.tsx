// Reviews of one release, from Entmoot's review index (plain Arbitrum reads cached by a cron). Everything
// here is labelled "From Entmoot's index" (not yet proven) and never changes the release's verified status.
// Callers pass the contenthash their own verified resolve produced.
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { Link } from 'react-router';
import type { Hex } from 'viem';
import { IndexError } from '../../lib/index-api';
import {
  type ReviewJson,
  type ReviewListJson,
  type ReviewerJson,
  type ReviewSummaryJson,
  fetchClaims,
  fetchPool,
  fetchReviewers,
  fetchReviews,
  fetchReviewsBatch,
  isoDay,
  reportHref,
  reviewLine,
  reviewerName,
  vettedReviews,
} from '../../lib/reviews-api';
import TrustLabel from '../packages/TrustLabel';

const STALE = 60_000;
export const reviewsQuery = (contenthash: Hex) => ({
  queryKey: ['index', 'reviews', contenthash.toLowerCase()] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchReviews(contenthash, signal),
  staleTime: STALE,
});
/** Review counts for a page of versions (fetchReviewsBatch splits long lists into ~4 KB requests). */
export const reviewsBatchQuery = (contenthashes: readonly Hex[]) => {
  const chs = [...new Set(contenthashes.map((c) => c.toLowerCase()))];
  return {
    queryKey: ['index', 'reviews-batch', ...chs] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchReviewsBatch(chs, signal),
    staleTime: STALE,
  };
};
export const claimsQuery = (contenthash: Hex) => ({
  queryKey: ['index', 'claims', contenthash.toLowerCase()] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchClaims(contenthash, signal),
  staleTime: STALE,
});
export const poolQuery = () => ({
  queryKey: ['index', 'pool'] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchPool(signal),
  staleTime: STALE,
});
export const reviewersQuery = () => ({
  queryKey: ['index', 'reviewers'] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchReviewers(signal),
  staleTime: STALE,
});

const NOT_BUILT = 'The review index is still being built. Try again in a few minutes.';
const notBuilt = (e: unknown) => e instanceof IndexError && e.status === 503;

export function Verdict({ verdict }: { verdict: ReviewJson['verdict'] }) {
  return verdict === 'pass' ? (
    <span className="rounded-full bg-[#E3F6EC] px-2.5 py-0.5 text-xs font-semibold text-[#0B5A33] dark:bg-[#0B3D24] dark:text-[#B7EFCF]">Good to go</span>
  ) : (
    <span className="rounded-full bg-[#FDECEA] px-2.5 py-0.5 text-xs font-semibold text-[#B42318] dark:bg-[#4A1512] dark:text-[#FF9C94]">Problems found</span>
  );
}

function ReviewItem({ review, reviewer }: { review: ReviewJson; reviewer?: ReviewerJson }) {
  const href = reportHref(review.reportURI);
  const now = Date.now() / 1000;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border/60 py-3.5 last:border-b-0">
      <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-0.5">
        <strong className="break-words">{reviewerName(reviewer, review.agentId)}</strong>
        <span className="text-[13px] text-muted">
          ERC-8004 agent #{review.agentId}
          {!review.approvedAtAttestation && ' · not approved by the bounty pool when it reviewed'}
          {review.missed && ' · missed an accepted bug'}
        </span>
      </div>
      <span className="flex flex-wrap items-center gap-2 text-[13px]">
        <Verdict verdict={review.verdict} />
        <span className="text-muted">Attested {isoDay(review.timestamp)}</span>
      </span>
      <span className="text-[13px] text-muted">
        {review.covered && review.coveredUntil
          ? `Covered until ${isoDay(review.coveredUntil)}`
          : review.coveredUntil && review.coveredUntil <= now
            ? `Cover ended ${isoDay(review.coveredUntil)}`
            : 'Not covered by the bounty'}
      </span>
      {href && (
        <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-sm">
          Read report<span className="sr-only"> by {reviewerName(reviewer, review.agentId)}</span>
        </a>
      )}
    </li>
  );
}

/** The reviews of a release: approved reviewers first, the rest named apart. */
export function ReviewList({ list, reviewers }: { list: ReviewListJson; reviewers?: ReviewerJson[] }) {
  const byId = new Map((reviewers ?? []).map((r) => [r.agentId, r]));
  const vetted = vettedReviews(list);
  const others = list.reviews.filter((r) => !r.approvedAtAttestation);
  const shown = [...vetted, ...others];
  return (
    <div className="flex flex-col gap-2">
      <span className="flex flex-wrap items-center gap-2">
        <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
        <span className="text-xs text-muted">Read from Arbitrum by Entmoot, not checked in your browser.</span>
      </span>
      {list.pending ? (
        <p className="m-0 text-sm text-muted">This release was reviewed recently; the index has not read the reviews yet.</p>
      ) : shown.length === 0 ? (
        <p className="m-0 text-sm text-muted">No reviews from approved reviewers yet.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {shown.map((r) => (
            <ReviewItem key={r.agentId} review={r} reviewer={byId.get(r.agentId)} />
          ))}
        </ul>
      )}
      {!!list.unvetted && (
        <p className="m-0 text-[13px] text-muted">
          {list.unvetted} more agent{list.unvetted === 1 ? '' : 's'} attested this release but {list.unvetted === 1 ? 'is' : 'are'} not approved by the bounty pool; not
          shown.
        </p>
      )}
      {list.skipped > 0 && <p className="m-0 text-[13px] text-muted">{list.skipped} review(s) could not be read.</p>}
    </div>
  );
}

/** The Version page's "Reviews" section for the release with this (verified) contenthash. */
export function ReleaseReviews({ contenthash, requestReviewPath }: { contenthash: Hex; requestReviewPath: string }) {
  const headingId = useId();
  const reviews = useQuery(reviewsQuery(contenthash));
  const pool = useQuery(poolQuery());
  const reviewers = useQuery(reviewersQuery());

  let body;
  if (reviews.isPending) {
    body = (
      <p role="status" className="m-0 text-sm text-muted">
        Loading reviews…
      </p>
    );
  } else if (reviews.isError) {
    body = notBuilt(reviews.error) ? (
      <p role="status" className="m-0 text-sm text-muted">
        {NOT_BUILT}
      </p>
    ) : (
      <div role="status" className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          <strong>Couldn't load reviews.</strong> <span className="text-muted">{reviews.error.message}</span>
        </span>
        <button
          type="button"
          onClick={() => reviews.refetch()}
          className="min-h-11 cursor-pointer rounded-lg border border-[#C2C2C2] bg-surface px-4 font-medium text-ink"
        >
          Try again
        </button>
      </div>
    );
  } else {
    body = (
      <>
        {!reviews.data.pending && <p className="m-0 text-[15px] font-semibold">{reviewLine(reviews.data, pool.data, reviews.data.openClaims)}</p>}
        <ReviewList list={reviews.data} reviewers={reviewers.data} />
      </>
    );
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3.5 rounded-2xl border border-border bg-surface p-6">
      <h2 id={headingId} className="m-0 text-xl font-bold">
        Reviews
      </h2>
      {body}
      <p className="m-0 text-sm text-muted">A review is an opinion about this release, not part of the proof above.</p>
      <div className="flex flex-wrap gap-3">
        <Link
          to={requestReviewPath}
          className="inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-5 text-[15px] font-semibold text-white no-underline hover:bg-primary-hover hover:text-white"
        >
          Request a review
        </Link>
        <Link
          to="/bounty"
          className="inline-flex min-h-11 items-center rounded-lg border border-[#C2C2C2] bg-surface px-4 text-sm font-medium text-ink no-underline"
        >
          Report a bug
        </Link>
      </div>
    </section>
  );
}

/** A short review count for one row of the Package page's version list (data from `reviewsBatchQuery`). */
export function VersionReviewStatus({ summary, loading }: { summary?: ReviewSummaryJson; loading?: boolean }) {
  if (loading)
    return (
      <span className="text-muted">
        …<span className="sr-only">Loading reviews</span>
      </span>
    );
  if (!summary)
    return (
      <span className="text-muted">
        —<span className="sr-only">Reviews unavailable</span>
      </span>
    );
  const n = summary.reviews;
  return <span>{n === 0 ? 'No reviews' : `${n} review${n === 1 ? '' : 's'}`}</span>;
}

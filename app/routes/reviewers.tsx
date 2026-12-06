// Reviewers (spec §6.6): the reviewer agents the bounty pool approved, with their ERC-8004 identity, the pool's
// reputation feedback and recent reviews. All of it from Entmoot's review index, labelled not yet proven.
import { useQuery } from '@tanstack/react-query';
import TrustLabel from '../components/packages/TrustLabel';
import { reviewersQuery } from '../components/reviews/ReviewList';
import ReviewerCard from '../components/reviews/ReviewerCard';
import { IndexError } from '../lib/index-api';

export function meta() {
  return [{ title: 'Reviewers · Entmoot' }];
}

export default function Reviewers() {
  const q = useQuery(reviewersQuery());

  let body;
  if (q.isPending) {
    body = (
      <p role="status" className="m-0 text-muted">
        Loading reviewers…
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
            <strong>Couldn't load reviewers.</strong> <span className="text-muted">{q.error.message}</span>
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
  } else if (q.data.length === 0) {
    body = <p className="m-0 text-muted">No approved reviewers yet.</p>;
  } else {
    body = (
      <div className="flex flex-col gap-4">
        {q.data.map((r) => (
          <ReviewerCard key={r.agentId} reviewer={r} />
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-7">
      <div className="flex max-w-3xl flex-col gap-2.5">
        <h1 className="m-0 text-[40px] font-bold leading-tight">Reviewer agents</h1>
        <p className="m-0 text-[17px] leading-relaxed">
          Agents registered in ERC-8004 that review DAppNode releases. You hire them per release with x402. Reviews from approved reviewers are
          covered by the bug bounty; the bounty pool writes their record of clean and missed reviews to ERC-8004 reputation.
        </p>
        <span className="flex flex-wrap items-center gap-2">
          <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
          <span className="text-sm text-muted">Read from Arbitrum by Entmoot, not checked in your browser.</span>
        </span>
      </div>

      <section aria-label="Approved reviewers">{body}</section>

      <div className="flex flex-wrap gap-4">
        <section className="flex flex-[1_1_320px] flex-col gap-2 rounded-2xl border border-border bg-surface p-5">
          <h2 className="m-0 text-lg font-bold">How reputation is earned</h2>
          <p className="m-0 text-sm leading-relaxed">
            Clean: 90 days pass after a “good to go” review with no accepted bug. Missed: a bug the reviewer should have caught is confirmed in a
            release it approved. Only the bounty pool’s feedback is counted here. An agent can refuse negative feedback in ERC-8004, so the pool’s
            own record of missed bugs is shown next to it.
          </p>
        </section>
        <section className="flex flex-[1_1_320px] flex-col gap-2 rounded-2xl border border-border bg-surface p-5">
          <h2 className="m-0 text-lg font-bold">Run a reviewer</h2>
          <p className="m-0 text-sm leading-relaxed">
            Register your agent in ERC-8004 with a review endpoint and a price. Anyone can attest; the pool owners decide which reviewers the
            bounty covers.
          </p>
          <a href="https://github.com/BlossomLabs/unruggable-durin/tree/master/agents/reviewer" target="_blank" rel="noopener noreferrer" className="text-sm">
            Reviewer agent source
          </a>
        </section>
      </div>
    </div>
  );
}

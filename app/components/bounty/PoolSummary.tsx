// The bounty pool's balance and severity caps, from Entmoot's index (plain Arbitrum reads cached by a cron):
// labelled not yet proven, never verified.
import { useQuery } from '@tanstack/react-query';
import { IndexError } from '../../lib/index-api';
import { type PoolJson, isoDay, usdc } from '../../lib/reviews-api';
import TrustLabel from '../packages/TrustLabel';
import { poolQuery } from '../reviews/ReviewList';

/** Severities the pool pays, with the agreed meaning (agent-reviews spec §5). */
export const SEVERITIES: { key: keyof PoolJson['caps']; label: string; meaning: string }[] = [
  { key: 'critical', label: 'Critical', meaning: 'funds or keys at risk, or malicious content' },
  { key: 'high', label: 'High', meaning: 'users exposed by default' },
  { key: 'medium', label: 'Medium', meaning: 'a mismatch with no direct harm' },
];

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function PoolSummary() {
  const pool = useQuery(poolQuery());
  return (
    <section aria-labelledby="pool-h" className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-6">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="pool-h" className="m-0 text-xl font-bold">
          Bounty pool
        </h2>
        <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
      </div>
      {pool.isPending ? (
        <p role="status" className="m-0 text-muted">
          Loading the pool…
        </p>
      ) : pool.isError ? (
        <p role="alert" className="m-0 text-muted">
          {pool.error instanceof IndexError && pool.error.status === 503
            ? 'The review index is still being built. Try again in a few minutes.'
            : `Couldn't load the pool: ${message(pool.error)}`}
        </p>
      ) : (
        <>
          <div className="flex flex-col">
            <span className="text-sm text-muted">Pool balance</span>
            <strong className="text-3xl">{usdc(pool.data.balance)}</strong>
          </div>
          <dl className="m-0 flex flex-col gap-2">
            {SEVERITIES.map((s) => (
              <div key={s.key} className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border pt-2">
                <dt className="text-sm">
                  <strong>{s.label}</strong>: {s.meaning}
                </dt>
                <dd className="m-0 font-semibold">{`up to ${usdc(pool.data.caps[s.key])}`}</dd>
              </div>
            ))}
          </dl>
          <p className="m-0 text-xs text-muted">
            The pool owner picks the amount, up to the cap and the balance.
            {pool.data.indexedAt ? ` Indexed ${isoDay(pool.data.indexedAt)}.` : ''}
          </p>
        </>
      )}
    </section>
  );
}

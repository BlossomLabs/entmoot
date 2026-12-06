// The crons of the Deno Deploy app (server.ts): the APM copy bot (mirror/sync.ts, the hosted pass that was
// mirror/main.ts) and the two cache-only indexers. Each run takes a KV lease named after its cron, renewed while it
// runs, so isolates sharing the KV never run the same job twice at once. Nothing here touches the Deno global:
// server.ts passes Deno.cron and the opened KV, tests pass stubs.
import { redact } from '../gateway/app.ts';
import { kvStore } from '../mirror/review.ts';
import { type Env, secretsOf, sync } from '../mirror/sync.ts';
import { type KvKey, type KvLike, withLease } from './kv.ts';
import { runPackageIndex } from './packages/index-job.ts';
import { runReviewIndex } from './reviews/index-job.ts';

export type CronFn = (name: string, schedule: string, handler: () => Promise<void>) => unknown;
export type Log = (msg: string) => void;

export type CronJobs = {
  /** One copy-bot pass (mirror/sync.ts `sync`); the KV review ledger keeps the review budget across restarts (R20). */
  mirror: (env: Env, log: Log, opts: { reviewStore: ReturnType<typeof kvStore> }) => Promise<unknown>;
  packageIndex: (env: Env, kv: KvLike, opts: { log?: Log }) => Promise<void>;
  reviewIndex: (env: Env, kv: KvLike, opts: { log?: Log }) => Promise<void>;
};

const DEFAULT_JOBS: CronJobs = { mirror: sync, packageIndex: runPackageIndex, reviewIndex: runReviewIndex };

type CronName = 'apm-mirror' | 'package-index' | 'review-index';
/** Name, schedule and lease ttl of every cron; a lease is renewed every third of its ttl while the job runs. */
export const CRONS: readonly { name: CronName; schedule: string; leaseMs: number }[] = [
  { name: 'apm-mirror', schedule: '*/10 * * * *', leaseMs: 15 * 60_000 },
  { name: 'package-index', schedule: '*/10 * * * *', leaseMs: 10 * 60_000 },
  { name: 'review-index', schedule: '*/5 * * * *', leaseMs: 5 * 60_000 },
];

export const cronLeaseKey = (name: string): KvKey => ['cron', name, 'lease'];

export function registerCrons(cron: CronFn, d: { env: Env; kv: KvLike; jobs?: CronJobs; log?: Log }): void {
  const { env, kv } = d;
  const jobs = d.jobs ?? DEFAULT_JOBS;
  const log = d.log ?? console.log;
  const run: Record<CronName, () => Promise<unknown>> = {
    'apm-mirror': () => jobs.mirror(env, log, { reviewStore: kvStore(kv as Parameters<typeof kvStore>[0]) }),
    'package-index': () => jobs.packageIndex(env, kv, { log }),
    'review-index': () => jobs.reviewIndex(env, kv, { log }),
  };

  for (const c of CRONS) {
    cron(c.name, c.schedule, async () => {
      // the copy bot is opt-in: without its key nothing runs and the KV is not touched
      if (c.name === 'apm-mirror' && !env('MIRROR_KEY')) return log('apm-mirror: disabled (MIRROR_KEY is not set)');
      try {
        const res = await withLease(kv, cronLeaseKey(c.name), c.leaseMs, async (lease) => {
          const timer = setInterval(() => {
            lease.renew().then(
              (ok) => ok || log(`${c.name}: lease lost while running`),
              (e) => log(`${c.name}: lease renewal failed: ${redact(String((e as Error)?.message ?? e), secretsOf(env))}`),
            );
          }, c.leaseMs / 3);
          try {
            await run[c.name]();
          } finally {
            clearInterval(timer);
          }
        });
        if (!res.ran) log(`${c.name}: another run holds the lease, skipping`);
      } catch (e) {
        log(`${c.name}: failed: ${redact(String((e as Error)?.message ?? e), secretsOf(env))}`);
      }
    });
  }
}

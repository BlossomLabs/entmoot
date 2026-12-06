// The crons server.ts registers (api/crons.ts): exactly apm-mirror, package-index and review-index, each run
// under a KV lease; the copy bot is off (logs "disabled", touches nothing) while MIRROR_KEY is unset.
import { describe, expect, it, vi } from 'vitest';
import { CRONS, type CronJobs, cronLeaseKey, registerCrons } from '../../api/crons.ts';
import { memoryKv } from './memory-kv.ts';

type Handler = () => Promise<void> | void;

function setup(vars: Record<string, string> = {}, jobs: Partial<CronJobs> = {}) {
  const kv = memoryKv();
  const logs: string[] = [];
  const registered: { name: string; schedule: string; handler: Handler }[] = [];
  const all: CronJobs = {
    mirror: vi.fn(async () => {}),
    packageIndex: vi.fn(async () => {}),
    reviewIndex: vi.fn(async () => {}),
    ...jobs,
  };
  registerCrons((name, schedule, handler) => void registered.push({ name, schedule, handler }), {
    env: (k) => vars[k],
    kv,
    jobs: all,
    log: (m) => logs.push(m),
  });
  const run = (name: string) => registered.find((r) => r.name === name)!.handler();
  return { kv, logs, registered, jobs: all, run };
}

const MIRROR_ENV = { MIRROR_KEY: `0x${'11'.repeat(32)}`, MIRROR_ADMIN: `0x${'22'.repeat(20)}` };

describe('server crons', () => {
  it('registers exactly apm-mirror, package-index and review-index on their schedules', () => {
    const { registered } = setup();
    expect(registered.map(({ name, schedule }) => ({ name, schedule }))).toEqual([
      { name: 'apm-mirror', schedule: '*/10 * * * *' },
      { name: 'package-index', schedule: '*/10 * * * *' },
      { name: 'review-index', schedule: '*/5 * * * *' },
    ]);
    expect(CRONS.map((c) => c.name)).toEqual(['apm-mirror', 'package-index', 'review-index']);
  });

  it('with MIRROR_KEY unset the mirror logs "disabled" and does nothing (no job, no lease)', async () => {
    const { run, jobs, logs, kv } = setup();
    await run('apm-mirror');
    expect(jobs.mirror).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/apm-mirror: disabled/);
    expect((await kv.get(cronLeaseKey('apm-mirror'))).value).toBeNull();
  });

  it('with MIRROR_KEY set the mirror runs the sync pass with the env and a KV review ledger', async () => {
    const { run, jobs } = setup(MIRROR_ENV);
    await run('apm-mirror');
    expect(jobs.mirror).toHaveBeenCalledTimes(1);
    const [env, , opts] = (jobs.mirror as any).mock.calls[0];
    expect(env('MIRROR_ADMIN')).toBe(MIRROR_ENV.MIRROR_ADMIN);
    expect(typeof opts.reviewStore.load).toBe('function');
  });

  for (const [name, job] of [
    ['apm-mirror', 'mirror'],
    ['package-index', 'packageIndex'],
    ['review-index', 'reviewIndex'],
  ] as const) {
    it(`${name} runs under a lease: while another run holds it, the job is skipped`, async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const { run, jobs, kv } = setup(MIRROR_ENV, { [job]: vi.fn(() => held) });
      const first = run(name);
      await vi.waitFor(() => expect(jobs[job]).toHaveBeenCalledTimes(1));
      expect((await kv.get(cronLeaseKey(name))).value).not.toBeNull();
      await run(name); // overlapping run: lease taken, skipped
      expect(jobs[job]).toHaveBeenCalledTimes(1);
      release();
      await first;
      expect((await kv.get(cronLeaseKey(name))).value).toBeNull(); // released when done
      await run(name);
      expect(jobs[job]).toHaveBeenCalledTimes(2);
    });
  }

  it('a failing job is logged with secrets redacted and never throws out of the cron', async () => {
    const url = 'https://arb.example/rpc?dkey=SECRETKEY';
    const { run, logs } = setup(
      { ...MIRROR_ENV, RPC_URL_ARB: url },
      { mirror: vi.fn(async () => { throw new Error(`fetch ${url} failed`); }) },
    );
    await expect(run('apm-mirror')).resolves.toBeUndefined();
    const out = logs.join('\n');
    expect(out).toMatch(/apm-mirror: failed/);
    expect(out).not.toContain('SECRETKEY');
    expect(out).not.toContain(MIRROR_ENV.MIRROR_KEY);
  });
});

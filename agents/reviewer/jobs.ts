// Review jobs: a persisted store (jobs and used payments), a small runner, and the pipeline
// fetch → verify → checks → model → report → pin → attest. Any failure before the attestation fails the job
// without attesting: a Pass is only ever written for a complete report.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Account, type Address, type Client, type Hex, WaitForTransactionReceiptTimeoutError, keccak256, parseAbi } from 'viem';
import { getTransactionReceipt, readContract, waitForTransactionReceipt, writeContract } from 'viem/actions';
import { redact } from '../../gateway/app.ts';
import { REGISTRY_ABI } from '../../reviews/abi.ts';
import { checkCompose } from './checks/compose.ts';
import { checkManifest } from './checks/manifest.ts';
import { type Finding, type Verdict, buildReport } from './checks/report.ts';
import { checkSecrets } from './checks/secrets.ts';
import { type VulnDeps, checkVulns } from './checks/vulns.ts';
import { type IpfsOptions, fetchFile, fetchRelease } from './ipfs.ts';
import { MODEL, type PreviousVersion, type ReviewModel, versionText } from './model.ts';
import type { PinJson } from './pin.ts';
import { COMPOSE_FILE, MANIFEST_FILE, type Release, WIZARD_FILE, loadRelease } from './release.ts';
import { type Subject, releaseHistory } from './resolve.ts';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';
export type Job = {
  id: string;
  releaseHash: Hex;
  subject: Subject;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
  /** Runs started, counted before each run; a job that keeps killing the process is failed after MAX_ATTEMPTS. */
  attempts?: number;
  /** The settled x402 payment, kept for refunds and audit. */
  payment?: { key: string; payer?: string; tx?: string };
  attestationTx?: Hex;
  reportURI?: string;
  verdict?: Verdict;
  error?: string;
};

export type Attestation = { releaseHash: Hex; agentId: string; verdict: Verdict; timestamp: number; reportURI: string };

/** Deterministic checks: every Task 6 check. A scanner failure throws (checkVulns), which fails the job. */
export type Checks = (r: Release, at: Date) => Promise<Finding[]>;
export type JobDeps = { ipfs: IpfsOptions; checks: Checks; review: ReviewModel; pin: PinJson };
export type ChainDeps = {
  client: Client;
  account: Account;
  agentId: bigint;
  reviewRegistry: Address;
  secrets: string[];
  /** Runs agent-wallet transactions one at a time, so concurrent jobs never race for a nonce. */
  serialTx?: Serial;
  /** How long to wait for the attest receipt before leaving the job `running` and watching for the attestation. */
  receiptTimeoutMs?: number;
  /** Poll interval of that watch. */
  watchIntervalMs?: number;
};

const DEFAULT_RECEIPT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_WATCH_INTERVAL_MS = 15_000;
/** A watched job is left `running` after this; the next restart's resume looks at it again. */
const MAX_WATCH_MS = 24 * 60 * 60 * 1000;

export type Serial = <T>(f: () => Promise<T>) => Promise<T>;
/** A queue that runs one function at a time, in call order. */
export function serial(): Serial {
  let tail: Promise<unknown> = Promise.resolve();
  return (f) => {
    const run = tail.then(f);
    tail = run.catch(() => {});
    return run;
  };
}

export const MAX_ATTEMPTS = 2;

const ATTEST_ABI = parseAbi(['function attest(bytes contenthash, uint256 agentId, uint8 verdict, string reportURI) returns (bytes32)']);
const PREVIOUS_FILE_MAX_BYTES = 5 * 1024 * 1024;
const MAX_ERROR = 300;

export function defaultChecks(vuln: VulnDeps): Checks {
  return async (r, at) => [...checkManifest(r), ...checkCompose(r), ...(await checkSecrets(r)), ...(await checkVulns(r, at, vuln))];
}

const UNCHECKED: Record<Release['envFileUnchecked'][number]['reason'], string> = {
  variable: 'depends on a variable resolved at deploy time',
  home: 'is in a home directory on the host',
  outside: 'resolves outside the release directory',
  missing: 'the release does not ship',
};

/**
 * Deploy-time compose loads a shipped `.env` (and `env_file`s) and may interpolate differently from what the checks
 * assumed (unset variables), so each shipped env file is a medium finding of its own; so is every `env_file`
 * reference that is not a shipped relative path (variable, `~`, outside the release, or missing).
 */
export function envFileFindings(r: Release): Finding[] {
  return [
    ...r.envFiles.map(
      (file): Finding => ({
        check: 'compose',
        severity: 'medium',
        title: 'Release ships an env file',
        detail: `${file} can be loaded by docker compose at deploy time and change variable interpolation and service environment. The automated checks assume unset variables, so what it sets was not checked.`,
        file,
      }),
    ),
    ...r.envFileUnchecked.map(
      ({ ref, reason }): Finding => ({
        check: 'compose',
        severity: 'medium',
        title: 'env_file not checked',
        detail: `A service loads env_file ${JSON.stringify(ref.slice(0, 200))}, which ${UNCHECKED[reason]}, so what it sets could not be checked.`,
        file: COMPOSE_FILE,
      }),
    ),
  ];
}

/** This agent's attestation of a release, if any. */
export async function attestationOf(c: Client, registry: Address, releaseHash: Hex, agentId: bigint): Promise<Attestation | undefined> {
  const a = await readContract(c, { address: registry, abi: REGISTRY_ABI, functionName: 'attestation', args: [releaseHash, agentId] });
  if (a.timestamp === 0n) return undefined;
  return { releaseHash, agentId: agentId.toString(), verdict: a.verdict === 0 ? 'pass' : 'problems', timestamp: Number(a.timestamp), reportURI: a.reportURI };
}

/**
 * A payment key's record. `reserved`: being verified or settled. `settled`: funds moved (tx recorded before the job
 * is created). `unknown`: the facilitator may have moved funds (pending or failed oddly): never reused, kept for refunds.
 */
export type PaymentRecord = { releaseHash: Hex; at: number; outcome: 'reserved' | 'settled' | 'unknown'; jobId?: string; payer?: string; tx?: string };
type State = { jobs: Record<string, Job>; payments: Record<string, PaymentRecord> };

/**
 * Jobs and used payments, written synchronously to `file` (atomic rename) on every change when a file is given.
 * One process owns the file: run a single instance.
 */
export class JobStore {
  private s: State = { jobs: {}, payments: {} };
  constructor(private readonly file?: string) {
    if (file && existsSync(file)) this.s = JSON.parse(readFileSync(file, 'utf8'));
  }
  private save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.s));
    renameSync(`${this.file}.tmp`, this.file);
  }
  get(id: string): Job | undefined {
    return this.s.jobs[id];
  }
  /** The queued, running or done job for a release: no new payment is taken while one exists. */
  current(releaseHash: Hex): Job | undefined {
    return Object.values(this.s.jobs).find((j) => j.releaseHash === releaseHash && j.status !== 'failed');
  }
  unfinished(): Job[] {
    return Object.values(this.s.jobs).filter((j) => j.status === 'queued' || j.status === 'running');
  }
  create(subject: Subject, payment?: Job['payment']): Job {
    const now = Date.now();
    const job: Job = { id: randomUUID(), releaseHash: keccak256(subject.contenthash), subject, status: 'queued', createdAt: now, updatedAt: now, payment };
    this.s.jobs[job.id] = job;
    if (payment) this.s.payments[payment.key] = { ...this.s.payments[payment.key], releaseHash: job.releaseHash, jobId: job.id, at: now, outcome: 'settled' };
    this.save();
    return job;
  }
  update(id: string, patch: Partial<Job>): Job {
    const job = { ...this.s.jobs[id], ...patch, updatedAt: Date.now() };
    this.s.jobs[id] = job;
    this.save();
    return job;
  }
  paymentUsed(key: string): boolean {
    return key in this.s.payments;
  }
  paymentRecord(key: string): PaymentRecord | undefined {
    return this.s.payments[key];
  }
  /** Marks a payment as used before it is verified, so a concurrent copy of it is refused. */
  reservePayment(key: string, releaseHash: Hex) {
    this.s.payments[key] = { releaseHash, at: Date.now(), outcome: 'reserved' };
    this.save();
  }
  /** Records what settlement returned (persisted before anything else happens). */
  notePayment(key: string, patch: Partial<PaymentRecord>) {
    this.s.payments[key] = { ...this.s.payments[key], ...patch };
    this.save();
  }
  /** Frees a reservation whose payment provably did not move funds (verification or settlement refused). */
  releasePayment(key: string) {
    delete this.s.payments[key];
    this.save();
  }
}

/** Runs queued jobs, at most `concurrency` at a time (unpacking and scanning images is heavy). */
export class JobRunner {
  private queue: string[] = [];
  private running = 0;
  constructor(
    private readonly store: JobStore,
    private readonly run: (id: string) => Promise<void>,
    private readonly concurrency = 1,
  ) {}
  enqueue(id: string) {
    this.queue.push(id);
    this.pump();
  }
  private pump() {
    while (this.running < this.concurrency && this.queue.length) {
      const id = this.queue.shift()!;
      this.running++;
      this.run(id)
        .catch(() => {}) // runJob records its own failures
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
  /** Re-queues jobs a previous process left queued or running. */
  resume() {
    for (const j of this.store.unfinished()) {
      this.store.update(j.id, { status: 'queued' });
      this.enqueue(j.id);
    }
  }
}

async function stage<T>(name: string, secrets: string[], f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e: any) {
    throw new Error(`${name} failed: ${redact(String(e?.message ?? e), secrets).slice(0, MAX_ERROR)}`);
  }
}

async function previousFiles(prev: NonNullable<Subject['previous']>, o: IpfsOptions): Promise<PreviousVersion> {
  try {
    const opts = { ...o, maxBytes: PREVIOUS_FILE_MAX_BYTES };
    const files: Partial<Record<string, string>> = {};
    for (const f of [MANIFEST_FILE, COMPOSE_FILE, WIZARD_FILE]) files[f] = await fetchFile(prev.contenthash, f, opts);
    return { version: prev.version, files };
  } catch {
    return { unavailable: true, version: prev.version };
  }
}

function markDone(store: JobStore, id: string, att: Attestation) {
  store.update(id, { status: 'done', verdict: att.verdict, reportURI: att.reportURI, error: undefined });
}

/**
 * Resolves a sent attest transaction: `done` once this agent's attestation is on chain, `pending` when the receipt
 * did not come in time (the transaction may still be mined). Throws only when it reverted and no attestation exists.
 */
async function confirmAttest(chain: ChainDeps, releaseHash: Hex, hash: Hex): Promise<Attestation | 'pending'> {
  const { client, reviewRegistry, agentId } = chain;
  try {
    await waitForTransactionReceipt(client, { hash, timeout: chain.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS });
  } catch (e) {
    if (!(e instanceof WaitForTransactionReceiptTimeoutError)) throw e;
  }
  const att = await attestationOf(client, reviewRegistry, releaseHash, agentId);
  if (att) return att;
  const receipt = await getTransactionReceipt(client, { hash }).catch(() => undefined);
  if (receipt?.status === 'reverted') throw new Error('attest transaction reverted');
  return 'pending';
}

/** Keeps a job `running` and polls for its attestation; marks it done when it appears. Never marks it failed. */
function watchAttestation(store: JobStore, id: string, chain: ChainDeps) {
  const job = store.get(id)!;
  const until = Date.now() + MAX_WATCH_MS;
  const tick = async () => {
    const att = await attestationOf(chain.client, chain.reviewRegistry, job.releaseHash, chain.agentId).catch(() => undefined);
    if (att) return markDone(store, id, att);
    if (Date.now() < until) setTimeout(tick, chain.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS).unref?.();
  };
  setTimeout(tick, chain.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS).unref?.();
}

/**
 * The attestation-or-tx state of a job that is about to be given up: the refund ledger must never list a review
 * that was attested. `undecided` when the chain cannot be read (the job stays as it is).
 */
async function settledOnChain(store: JobStore, id: string, chain: ChainDeps): Promise<'done' | 'pending' | 'none' | 'undecided'> {
  const job = store.get(id)!;
  try {
    const att = await attestationOf(chain.client, chain.reviewRegistry, job.releaseHash, chain.agentId);
    if (att) return markDone(store, id, att), 'done';
    if (!job.attestationTx) return 'none';
    const r = await confirmAttest(chain, job.releaseHash, job.attestationTx);
    if (r === 'pending') return 'pending';
    return markDone(store, id, r), 'done';
  } catch (e: any) {
    if (/reverted/.test(String(e?.message))) return 'none';
    return 'undecided';
  }
}

/** Runs one job to `done` (attested) or `failed` (not attested). Never throws. */
export async function runJob(store: JobStore, id: string, deps: JobDeps, chain: ChainDeps): Promise<void> {
  const { client, account, agentId, reviewRegistry, secrets } = chain;
  const serialTx = chain.serialTx ?? ((f) => f());
  const attempts = store.get(id)?.attempts ?? 0;
  if (attempts >= MAX_ATTEMPTS) {
    const state = await settledOnChain(store, id, chain);
    if (state === 'pending') {
      store.update(id, { status: 'running' });
      watchAttestation(store, id, chain);
    } else if (state === 'none') store.update(id, { status: 'failed', error: `gave up after ${attempts} attempts that did not finish` });
    else if (state === 'undecided') store.update(id, { status: 'running', error: 'chain unreadable; the job is looked at again on restart' });
    return;
  }
  // counted before the run: a job that crashes the process cannot be resumed forever
  const job = store.update(id, { status: 'running', error: undefined, attempts: attempts + 1 });
  let subject = job.subject;
  const work = mkdtempSync(join(tmpdir(), 'review-job-'));
  try {
    const existing = await stage('attestation lookup', secrets, () => attestationOf(client, reviewRegistry, job.releaseHash, agentId));
    if (existing) return markDone(store, id, existing);
    const at = new Date();
    const dir = join(work, 'release');
    await stage('fetch', secrets, () => fetchRelease(subject.contenthash, dir, deps.ipfs));
    const release = await stage('release parse', secrets, () => loadRelease(dir));
    const findings = [...envFileFindings(release), ...(await stage('checks', secrets, () => deps.checks(release, at)))];
    if (subject.repo) {
      // the version history is read only now, after payment (up to 258 reads)
      try {
        const h = await releaseHistory(client, subject.repo, subject.contenthash);
        subject = { ...subject, version: h.version ?? subject.version, previous: h.previous };
      } catch {
        subject = { ...subject, previous: undefined };
        findings.push({ check: 'model', severity: 'info', title: 'Changes since the previous version not reviewed', detail: 'The version history could not be read, so the diff was not reviewed.' });
      }
      store.update(id, { subject });
    }
    const previous = subject.previous ? await previousFiles(subject.previous, deps.ipfs) : undefined;
    if (previous && 'unavailable' in previous) {
      findings.push({ check: 'model', severity: 'info', title: 'Changes since the previous version not reviewed', detail: `The previous version${previous.version ? ` ${versionText(previous.version)}` : ''} could not be read, so the diff was not reviewed.` });
    }
    const modelReview = await stage('model review', secrets, () => deps.review({ release, findings, previous }));
    const report = buildReport(release, findings, modelReview);
    const reportURI = await stage('pin', secrets, () =>
      deps.pin({
        ...report.json,
        markdown: report.markdown,
        subject: { contenthash: subject.contenthash, releaseHash: job.releaseHash, name: subject.name, version: subject.version },
        reviewer: { agentId: agentId.toString(), model: MODEL },
        reviewedAt: at.toISOString(),
      }),
    );
    store.update(id, { reportURI, verdict: report.verdict });
    const outcome = await stage('attest', secrets, () =>
      serialTx(async () => {
        const hash = await writeContract(client, {
          address: reviewRegistry,
          abi: ATTEST_ABI,
          functionName: 'attest',
          args: [subject.contenthash, agentId, report.verdict === 'pass' ? 0 : 1, reportURI],
          account,
          chain: client.chain,
        });
        store.update(id, { attestationTx: hash });
        return confirmAttest(chain, job.releaseHash, hash);
      }),
    );
    if (outcome === 'pending') {
      // sent but not seen mined in time: not failed (that would list an attested review for a refund)
      watchAttestation(store, id, chain);
      return;
    }
    markDone(store, id, outcome);
  } catch (e: any) {
    // an attest tx was sent: decide from the chain, never fail a review that is attested
    if (store.get(id)?.attestationTx) {
      const state = await settledOnChain(store, id, chain);
      if (state === 'done') return;
      if (state === 'pending') return void watchAttestation(store, id, chain);
    }
    store.update(id, { status: 'failed', error: String(e?.message ?? e).slice(0, MAX_ERROR * 2) });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

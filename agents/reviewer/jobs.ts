// Review jobs: a persisted store (jobs and used payments), a small runner, and the pipeline
// fetch → verify → checks → model → report → pin → attest. Any failure before the attestation fails the job
// without attesting: a Pass is only ever written for a complete report.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Account, type Address, type Client, type Hex, keccak256, parseAbi } from 'viem';
import { readContract, waitForTransactionReceipt, writeContract } from 'viem/actions';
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
};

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

/**
 * Deploy-time compose loads a shipped `.env` (and `env_file`s) and may interpolate differently from what the checks
 * assumed (unset variables), so each shipped env file is a medium finding of its own; so is every `env_file` that
 * points outside the release (it reads a file from the host).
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
    ...r.envFileEscapes.map(
      (ref): Finding => ({
        check: 'compose',
        severity: 'medium',
        title: 'env_file outside the release',
        detail: `A service loads env_file ${JSON.stringify(ref.slice(0, 200))}, which resolves outside the release directory, so its contents could not be checked.`,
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

/** Runs one job to `done` (attested) or `failed` (not attested). Never throws. */
export async function runJob(store: JobStore, id: string, deps: JobDeps, chain: ChainDeps): Promise<void> {
  const { client, account, agentId, reviewRegistry, secrets } = chain;
  const serialTx = chain.serialTx ?? ((f) => f());
  const attempts = store.get(id)?.attempts ?? 0;
  if (attempts >= MAX_ATTEMPTS) {
    store.update(id, { status: 'failed', error: `gave up after ${attempts} attempts that did not finish` });
    return;
  }
  // counted before the run: a job that crashes the process cannot be resumed forever
  const job = store.update(id, { status: 'running', error: undefined, attempts: attempts + 1 });
  let subject = job.subject;
  const work = mkdtempSync(join(tmpdir(), 'review-job-'));
  try {
    const existing = await stage('attestation lookup', secrets, () => attestationOf(client, reviewRegistry, job.releaseHash, agentId));
    if (existing) {
      store.update(id, { status: 'done', verdict: existing.verdict, reportURI: existing.reportURI });
      return;
    }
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
    await stage('attest', secrets, () =>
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
        const r = await waitForTransactionReceipt(client, { hash });
        if (r.status !== 'success') throw new Error('attest transaction reverted');
      }),
    );
    store.update(id, { status: 'done' });
  } catch (e: any) {
    store.update(id, { status: 'failed', error: String(e?.message ?? e).slice(0, MAX_ERROR * 2) });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

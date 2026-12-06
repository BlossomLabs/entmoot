// Review jobs: a persisted store (jobs and used payments), a small runner, and the pipeline
// fetch → verify → checks → model → report → pin → attest. Any failure before the attestation fails the job
// without attesting: a Pass is only ever written for a complete report.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Account, type Address, type Client, type Hex, WaitForTransactionReceiptTimeoutError, keccak256, parseAbi } from 'viem';
import { readContract, waitForTransactionReceipt, writeContract } from 'viem/actions';
import { redact } from '../../gateway/app.ts';
import { REGISTRY_ABI } from '../../reviews/abi.ts';
import { checkCompose } from './checks/compose.ts';
import { checkManifest } from './checks/manifest.ts';
import { type Finding, type Report, type Verdict, buildReport } from './checks/report.ts';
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
  /** Attest transactions whose fetched receipt showed a revert (kept for the record). */
  revertedTxs?: Hex[];
  reportURI?: string;
  verdict?: Verdict;
  error?: string;
};

export type Attestation = { releaseHash: Hex; agentId: string; verdict: Verdict; timestamp: number; reportURI: string };

/**
 * Deterministic checks: every Task 6 check. A scanner failure throws (checkVulns), which fails the job. `signal`
 * aborts when the job's deadline passes.
 */
export type Checks = (r: Release, at: Date, signal?: AbortSignal) => Promise<Finding[]>;
export type JobDeps = {
  ipfs: IpfsOptions;
  checks: Checks;
  review: ReviewModel;
  pin: PinJson;
  /** Wall-clock limit on fetch, checks and model together (REVIEW_JOB_TIMEOUT_MS). Default 15 minutes. */
  timeoutMs?: number;
  /**
   * After a timeout, how long to wait for the aborted stages to stop before logging that one is still running. The
   * job slot stays taken until they stop either way. Default 10 s.
   */
  abortGraceMs?: number;
};

export const DEFAULT_JOB_TIMEOUT_MS = 15 * 60 * 1000;
/** The secrets scan's own deadline inside the job's (REVIEW_SECRETS_TIMEOUT_MS). */
export const DEFAULT_SECRETS_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_ABORT_GRACE_MS = 10_000;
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
  log?: (msg: string) => void;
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

/** A signal that aborts with `message` after `ms`, or when `parent` aborts (with the parent's reason). */
function deadline(ms: number, message: string, parent?: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(message)), ms);
  const onParent = () => ac.abort(parent!.reason);
  if (parent?.aborted) onParent();
  else parent?.addEventListener('abort', onParent, { once: true });
  return { signal: ac.signal, clear: () => (clearTimeout(timer), parent?.removeEventListener('abort', onParent)) };
}

/** Settles with `p`, or rejects with the signal's reason as soon as it aborts. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function defaultChecks(vuln: VulnDeps, o: { secretsTimeoutMs?: number } = {}): Checks {
  return async (r, at, signal) => {
    const ms = o.secretsTimeoutMs ?? DEFAULT_SECRETS_TIMEOUT_MS;
    const d = deadline(ms, `secrets scan timed out after ${ms} ms (REVIEW_SECRETS_TIMEOUT_MS)`, signal);
    let secrets: Finding[];
    try {
      // awaited, not raced: the scan stops at the abort and has removed its unpack directory when this returns, so
      // the job slot and work directory are only released after it (R23)
      secrets = await checkSecrets(r, { signal: d.signal });
    } finally {
      d.clear();
    }
    return [...checkManifest(r), ...checkCompose(r), ...secrets, ...(await checkVulns(r, at, vuln, signal))];
  };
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
 * Where a job stands on chain. `done`: this agent's attestation exists. `none`: no attestation and no attest tx was
 * sent. `reverted`: a fetched receipt shows the sent tx reverted and there is still no attestation. `pending`: the tx
 * was sent and no receipt was seen in time. `undecided`: the chain could not be read. Revert is decided only from a
 * receipt's status, never from error text.
 */
type ChainState = { state: 'done'; att: Attestation } | { state: 'none' | 'reverted' | 'pending' | 'undecided' };

async function chainState(chain: ChainDeps, releaseHash: Hex, tx: Hex | undefined): Promise<ChainState> {
  const { client, reviewRegistry, agentId } = chain;
  const lookup = async (): Promise<ChainState | undefined> => {
    try {
      const att = await attestationOf(client, reviewRegistry, releaseHash, agentId);
      return att ? { state: 'done', att } : undefined;
    } catch {
      return { state: 'undecided' };
    }
  };
  const first = await lookup();
  if (first) return first;
  if (!tx) return { state: 'none' };
  let receipt;
  try {
    receipt = await waitForTransactionReceipt(client, { hash: tx, timeout: chain.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof WaitForTransactionReceiptTimeoutError) return (await lookup()) ?? { state: 'pending' };
    return { state: 'undecided' };
  }
  const after = await lookup();
  if (after) return after;
  return receipt.status === 'reverted' ? { state: 'reverted' } : { state: 'pending' }; // mined but not readable yet: keep watching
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
 * The one place that decides a job with a possible attestation. Marks it done, or leaves it `running` and watched
 * (pending, or unreadable chain after a tx was sent), and returns `handled`. Otherwise no attest tx is in flight:
 * `reverted` (a receipt showed it), `none` (never sent) or `unreadable` (never sent, chain unreadable), and the
 * caller may fail the job or (re)attest. Invariant: a job with an `attestationTx` is never failed or re-attested unless a fetched receipt
 * shows that tx reverted and no attestation exists.
 */
async function settleSent(store: JobStore, id: string, chain: ChainDeps): Promise<'handled' | 'reverted' | 'none' | 'unreadable'> {
  const job = store.get(id)!;
  const s = await chainState(chain, job.releaseHash, job.attestationTx);
  if (s.state === 'done') return markDone(store, id, s.att), 'handled';
  if (s.state === 'pending' || (s.state === 'undecided' && job.attestationTx)) {
    store.update(id, { status: 'running', ...(s.state === 'undecided' ? { error: 'chain unreadable; watching for the attestation' } : {}) });
    watchAttestation(store, id, chain);
    return 'handled';
  }
  if (s.state === 'undecided') return 'unreadable'; // nothing was sent: the caller may fail the job
  if (s.state === 'reverted') {
    store.update(id, { attestationTx: undefined, revertedTxs: [...(job.revertedTxs ?? []), job.attestationTx!] });
    return 'reverted';
  }
  return 'none';
}

type ReviewOptions = { client?: Client; secrets: string[]; work: string; onSubject?: (s: Subject) => void };
type Reviewed = { subject: Subject; report: Report; at: Date };

/**
 * fetch → verify → checks → model → report for `subject`, inside one wall-clock deadline (`deps.timeoutMs`). Every
 * stage gets the deadline's signal (IPFS fetches, scanners, secrets scan, version history, model request). Past the
 * deadline `result` rejects at once; `settled` resolves only when the pipeline itself has stopped, so the caller can
 * keep its work directory and job slot until then. Nothing after the abort reaches `onSubject` or the result.
 * Pins nothing and attests nothing (also the dry run). `client` reads the version history of a subject with a package.
 */
export function startReview(subject: Subject, deps: JobDeps, o: ReviewOptions): { result: Promise<Reviewed>; settled: Promise<void>; signal: AbortSignal } {
  const ms = deps.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const d = deadline(ms, `review timed out after ${ms} ms (REVIEW_JOB_TIMEOUT_MS)`);
  const { signal } = d;
  const { secrets } = o;
  const ipfs = { ...deps.ipfs, signal };
  const pipeline = async (): Promise<Reviewed> => {
    const at = new Date();
    const dir = join(o.work, 'release');
    await stage('fetch', secrets, () => fetchRelease(subject.contenthash, dir, ipfs));
    signal.throwIfAborted();
    const release = await stage('release parse', secrets, () => loadRelease(dir));
    const findings = [...envFileFindings(release), ...(await stage('checks', secrets, () => deps.checks(release, at, signal)))];
    signal.throwIfAborted();
    if (subject.pkg && o.client) {
      // the version history is read only now, after payment (up to 258 reads)
      try {
        const h = await releaseHistory(o.client, subject.pkg, subject.contenthash, signal);
        subject = { ...subject, version: h.version ?? subject.version, previous: h.previous };
      } catch {
        subject = { ...subject, previous: undefined };
        findings.push({ check: 'model', severity: 'info', title: 'Changes since the previous version not reviewed', detail: 'The version history could not be read, so the diff was not reviewed.' });
      }
      signal.throwIfAborted();
      o.onSubject?.(subject);
    }
    const previous = subject.previous ? await previousFiles(subject.previous, ipfs) : undefined;
    if (previous && 'unavailable' in previous) {
      findings.push({ check: 'model', severity: 'info', title: 'Changes since the previous version not reviewed', detail: `The previous version${previous.version ? ` ${versionText(previous.version)}` : ''} could not be read, so the diff was not reviewed.` });
    }
    signal.throwIfAborted();
    const modelReview = await stage('model review', secrets, () => deps.review({ release, findings, previous, signal }));
    signal.throwIfAborted();
    return { subject, report: buildReport(release, findings, modelReview), at };
  };
  const run = pipeline();
  const settled = run.then(
    () => {},
    () => {},
  );
  const result = raceAbort(run, signal).finally(() => {
    // on success the deadline is over; after an abort it stays aborted for the late stages
    if (!signal.aborted) d.clear();
  });
  return { result, settled, signal };
}

/** `startReview` for a caller that only needs the result (the dry run). */
export function reviewRelease(subject: Subject, deps: JobDeps, o: ReviewOptions): Promise<Reviewed> {
  return startReview(subject, deps, o).result;
}

/** Runs one job to `done` (attested) or `failed` (not attested). Never throws. */
export async function runJob(store: JobStore, id: string, deps: JobDeps, chain: ChainDeps): Promise<void> {
  const { client, account, agentId, reviewRegistry, secrets } = chain;
  const serialTx = chain.serialTx ?? ((f) => f());
  const attempts = store.get(id)?.attempts ?? 0;
  // a resumed job may already be attested or have an attest tx in flight: decide that before anything else
  const sent = await settleSent(store, id, chain);
  if (sent === 'handled') return;
  if (sent === 'unreadable') {
    store.update(id, { status: 'failed', error: 'attestation lookup failed: chain unreadable' });
    return;
  }
  if (attempts >= MAX_ATTEMPTS) {
    store.update(id, { status: 'failed', error: `gave up after ${attempts} attempts that did not finish` });
    return;
  }
  // counted before the run: a job that crashes the process cannot be resumed forever
  const job = store.update(id, { status: 'running', error: undefined, attempts: attempts + 1 });
  const work = mkdtempSync(join(tmpdir(), 'review-job-'));
  let review: ReturnType<typeof startReview> | undefined;
  try {
    review = startReview(job.subject, deps, { client, secrets, work, onSubject: (subject) => store.update(id, { subject }) });
    const { subject, report, at } = await review.result;
    const timedOut = review.signal;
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
        // a timed-out review never attests, whatever finishes late
        timedOut.throwIfAborted();
        const hash = await writeContract(client, {
          address: reviewRegistry,
          abi: ATTEST_ABI,
          functionName: 'attest',
          args: [subject.contenthash, agentId, report.verdict === 'pass' ? 0 : 1, reportURI],
          account,
          chain: client.chain,
        });
        store.update(id, { attestationTx: hash });
        // done, or left running and watched; only a receipt showing a revert comes back here
        return settleSent(store, id, chain);
      }),
    );
    if (outcome !== 'handled') throw new Error('attest transaction reverted');
  } catch (e: any) {
    // an attest tx may have been sent: only a receipt showing a revert lets the job fail
    if (store.get(id)?.attestationTx && (await settleSent(store, id, chain)) === 'handled') return;
    store.update(id, { status: 'failed', error: String(e?.message ?? e).slice(0, MAX_ERROR * 2) });
  } finally {
    // After a timeout the aborted stages may still be running: the job slot (this promise) and the work directory
    // are held until they stop, so MAX_CONCURRENT_JOBS keeps bounding the work actually running.
    if (review?.signal.aborted) {
      const grace = deps.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), grace)));
      if ((await Promise.race([review.settled, late])) === 'late') {
        chain.log?.(`job ${id}: timed-out review still running ${grace} ms after the abort; its slot stays taken until it stops`);
        await review.settled;
      }
      clearTimeout(timer);
    }
    rmSync(work, { recursive: true, force: true });
  }
}

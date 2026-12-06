// Request a review (spec §6 screen 5): pick an approved reviewer, see its price, pay it over x402 from the
// connected wallet (USDC on Arbitrum One, EIP-3009 signed in the wallet), then follow the job until the
// attestation is mined.
//   The release is the contenthash this page's own verified resolve produced (never the URL or the index).
//   Reviewers, their endpoints and "already reviewed" come from Entmoot's index: hints only, labelled not yet
//   proven. The reviewer server's answer decides; money moves only on the wallet's signature after the user
//   confirmed the checked price (lib/x402.ts).
//   Requests are remembered per reviewer and release (lib/jobs.ts): a reload resumes polling and never pays again;
//   a paid request without a clear answer stays "maybe paid" with its nonce and is never re-signed on its own.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { type Address, type Hex, formatUnits, getAddress, isAddress, keccak256 } from 'viem';
import TrustLabel from '../components/packages/TrustLabel';
import { Verdict, reviewersQuery, reviewsQuery } from '../components/reviews/ReviewList';
import { fallbackReviewer } from '../config';
import { deployment } from '../lib/deployments';
import { type Ns, isNs } from '../lib/index-api';
import { type StoredJob, clearJob, jobKey, liveAuthorization, loadJob, maybePaid, saveJob } from '../lib/jobs';
import { type ReleaseKind, resolveRelease, versionName } from '../lib/packages';
import { type ReviewJson, type ReviewerJson, isHttpUrl, isoDay, reportHref, reviewerName } from '../lib/reviews-api';
import { WalletProvider, type WalletState, useWallet } from '../lib/wallet';
import { ARBITRUM_ONE, type Attestation, Cancelled, type JobStatus, MAX_PRICE, MaybePaid, PaymentRejected, type Price, payForReview, watchJob } from '../lib/x402';

export function meta({ params }: { params: { name?: string; version?: string } }) {
  return [{ title: `Request a review of ${params.name ?? 'a package'} ${params.version ?? ''} · Entmoot` }];
}

/** A reviewer this page can ask: approved, from the index, or pinned in the app's config. */
type Candidate = { agentId: string; name: string; endpoint?: string; payTo?: Address; owner?: Hex; source: 'index' | 'config' };
type Ready = Candidate & { endpoint: string };
type Stored = Extract<StoredJob, { state: 'maybe-paid' | 'refused' }>;

const btn =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-primary px-5 text-[15px] font-semibold text-white hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50';
const btn2 = 'inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-[#C2C2C2] bg-surface px-4 text-sm font-medium text-ink';
const usdc = (amount: bigint) => `${formatUnits(amount, 6)} USDC`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const at = (unix: string | number) => new Date(Number(unix) * 1000).toLocaleTimeString();

/** The reviewer's x402 POST /review URL from its registration: the endpoint named x402, else one ending in /review. */
export function reviewEndpoint(r: ReviewerJson): string | undefined {
  const list = (r.registration?.endpoints ?? []).filter((e) => isHttpUrl(e.url));
  const e = list.find((x) => x.name?.toLowerCase() === 'x402') ?? list.find((x) => /\/review\/?$/.test(new URL(x.url).pathname));
  return e?.url.replace(/\/+$/, '');
}

function candidates(reviewers: ReviewerJson[] | undefined): Candidate[] {
  const pinned = fallbackReviewer();
  const out: Candidate[] = (reviewers ?? [])
    .filter((r) => r.approved)
    .map((r) => {
      const isPinned = pinned?.agentId === r.agentId;
      return {
        agentId: r.agentId,
        name: reviewerName(r, r.agentId),
        endpoint: reviewEndpoint(r) ?? (isPinned ? pinned.endpoint : undefined),
        payTo: isPinned ? pinned.payTo : undefined,
        owner: r.owner,
        source: 'index' as const,
      };
    });
  if (pinned && !out.some((c) => c.agentId === pinned.agentId))
    out.push({ agentId: pinned.agentId, name: `Agent #${pinned.agentId}`, endpoint: pinned.endpoint, payTo: pinned.payTo, source: 'config' });
  return out;
}

function usdcAddress(): Address | undefined {
  try {
    return deployment().l2.usdc;
  } catch {
    return undefined;
  }
}

export default function Review() {
  return (
    <WalletProvider>
      <RequestReview />
    </WalletProvider>
  );
}

function RequestReview() {
  const params = useParams();
  const ns = params.ns;
  const name = params.name ?? '';
  const version = params.version ?? '';
  const [search] = useSearchParams();
  const kind: ReleaseKind | undefined = search.get('kind') === 'version' ? 'version' : undefined;
  let ensName: string | undefined;
  let nameError: string | undefined;
  try {
    if (!isNs(ns)) throw new Error(`unknown namespace "${ns}"`);
    ensName = versionName(ns, name, version, kind);
  } catch (e) {
    nameError = message(e);
  }

  // Same query as the Version page: the verified resolve of this release.
  const release = useQuery({
    queryKey: ['release', ns, name, version, kind] as const,
    queryFn: ({ signal }) => resolveRelease(ns as Ns, name, version, kind ? { kind, signal } : { signal }),
    enabled: ensName !== undefined,
    retry: false,
    staleTime: 60_000,
  });
  const ok = (id: string) => !!release.data?.steps.some((s) => s.id === id && s.status === 'ok');
  const verified = release.isSuccess && ok('colibri') && ok('proof');
  const contenthash = verified ? release.data.contenthash : undefined;
  const reviewers = useQuery(reviewersQuery());
  const reviews = useQuery({ ...reviewsQuery(contenthash ?? '0x'), enabled: !!contenthash });
  const list = candidates(reviewers.data);
  const [picked, setPicked] = useState<string>();
  const selected = list.find((c) => c.agentId === picked) ?? list.find((c) => c.endpoint);
  const reviewedBy = new Map((reviews.data?.reviews ?? []).map((r) => [r.agentId, r]));
  const versionPath = `/packages/${encodeURIComponent(ns ?? '')}/${encodeURIComponent(name)}/${encodeURIComponent(version)}${kind ? `?kind=${kind}` : ''}`;
  const failed = nameError !== undefined || release.isError || (release.isSuccess && !verified);

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-2.5">
        <span className="text-sm text-muted">
          <Link to="/packages">Packages</Link> / {isNs(ns) ? <Link to={`/packages/${ns}`}>{ns}</Link> : ns} / <Link to={`/packages/${ns}/${name}`}>{name}</Link> /{' '}
          <Link to={versionPath}>{version}</Link> / request a review
        </span>
        <h1 className="m-0 break-words text-[40px] font-bold leading-tight">
          Request a review of {name} {version}
        </h1>
        {ensName && <span className="break-all font-mono text-sm text-muted">{ensName}</span>}
        <div className="flex flex-wrap items-center gap-2">
          {contenthash && <TrustLabel kind="verified" />}
          {!failed && !contenthash && (
            <span role="status" className="text-sm text-muted">
              Checking the release on Ethereum…
            </span>
          )}
        </div>
      </div>

      {failed ? (
        <div role="alert" className="rounded-2xl border border-border bg-surface p-6">
          <strong>Couldn't verify this release, so a review can't be requested here.</strong>{' '}
          <span className="text-muted">{nameError ?? (release.error ? message(release.error) : 'the resolver proof did not pass')}</span>{' '}
          <Link to={versionPath}>See the verification steps</Link>
        </div>
      ) : (
        <div className="flex flex-wrap items-start gap-6">
          <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-6">
            <section aria-labelledby="pick-h" className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-6">
              <div className="flex flex-wrap items-center gap-3">
                <h2 id="pick-h" className="m-0 text-xl font-bold">
                  1. Pick a reviewer
                </h2>
                <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
              </div>
              {reviewers.isPending && list.length === 0 ? (
                <p role="status" className="m-0 text-muted">
                  Loading reviewers…
                </p>
              ) : list.length === 0 ? (
                <p className="m-0 text-muted">{reviewers.isError ? `Couldn't load reviewers: ${message(reviewers.error)}` : 'No approved reviewers yet.'}</p>
              ) : (
                <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
                  <legend className="sr-only">Reviewer</legend>
                  {list.map((c) => (
                    <ReviewerOption
                      key={c.agentId}
                      c={c}
                      checked={selected?.agentId === c.agentId}
                      onPick={() => setPicked(c.agentId)}
                      reviewed={contenthash && reviews.isSuccess ? reviewedBy.has(c.agentId) : undefined}
                    />
                  ))}
                </fieldset>
              )}
            </section>

            <section aria-labelledby="pay-h" className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-6">
              <h2 id="pay-h" className="m-0 text-xl font-bold">
                2. Pay and wait
              </h2>
              {!contenthash ? (
                <p className="m-0 text-muted">Waiting for the release check…</p>
              ) : !selected ? (
                <p className="m-0 text-muted">Pick a reviewer first.</p>
              ) : !selected.endpoint ? (
                <p className="m-0 text-muted">This reviewer lists no review endpoint in its registration.</p>
              ) : (
                <ReviewerPanel key={`${selected.agentId}:${contenthash}`} c={selected as Ready} contenthash={contenthash} hint={reviewedBy.get(selected.agentId)} />
              )}
            </section>
          </div>
          <aside className="flex min-w-0 flex-[1_1_300px] flex-col gap-3 rounded-2xl border border-border bg-surface p-6 text-sm leading-relaxed">
            <h2 className="m-0 text-lg font-bold">What you get</h2>
            <ul className="m-0 flex flex-col gap-1.5 pl-5">
              <li>A public report on IPFS, linked from the version page</li>
              <li>A verdict: good to go, or problems found</li>
              <li>If good to go from an approved reviewer: bug hunters are paid for anything the reviewer missed</li>
            </ul>
            <p className="m-0 text-muted">Anyone can request a review of any release. A review is the reviewer's opinion; it doesn't change what the name resolves to.</p>
            <Link to="/bounty">What the bounty covers</Link>
          </aside>
        </div>
      )}
    </div>
  );
}

function ReviewerOption({ c, checked, onPick, reviewed }: { c: Candidate; checked: boolean; onPick: () => void; reviewed?: boolean }) {
  return (
    <label className={`flex cursor-pointer flex-wrap items-center gap-3 rounded-xl border p-4 ${checked ? 'border-primary' : 'border-border'} ${c.endpoint ? '' : 'opacity-60'}`}>
      <input type="radio" name="reviewer" checked={checked} onChange={onPick} disabled={!c.endpoint} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <strong className="break-words">{c.name}</strong>
        <span className="text-[13px] text-muted">
          ERC-8004 agent #{c.agentId}
          {c.source === 'index' ? ' · approved by the bounty pool' : " · set in this app's configuration; approval not known"}
          {reviewed !== undefined && ` · already reviewed this release: ${reviewed ? 'yes' : 'no'}`}
        </span>
        {c.endpoint && <span className="break-all font-mono text-xs text-muted">{c.endpoint}</span>}
      </span>
    </label>
  );
}

type Phase =
  | { k: 'idle' }
  | { k: 'asking' }
  | { k: 'confirm'; price: Price; earlier?: Stored }
  | { k: 'signing' }
  | { k: 'sending' }
  | { k: 'attested'; attestation: Attestation }
  | { k: 'job'; jobId: string; endpoint: string; paid: boolean; transaction?: Hex; last?: JobStatus }
  | { k: 'stored'; job: Stored }
  | { k: 'error'; message: string };

function initial(agentId: string, contenthash: Hex): Phase {
  const s = loadJob(agentId, contenthash);
  if (!s) return { k: 'idle' };
  if (s.state === 'job') return { k: 'job', jobId: s.jobId, endpoint: s.endpoint, paid: s.paid, transaction: s.transaction, last: s.last };
  return { k: 'stored', job: s };
}

function ReviewerPanel({ c, contenthash, hint }: { c: Ready; contenthash: Hex; hint?: ReviewJson }) {
  const w = useWallet();
  const [phase, setPhase] = useState<Phase>(() => initial(c.agentId, contenthash));
  const answer = useRef<(ok: boolean) => void>(undefined);
  /** A request is running (asking, confirming, signing or sending): a second click does nothing. */
  const busy = useRef(false);
  const releaseHash = keccak256(contenthash);

  // Another tab may pay or poll for the same reviewer and release: follow what it stores unless a request runs here.
  useEffect(() => {
    const key = jobKey(c.agentId, contenthash);
    const onStorage = (e: StorageEvent) => {
      if ((e.key === key || e.key === null) && !busy.current) setPhase(initial(c.agentId, contenthash));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [c.agentId, contenthash]);

  async function request() {
    if (busy.current) return;
    const token = usdcAddress();
    if (!token) return setPhase({ k: 'error', message: "This build has no USDC address for Arbitrum One, so it can't pay." });
    busy.current = true;
    // From storage, not from this render: another tab, or an error since, may have left a signed payment behind.
    const stored = loadJob(c.agentId, contenthash);
    const pending = stored && stored.state !== 'job' ? stored : undefined;
    const earlier = liveAuthorization(stored);
    setPhase({ k: 'asking' });
    try {
      const r = await payForReview(c.endpoint, { contenthash }, w.wallet, {
        policy: { usdc: token, maxAmount: MAX_PRICE, ...(c.payTo ? { payTo: c.payTo } : {}) },
        confirm: (price) =>
          new Promise<boolean>((resolve) => {
            answer.current = resolve;
            setPhase({ k: 'confirm', price, earlier });
          }),
        onSigned: (a) => {
          // remembered before it leaves the browser: a reload shows it instead of paying again
          saveJob(c.agentId, contenthash, maybePaid(c.endpoint, a));
          setPhase({ k: 'sending' });
        },
      });
      if (r.kind === 'attested') {
        clearJob(c.agentId, contenthash);
        setPhase({ k: 'attested', attestation: r.attestation });
      } else {
        const tx = r.transaction ? { transaction: r.transaction } : {};
        saveJob(c.agentId, contenthash, { v: 1, state: 'job', endpoint: c.endpoint, jobId: r.jobId, paid: r.paid, ...tx });
        setPhase({ k: 'job', jobId: r.jobId, endpoint: c.endpoint, paid: r.paid, ...tx });
      }
    } catch (e) {
      if (e instanceof MaybePaid) {
        const job = maybePaid(c.endpoint, e.authorization, { status: e.status, transaction: e.transaction }) as Stored;
        saveJob(c.agentId, contenthash, job);
        setPhase({ k: 'stored', job });
      } else if (e instanceof PaymentRejected) {
        const job: Stored = { v: 1, state: 'refused', endpoint: c.endpoint, nonce: e.authorization.nonce, validBefore: e.authorization.validBefore, reason: e.message };
        saveJob(c.agentId, contenthash, job);
        setPhase({ k: 'stored', job });
      } else if (e instanceof Cancelled) {
        setPhase(pending ? { k: 'stored', job: pending } : { k: 'idle' });
      } else {
        setPhase({ k: 'error', message: message(e) });
      }
    } finally {
      answer.current = undefined;
      busy.current = false;
    }
  }

  // Follow a job, resumed from storage or just started. Polling never pays.
  const [pollAttempt, setPollAttempt] = useState(0);
  const [pollError, setPollError] = useState<string>();
  const job = phase.k === 'job' ? phase : undefined;
  const finished = job?.last?.status === 'done' || job?.last?.status === 'failed';
  useEffect(() => {
    if (!job || finished) return;
    const { jobId, endpoint, paid, transaction } = job;
    const tx = transaction ? { transaction } : {};
    const ctl = new AbortController();
    setPollError(undefined);
    (async () => {
      try {
        for await (const s of watchJob(endpoint, jobId, { signal: ctl.signal, releaseHash })) {
          saveJob(c.agentId, contenthash, { v: 1, state: 'job', endpoint, jobId, paid, ...tx, last: s });
          setPhase({ k: 'job', jobId, endpoint, paid, ...tx, last: s });
        }
      } catch (e) {
        if (!ctl.signal.aborted) setPollError(message(e));
      }
    })();
    return () => ctl.abort();
    // keyed on the job, not on each status it yields
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.jobId, job?.endpoint, pollAttempt]);

  if (phase.k === 'idle' && hint)
    return (
      <div className="flex flex-col gap-2">
        <strong className="text-lg">Already reviewed — free</strong>
        <span className="flex flex-wrap items-center gap-2 text-sm">
          <Verdict verdict={hint.verdict} />
          <span className="text-muted">Attested {isoDay(hint.timestamp)}</span>
          {reportHref(hint.reportURI) && (
            <a href={reportHref(hint.reportURI)} target="_blank" rel="noopener noreferrer nofollow">
              Read report
            </a>
          )}
          <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
        </span>
        <p className="m-0 text-sm text-muted">This reviewer already attested this release. There is nothing to pay.</p>
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <Steps phase={phase} />
      {phase.k === 'idle' && (
        <div className="flex flex-col gap-2">
          <button type="button" className={`${btn} self-start`} onClick={request}>
            Request a review
          </button>
          <p className="m-0 text-sm text-muted">
            The reviewer names its price first. Nothing is charged if it already reviewed this release or is reviewing it now.
          </p>
        </div>
      )}
      {(phase.k === 'asking' || phase.k === 'signing' || phase.k === 'sending') && (
        <p role="status" className="m-0 text-muted">
          {phase.k === 'asking' ? 'Asking the reviewer…' : phase.k === 'signing' ? 'Waiting for your wallet…' : 'Sending the signed payment…'}
        </p>
      )}
      {phase.k === 'confirm' && (
        <Confirm
          phase={phase}
          c={c}
          w={w}
          answer={(yes) => {
            // after the click nothing on this panel can be clicked again until the wallet answers
            if (yes) setPhase({ k: 'signing' });
            answer.current?.(yes);
          }}
        />
      )}
      {phase.k === 'error' && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="m-0 text-[#B42318] dark:text-[#FF9C94]">
            {phase.message}
          </p>
          <button type="button" className={btn2} onClick={request}>
            Try again
          </button>
        </div>
      )}
      {phase.k === 'attested' && (
        <div className="flex flex-col gap-2">
          <strong className="text-lg">Already reviewed — free</strong>
          <span className="flex flex-wrap items-center gap-2 text-sm">
            <Verdict verdict={phase.attestation.verdict} />
            {phase.attestation.timestamp > 0 && <span className="text-muted">Attested {isoDay(phase.attestation.timestamp)}</span>}
            {reportHref(phase.attestation.reportURI) && (
              <a href={reportHref(phase.attestation.reportURI)} target="_blank" rel="noopener noreferrer nofollow">
                Read report
              </a>
            )}
            <TrustLabel kind="not-yet-proven">From the reviewer</TrustLabel>
          </span>
          <p className="m-0 text-sm text-muted">The reviewer says it already attested this release. Nothing was charged.</p>
        </div>
      )}
      {phase.k === 'job' && <JobView phase={phase} pollError={pollError} retry={() => setPollAttempt((n) => n + 1)} />}
      {phase.k === 'stored' && <StoredView job={phase.job} retry={request} />}
    </div>
  );
}

function Steps({ phase }: { phase: Phase }) {
  const step = phase.k === 'job' ? (phase.last?.status === 'done' ? 3 : 2) : phase.k === 'attested' ? 3 : 1;
  const items = [
    ['Pay on Arbitrum', 'Your wallet signs an x402 payment in USDC to the reviewer agent.'],
    [
      'The agent reviews the release',
      'It fetches the files from IPFS, checks them against their address, then checks the manifest, compose file, setup wizard, secrets and known vulnerabilities. Usually a few minutes.',
    ],
    ['Attestation on Arbitrum', 'The verdict and the report link are recorded in the review registry.'],
  ];
  return (
    <ol className="m-0 flex list-none flex-col gap-3 p-0">
      {items.map(([title, body], i) => (
        <li key={title} className={`flex gap-3 ${i + 1 <= step ? '' : 'opacity-60'}`} aria-current={i + 1 === step ? 'step' : undefined}>
          <span
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${i + 1 <= step ? 'bg-primary text-white' : 'bg-[#E6E6E6] text-navy'}`}
          >
            {i + 1}
          </span>
          <span className="flex flex-col">
            <strong className="text-[15px]">{title}</strong>
            <span className="text-sm text-muted">{body}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function WalletBox({ w }: { w: WalletState }) {
  if (w.status === 'connected' && w.address)
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          Wallet <code className="font-mono">{short(w.address)}</code>
          {w.chainId === ARBITRUM_ONE ? ' on Arbitrum One' : ' on another network'}
        </span>
        {w.chainId !== ARBITRUM_ONE && (
          <button type="button" className={btn2} onClick={() => w.wallet.switchChain(ARBITRUM_ONE).catch(() => {})}>
            Switch to Arbitrum One
          </button>
        )}
        <button type="button" className={btn2} onClick={w.disconnect}>
          Disconnect
        </button>
      </div>
    );
  return (
    <div className="flex flex-col gap-2 text-sm">
      <span className="flex flex-wrap items-center gap-2">
        {w.connectors.length === 0 && <span className="text-muted">No wallet found in this browser.</span>}
        {w.connectors.map((x) => (
          <button key={x.id} type="button" className={btn2} onClick={() => w.connect(x.id)} disabled={w.status === 'connecting'}>
            Connect {x.name}
          </button>
        ))}
      </span>
      {w.connectError && <span className="text-[#B42318] dark:text-[#FF9C94]">{w.connectError}</span>}
    </div>
  );
}

function Confirm({ phase, c, w, answer }: { phase: Extract<Phase, { k: 'confirm' }>; c: Ready; w: WalletState; answer: (yes: boolean) => void }) {
  const { price, earlier } = phase;
  const ownerIsPayee = !!c.owner && isAddress(c.owner) && getAddress(c.owner) === price.payTo;
  const connected = w.status === 'connected' && !!w.address;
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-primary p-4">
      <strong className="text-lg">Pay {usdc(price.amount)} on Arbitrum One</strong>
      {earlier && (
        <p className="m-0 rounded-lg bg-[#FFF6DE] p-3 text-sm text-[#002C41]">
          Your earlier signed payment (nonce <code className="break-all font-mono">{earlier.nonce}</code>
          {earlier.state === 'refused' ? ', refused by the reviewer' : ''}) may still settle until {at(earlier.validBefore)}. Paying again could charge you
          twice; waiting until then is safer.
        </p>
      )}
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted">To</dt>
        <dd className="m-0 break-all">
          <code className="font-mono">{price.payTo}</code>
          {c.payTo ? " (the reviewer's configured payee)" : ownerIsPayee ? " (the agent's ERC-8004 owner, per Entmoot's index)" : ''}
        </dd>
        <dt className="text-muted">Asset</dt>
        <dd className="m-0">USDC, as an EIP-3009 authorization signed in your wallet</dd>
        <dt className="text-muted">Valid for</dt>
        <dd className="m-0">{Math.ceil(price.maxTimeoutSeconds / 60)} min after signing</dd>
      </dl>
      <p className="m-0 text-xs text-muted">This app signs at most {usdc(MAX_PRICE)} for one review, and only after you click below.</p>
      <WalletBox w={w} />
      <div className="flex flex-wrap gap-3">
        <button type="button" className={btn} onClick={() => answer(true)} disabled={!connected}>
          Sign and pay {usdc(price.amount)}
        </button>
        <button type="button" className={btn2} onClick={() => answer(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function JobView({ phase, pollError, retry }: { phase: Extract<Phase, { k: 'job' }>; pollError?: string; retry: () => void }) {
  const s = phase.last;
  const report = s?.reportURI ? reportHref(s.reportURI) : undefined;
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-[#F3F8FD] p-4 text-navy dark:bg-[#0E2433] dark:text-[#E6F2FA]">
      {s?.status === 'done' ? (
        <span className="flex flex-wrap items-center gap-2">
          <strong>Attested</strong>
          {s.verdict && <Verdict verdict={s.verdict} />}
          <TrustLabel kind="not-yet-proven">From the reviewer</TrustLabel>
        </span>
      ) : s?.status === 'failed' ? (
        <strong>The review failed{s.error ? `: ${s.error}` : ''}</strong>
      ) : (
        <strong role="status">{s?.status === 'queued' ? 'Queued: the reviewer starts shortly…' : 'Reviewing…'}</strong>
      )}
      <span className="text-xs">
        Job <code className="font-mono">{phase.jobId}</code>
        {phase.paid ? ' · paid' : ''}
        {phase.transaction && (
          <>
            {' · '}
            <a href={`https://arbiscan.io/tx/${phase.transaction}`} target="_blank" rel="noopener noreferrer">
              Payment transaction
            </a>
          </>
        )}
      </span>
      {s?.status === 'done' && (
        <span className="flex flex-wrap gap-3 text-sm">
          {s.attestationTx && (
            <a href={`https://arbiscan.io/tx/${s.attestationTx}`} target="_blank" rel="noopener noreferrer">
              View the attestation on Arbiscan
            </a>
          )}
          {report && (
            <a href={report} target="_blank" rel="noopener noreferrer nofollow">
              Read report
            </a>
          )}
        </span>
      )}
      {s?.status === 'failed' && phase.paid && <span className="text-sm">The reviewer keeps the payment record; ask its operator for a refund.</span>}
      {pollError && (
        <span className="flex flex-wrap items-center gap-3 text-sm">
          <span role="alert">Couldn't reach the reviewer: {pollError}</span>
          <button type="button" className={btn2} onClick={retry}>
            Try again
          </button>
        </span>
      )}
    </div>
  );
}

function StoredView({ job, retry }: { job: Stored; retry: () => void }) {
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-[#FFF6DE] p-4 text-sm text-[#002C41]">
      {job.state === 'maybe-paid' ? (
        <>
          <strong>Your payment may have gone through.</strong>
          <span>
            The reviewer did not confirm the paid request{job.status ? ` (HTTP ${job.status})` : ''}. Your signed authorization can be used until {at(job.validBefore)}.
            Checking again asks the reviewer without paying.
          </span>
        </>
      ) : (
        <>
          <strong>The reviewer refused your signed payment.</strong>
          <span>
            {job.reason}. An honest reviewer moves nothing after refusing,{' '}
            {liveAuthorization(job)
              ? `but your signed authorization can still be used until ${at(job.validBefore)}.`
              : `and your signed authorization expired at ${at(job.validBefore)}, so it can no longer be used.`}
          </span>
        </>
      )}
      <span>
        Authorization nonce: <code className="break-all font-mono">{job.nonce}</code>
      </span>
      {job.state === 'maybe-paid' && job.transaction && (
        <a href={`https://arbiscan.io/tx/${job.transaction}`} target="_blank" rel="noopener noreferrer">
          Settlement transaction
        </a>
      )}
      <button type="button" className={`${btn2} self-start`} onClick={retry}>
        {job.state === 'maybe-paid' ? 'Check again' : 'Request again'}
      </button>
    </div>
  );
}

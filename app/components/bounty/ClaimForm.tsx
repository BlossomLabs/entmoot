// File a bounty claim (spec §6 screen 7): pick a release (namespace, then package, then version), resolve it
// verified, hash the report in the browser, then send BountyPool.claim(releaseHash, evidenceHash) from the
// connected wallet on Arbitrum One.
//   releaseHash = keccak256(contenthash) of this form's own verified resolve: never the URL or the index.
//   The report never leaves the browser: only keccak256 of its bytes goes on-chain; the hunter sends the report
//   itself privately to the `security-contact` record of dappnode.blossomlabs.eth, read verified through Colibri.
//   Coverage from Entmoot's index is a hint (labelled not yet proven); the contract decides, so the claim is
//   simulated before it is sent and a revert is shown instead of sending.
//   The contract takes only the release and the report hash: severity and the reviewers who missed the bug are
//   chosen by the pool owner when accepting, so here they are read-only context.
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { type Address, type Hex, BaseError, ContractFunctionRevertedError, keccak256 } from 'viem';
import { deployment } from '../../lib/deployments';
import { NAMESPACES, type Ns, fetchPackage, fetchPackages, isNs } from '../../lib/index-api';
import { type ReleaseKind, readRootText, resolveRelease, versionName } from '../../lib/packages';
import { isoDay, reviewerName, vettedReviews } from '../../lib/reviews-api';
import { type WalletState, useWallet } from '../../lib/wallet';
import { ARBITRUM_ONE } from '../../lib/x402';
import TrustLabel from '../packages/TrustLabel';
import { reviewersQuery, reviewsQuery } from '../reviews/ReviewList';

/** Largest report file hashed in the browser. */
export const MAX_REPORT_BYTES = 10 * 1024 * 1024;

const btn =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-primary px-5 text-[15px] font-semibold text-white hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50';
const btn2 = 'inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-[#C2C2C2] bg-surface px-4 text-sm font-medium text-ink';
const field = 'min-h-11 rounded-lg border border-[#C2C2C2] bg-surface px-3.5 text-[15px] text-ink';
const errorText = 'm-0 text-[#B42318] dark:text-[#FF9C94]';
const message = (e: unknown) => (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** A safe link for a security contact: mailto: or https: as is, a bare email address as mailto:; otherwise none. */
export function contactLink(v: string): string | undefined {
  const s = v.trim();
  if (EMAIL.test(s)) return `mailto:${s}`;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:') return u.href;
    if (u.protocol === 'mailto:' && EMAIL.test(decodeURIComponent(u.pathname))) return s;
  } catch {
    // not a URL: plain text
  }
  return undefined;
}

/** Why the pool would refuse (or the wallet did not send) a claim, in words. */
export function claimRevertReason(e: unknown): string {
  const reverted = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : undefined;
  if (reverted instanceof ContractFunctionRevertedError) {
    const name = reverted.data?.errorName;
    if (name === 'NotCovered')
      return "Not covered: no approved reviewer's good-to-go review of this release is covered now, so the pool refuses the claim (NotCovered).";
    if (name === 'EmptyEvidence') return 'The report hash is empty (EmptyEvidence).';
    if (name) return `The pool refuses the claim: ${name}.`;
    if (reverted.reason) return `The pool refuses the claim: ${reverted.reason}`;
    return `The pool refuses the claim: ${reverted.shortMessage}`;
  }
  return message(e);
}

function poolAddress(): Address | undefined {
  try {
    return deployment().l2.bountyPool;
  } catch {
    return undefined;
  }
}

type Selected = { ns: Ns; name: string; version: string; kind?: ReleaseKind };
type Report = { source: 'text' | 'file'; name?: string; hash?: Hex; error?: string; reading?: boolean };
type Phase = { k: 'idle' } | { k: 'simulating' } | { k: 'wallet' } | { k: 'sent'; tx: Hex } | { k: 'error'; message: string };

function fromSearch(search: URLSearchParams): Selected | undefined {
  const ns = search.get('ns');
  const name = search.get('name');
  const version = search.get('version');
  const kind: ReleaseKind | undefined = search.get('kind') === 'version' ? 'version' : undefined;
  if (!isNs(ns) || !name || !version) return undefined;
  try {
    versionName(ns, name, version, kind);
  } catch {
    return undefined;
  }
  return { ns, name, version, ...(kind ? { kind } : {}) };
}

export default function ClaimForm({ onRelease }: { onRelease?: (contenthash: Hex | undefined) => void }) {
  const [search] = useSearchParams();
  const initial = fromSearch(search);
  const [selected, setSelected] = useState<Selected | undefined>(initial);

  const release = useQuery({
    queryKey: ['release', selected?.ns, selected?.name, selected?.version, selected?.kind] as const,
    queryFn: ({ signal }) => resolveRelease(selected!.ns, selected!.name, selected!.version, selected!.kind ? { kind: selected!.kind, signal } : { signal }),
    enabled: !!selected,
    retry: false,
    staleTime: 60_000,
  });
  const ok = (id: string) => !!release.data?.steps.some((s) => s.id === id && s.status === 'ok');
  const verified = release.isSuccess && ok('colibri') && ok('proof');
  const contenthash = selected && verified ? release.data.contenthash : undefined;
  const ensName = selected ? versionName(selected.ns, selected.name, selected.version, selected.kind) : undefined;

  useEffect(() => onRelease?.(contenthash), [contenthash, onRelease]);

  return (
    <section aria-labelledby="claim-h" className="flex flex-col gap-5 rounded-2xl border border-border bg-surface p-6">
      <h2 id="claim-h" className="m-0 text-xl font-bold">
        Report a bug
      </h2>
      <SecurityContact />
      <p className="m-0 text-[15px] leading-relaxed">
        File the claim here. Only a hash of your report goes on-chain, so the bug stays private until it's patched; the hash proves when you
        reported it.
      </p>

      <ReleasePicker initial={initial} onPick={setSelected} />

      {selected && (
        <div className="flex flex-col gap-2">
          <span className="flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-sm">{ensName}</span>
            {contenthash && <TrustLabel kind="verified" />}
          </span>
          {release.isPending && (
            <p role="status" className="m-0 text-sm text-muted">
              Checking the release on Ethereum…
            </p>
          )}
          {(release.isError || (release.isSuccess && !verified)) && (
            <p role="alert" className={errorText}>
              Couldn't verify this release, so a claim can't be filed here: {release.error ? message(release.error) : 'the resolver proof did not pass'}
            </p>
          )}
          {contenthash && (
            <span className="text-xs text-muted">
              Contenthash <code className="break-all font-mono">{contenthash}</code>
            </span>
          )}
        </div>
      )}

      {contenthash && <ClaimPanel key={contenthash} contenthash={contenthash} />}
    </section>
  );
}

function ReleasePicker({ initial, onPick }: { initial?: Selected; onPick: (s: Selected) => void }) {
  const [ns, setNs] = useState<Ns>(initial?.ns ?? 'dnp');
  const [name, setName] = useState(initial?.name ?? '');
  const [version, setVersion] = useState(initial?.version ?? '');
  const [error, setError] = useState<string>();
  // the index only suggests names and versions; whatever is picked is resolved verified
  const packages = useQuery({ queryKey: ['index', 'packages', ns] as const, queryFn: ({ signal }) => fetchPackages(ns, signal), staleTime: 60_000 });
  const known = !!packages.data?.some((p) => p.name === name);
  const detail = useQuery({
    queryKey: ['index', 'package', ns, name] as const,
    queryFn: ({ signal }) => fetchPackage(ns, name, signal),
    enabled: known,
    staleTime: 60_000,
  });
  const versions = detail.data?.versionsList ?? [];

  function submit(e: FormEvent) {
    e.preventDefault();
    // a version the index lists is a version (e.g. 1.0.0-rc.1); anything else follows versionName's inference
    const kind: ReleaseKind | undefined = versions.some((v) => v.version === version) ? 'version' : undefined;
    try {
      versionName(ns, name, version, kind);
    } catch (x) {
      return setError(message(x));
    }
    setError(undefined);
    onPick({ ns, name, version, ...(kind ? { kind } : {}) });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <fieldset className="m-0 flex flex-wrap items-end gap-3 border-0 p-0">
        <legend className="mb-2 text-sm font-semibold">Release</legend>
        <label className="flex flex-col gap-1 text-sm">
          Namespace
          <select className={field} value={ns} onChange={(e) => setNs(e.target.value as Ns)}>
            {NAMESPACES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
          Package
          <input className={field} value={name} onChange={(e) => setName(e.target.value.trim())} list="claim-packages" autoComplete="off" spellCheck={false} />
        </label>
        <datalist id="claim-packages">
          {packages.data?.map((p) => (
            <option key={p.name} value={p.name} />
          ))}
        </datalist>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
          Version or tag
          <input className={field} value={version} onChange={(e) => setVersion(e.target.value.trim())} list="claim-versions" autoComplete="off" spellCheck={false} />
        </label>
        <datalist id="claim-versions">
          {versions.map((v) => (
            <option key={v.version} value={v.version} />
          ))}
        </datalist>
        <button type="submit" className={btn2}>
          Check release
        </button>
      </fieldset>
      {error && (
        <p role="alert" className={errorText}>
          {error}
        </p>
      )}
    </form>
  );
}

function SecurityContact() {
  const contact = useQuery({
    queryKey: ['root-text', 'security-contact'] as const,
    queryFn: ({ signal }) => readRootText('security-contact', { signal }),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const href = contact.data ? contactLink(contact.data) : undefined;
  return (
    <div className="flex flex-col gap-1.5 rounded-xl bg-[#F3F8FD] p-4 text-[15px] text-navy dark:bg-[#0E2433] dark:text-[#E6F2FA]">
      <span>Write your full report and send it privately to the security contact:</span>
      {contact.isPending ? (
        <span role="status" className="text-sm">
          Reading the security contact on Ethereum…
        </span>
      ) : contact.isError ? (
        <span role="alert" className="text-sm">
          Couldn't verify the security contact: {message(contact.error)}
        </span>
      ) : contact.data ? (
        <span className="flex flex-wrap items-center gap-2">
          {href ? (
            <a href={href} target={href.startsWith('https:') ? '_blank' : undefined} rel="noopener noreferrer nofollow" className="break-all font-semibold">
              {href.startsWith('mailto:') ? decodeURIComponent(href.slice('mailto:'.length)) : contact.data}
            </a>
          ) : (
            <span className="break-all font-semibold">{contact.data}</span>
          )}
          <TrustLabel kind="verified" />
        </span>
      ) : (
        <span className="text-sm">
          No security contact is set. <TrustLabel kind="verified" />
        </span>
      )}
      <span className="text-xs">
        The <code className="font-mono">security-contact</code> text record of <code className="font-mono">dappnode.blossomlabs.eth</code>, read on Ethereum
        through the Colibri light client.
      </span>
    </div>
  );
}

function ClaimPanel({ contenthash }: { contenthash: Hex }) {
  const w = useWallet();
  const pool = poolAddress();
  const releaseHash = keccak256(contenthash);
  const reviews = useQuery(reviewsQuery(contenthash));
  const reviewers = useQuery(reviewersQuery());
  const [text, setText] = useState('');
  const [report, setReport] = useState<Report>({ source: 'text' });
  const [phase, setPhase] = useState<Phase>({ k: 'idle' });
  const busy = useRef(false);
  const reading = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const coveredReviews = reviews.data ? vettedReviews(reviews.data).filter((r) => r.covered) : [];
  /** The index answered and says no review is covered: a hint, but the claim would revert, so submit is off. */
  const notCovered = reviews.isSuccess && !reviews.data.pending && coveredReviews.length === 0;
  const coveredUntil = coveredReviews.reduce<number | undefined>((m, r) => (r.coveredUntil && (!m || r.coveredUntil > m) ? r.coveredUntil : m), undefined);
  const names = coveredReviews.map((r) => reviewerName(reviewers.data?.find((x) => x.agentId === r.agentId), r.agentId));

  const evidenceHash = report.hash;
  const connected = w.status === 'connected' && !!w.address;
  const onArbitrum = connected && w.chainId === ARBITRUM_ONE;
  const working = phase.k === 'simulating' || phase.k === 'wallet';
  const canFile = !!pool && !!evidenceHash && onArbitrum && !notCovered && !working && phase.k !== 'sent';

  function onText(v: string) {
    setText(v);
    reading.current++;
    if (fileInput.current) fileInput.current.value = '';
    setReport(v.length ? { source: 'text', hash: keccak256(new TextEncoder().encode(v)) } : { source: 'text' });
    if (phase.k === 'error') setPhase({ k: 'idle' });
  }

  async function onFile(file: File | undefined) {
    const n = ++reading.current;
    if (phase.k === 'error') setPhase({ k: 'idle' });
    if (!file) return setReport({ source: 'text', ...(text ? { hash: keccak256(new TextEncoder().encode(text)) } : {}) });
    if (file.size > MAX_REPORT_BYTES) return setReport({ source: 'file', name: file.name, error: `${file.name} is larger than 10 MB. Hash a smaller file, or a summary.` });
    setReport({ source: 'file', name: file.name, reading: true });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (n === reading.current) setReport({ source: 'file', name: file.name, hash: keccak256(bytes) });
    } catch (e) {
      if (n === reading.current) setReport({ source: 'file', name: file.name, error: `Couldn't read ${file.name}: ${message(e)}` });
    }
  }

  async function file() {
    if (busy.current || !canFile || !pool || !evidenceHash) return;
    // read live, not from this render: never simulate or send off Arbitrum One
    if (w.wallet.account().chainId !== ARBITRUM_ONE) return;
    busy.current = true;
    const args = { pool, releaseHash, evidenceHash };
    try {
      setPhase({ k: 'simulating' });
      await w.claim.simulate(args);
      setPhase({ k: 'wallet' });
      const tx = await w.claim.send(args);
      setPhase({ k: 'sent', tx });
    } catch (e) {
      setPhase({ k: 'error', message: claimRevertReason(e) });
    } finally {
      busy.current = false;
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5 text-sm">
        <span className="flex flex-wrap items-center gap-2">
          <strong>Coverage</strong>
          <TrustLabel kind="not-yet-proven">From Entmoot's index</TrustLabel>
        </span>
        {reviews.isPending ? (
          <span role="status" className="text-muted">
            Checking coverage in Entmoot's index…
          </span>
        ) : reviews.isError ? (
          <span className="text-muted">Couldn't read coverage from Entmoot's index ({message(reviews.error)}). The pool decides when you file.</span>
        ) : reviews.data.pending ? (
          <span className="text-muted">Entmoot's index hasn't read this release's reviews yet. The pool decides when you file.</span>
        ) : notCovered ? (
          <strong className={errorText}>Not covered — a claim would revert</strong>
        ) : (
          <span>
            {coveredUntil ? `Covered until ${isoDay(coveredUntil)}` : 'Covered'} · reviewed by {names.join(', ')}
            {reviews.data.openClaims ? ` · ${reviews.data.openClaims} open claim${reviews.data.openClaims === 1 ? '' : 's'}` : ''}
          </span>
        )}
        <span className="text-muted">
          Severity (critical, high or medium) and which of these reviewers missed the bug are decided by the pool owner when accepting a claim; you
          file only the release and your report's hash.
        </span>
      </div>

      <div className="flex flex-col gap-2">
        <label className="flex flex-col gap-1 text-sm font-semibold">
          Your report
          <textarea
            className={`${field} min-h-32 py-2 font-normal`}
            value={text}
            onChange={(e) => onText(e.target.value)}
            spellCheck={false}
            disabled={working || phase.k === 'sent'}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-semibold">
          Or a report file
          <input ref={fileInput} type="file" className="text-sm font-normal" onChange={(e) => onFile(e.target.files?.[0])} disabled={working || phase.k === 'sent'} />
        </label>
        <div aria-live="polite" className="flex flex-col gap-1 text-sm">
          {report.error ? (
            <span role="alert" className={errorText}>
              {report.error}
            </span>
          ) : report.reading ? (
            <span role="status" className="text-muted">
              Hashing {report.name}…
            </span>
          ) : report.hash ? (
            <>
              <span className="text-muted">
                {report.source === 'file' ? `${report.name} · ` : 'The exact text above (UTF-8) · '}hashed in your browser, never uploaded
              </span>
              <code className="break-all font-mono text-xs">{report.hash}</code>
            </>
          ) : (
            <span className="text-muted">Write the report or pick its file. It is hashed in your browser and never uploaded.</span>
          )}
        </div>
      </div>

      <WalletBox w={w} />
      {!pool && <p className={errorText}>This build has no bounty pool address, so it can't file claims.</p>}
      <div className="flex flex-col gap-2">
        <button type="button" className={`${btn} self-start`} onClick={file} disabled={!canFile}>
          File claim on Arbitrum
        </button>
        <span className="text-sm text-muted">No deposit. You'll be paid to this wallet if the claim is accepted.</span>
      </div>
      {phase.k === 'simulating' && (
        <p role="status" className="m-0 text-muted">
          Checking the claim with the pool…
        </p>
      )}
      {phase.k === 'wallet' && (
        <p role="status" className="m-0 text-muted">
          Waiting for your wallet…
        </p>
      )}
      {phase.k === 'error' && (
        <p role="alert" className={errorText}>
          {phase.message}
        </p>
      )}
      {phase.k === 'sent' && (
        <div role="status" className="flex flex-col gap-1 rounded-xl bg-[#E3F6EC] p-4 text-sm text-[#0B5A33] dark:bg-[#0B3D24] dark:text-[#B7EFCF]">
          <strong>Claim sent.</strong>
          <a href={`https://arbiscan.io/tx/${phase.tx}`} target="_blank" rel="noopener noreferrer">
            View the transaction on Arbiscan
          </a>
          <span>Entmoot's index lists it after its next refresh. Send your report to the security contact if you haven't yet.</span>
          <button
            type="button"
            className={`${btn2} self-start`}
            onClick={() => {
              onText('');
              setPhase({ k: 'idle' });
            }}
          >
            File another claim
          </button>
        </div>
      )}
    </div>
  );
}

function WalletBox({ w }: { w: WalletState }) {
  if (w.status === 'connected' && w.address)
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          Wallet <code className="font-mono">{short(w.address)}</code>
          {w.chainId === ARBITRUM_ONE ? ' on Arbitrum One' : ' on another network: claims are filed on Arbitrum One'}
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
      {w.connectError && <span className={errorText}>{w.connectError}</span>}
    </div>
  );
}

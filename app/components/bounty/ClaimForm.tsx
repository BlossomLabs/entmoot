// File a bounty claim (spec §6 screen 7): pick a release (namespace, then package, then version), resolve it
// verified, hash the report in the browser, then send BountyPool.claim(releaseHash, evidenceHash) from the
// connected wallet on Arbitrum One.
//   releaseHash = keccak256(contenthash) of this form's own verified resolve: never the URL or the index.
//   evidenceHash = keccak256(abi.encode(claimant, salt, keccak256(report))) (ruling R17, reviews/evidence.ts):
//   bound to the connected account at send time and a fresh random salt per report, so a copied hash or report
//   can't be claimed by someone else. The report and salt never leave the browser except as a local download (the
//   claim receipt); the hunter files on-chain first, then sends report and receipt privately to the
//   `security-contact` record of dappnode.blossomlabs.eth, read verified through Colibri.
//   Coverage from Entmoot's index is a hint (labelled not yet proven); the contract decides, so the claim is
//   simulated before it is sent and a revert is shown instead of sending.
//   The contract takes only the release and the report hash: severity and the reviewers who missed the bug are
//   chosen by the pool owner when accepting, so here they are read-only context.
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { type Address, type Hex, BaseError, ContractFunctionRevertedError, keccak256 } from 'viem';
import { deployment } from '../../lib/deployments';
import { NAMESPACES, type Ns, isNs } from '../../lib/index-api';
import { type ReleaseKind, readRootText, versionName } from '../../lib/packages';
import { packageQuery, packagesQuery, releaseQuery } from '../../lib/queries';
import { isoDay, reviewerName, vettedReviews } from '../../lib/reviews-api';
import { commitmentOfReportHash, newSalt } from '../../../reviews/evidence';
import { type ClaimArgs, type WalletState, useWallet } from '../../lib/wallet';
import { ARBITRUM_ONE } from '../../lib/x402';
import TrustLabel from '../packages/TrustLabel';
import { reviewersQuery, reviewsQuery } from '../reviews/ReviewList';

/** Largest report file hashed in the browser. */
export const MAX_REPORT_BYTES = 10 * 1024 * 1024;
/** How long the receipt's download URL stays valid: revoking it at once can cancel the download in some browsers. */
export const RECEIPT_URL_TTL_MS = 60_000;

const btn =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-primary px-5 text-[15px] font-semibold text-white hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50';
const btn2 = 'inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-[#C2C2C2] bg-surface px-4 text-sm font-medium text-ink';
const field = 'min-h-11 rounded-lg border border-[#C2C2C2] bg-surface px-3.5 text-[15px] text-ink';
const errorText = 'm-0 text-[#B42318] dark:text-[#FF9C94]';
const message = (e: unknown) => (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/**
 * A safe link for a security contact: https: as is; mailto: rebuilt from its address alone (no ?cc=, body or
 * other headers); a bare email address as mailto:. Anything else, or an address that doesn't decode, gets none.
 */
export function contactLink(v: string): string | undefined {
  const s = v.trim();
  if (EMAIL.test(s)) return `mailto:${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return undefined; // not a URL: plain text
  }
  if (u.protocol === 'https:') return u.href;
  if (u.protocol !== 'mailto:') return undefined;
  let address: string;
  try {
    address = decodeURIComponent(u.pathname);
  } catch {
    return undefined;
  }
  return EMAIL.test(address) ? `mailto:${address}` : undefined;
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
/** The report as hashed here: keccak256 of its bytes and the salt drawn for it (the bytes are not kept). */
type Report = { source: 'text' | 'file'; name?: string; hash?: Hex; salt?: Hex; error?: string; reading?: boolean };
/** What the hunter keeps and sends with the report: enough for the pool owner to check the commitment. */
export type ClaimReceipt = { releaseHash: Hex; claimant: Address; salt: Hex; reportHash: Hex; evidenceHash: Hex; chainId: number; pool: Address; txHash: Hex };
type Phase = { k: 'idle' } | { k: 'simulating' } | { k: 'wallet' } | { k: 'sent'; tx: Hex; receipt: ClaimReceipt } | { k: 'error'; message: string };

const sameAddress = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const hashed = (source: Report['source'], bytes: Uint8Array, name?: string): Report => ({ source, name, hash: keccak256(bytes), salt: newSalt() });

function downloadReceipt(r: ClaimReceipt) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `entmoot-claim-${r.releaseHash.slice(2, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), RECEIPT_URL_TTL_MS);
}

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
  const searchKey = search.toString();
  const initial = useMemo(() => fromSearch(new URLSearchParams(searchKey)), [searchKey]);
  const [selected, setSelected] = useState<Selected | undefined>(initial);
  const [draft, setDraft] = useState<Pick<Selected, 'ns' | 'name' | 'version'>>();
  // a new ?ns&name&version (e.g. a link from a version page) picks that release
  useEffect(() => {
    if (initial) setSelected(initial);
  }, [initial]);
  /** The picker was edited since the release was checked: filing waits for "Check release". */
  const stale = !!selected && !!draft && (draft.ns !== selected.ns || draft.name !== selected.name || draft.version !== selected.version);

  // the same cache entry as the Version and Review pages; disabled (never run) until a release is picked
  const release = useQuery({
    ...releaseQuery(selected?.ns ?? 'dnp', selected?.name ?? '', selected?.version, selected?.kind),
    enabled: !!selected,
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
        File the claim here first. Only a commitment to your report goes on-chain, bound to your wallet and a random salt, so the bug stays
        private until it's patched and nobody can claim it with a copy; it proves when you reported it. Then send the report and your claim
        receipt privately to the security contact.
      </p>

      <ReleasePicker key={searchKey} initial={initial} onPick={setSelected} onDraft={setDraft} />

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

      {contenthash && stale && <p className="m-0 text-sm text-muted">Check the release again to file a claim on what the picker now shows.</p>}
      {contenthash && <ClaimPanel key={contenthash} contenthash={contenthash} stale={stale} />}
    </section>
  );
}

function ReleasePicker({
  initial,
  onPick,
  onDraft,
}: {
  initial?: Selected;
  onPick: (s: Selected) => void;
  onDraft: (d: Pick<Selected, 'ns' | 'name' | 'version'>) => void;
}) {
  const [ns, setNs] = useState<Ns>(initial?.ns ?? 'dnp');
  const [name, setName] = useState(initial?.name ?? '');
  const [version, setVersion] = useState(initial?.version ?? '');
  const [error, setError] = useState<string>();
  useEffect(() => onDraft({ ns, name, version }), [ns, name, version, onDraft]);
  // the index only suggests names and versions; whatever is picked is resolved verified
  const packages = useQuery(packagesQuery(ns));
  const known = !!packages.data?.some((p) => p.name === name);
  const detail = useQuery({ ...packageQuery(ns, name), enabled: known });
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
      <span>After filing, send your full report and claim receipt privately to the security contact:</span>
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
              {href.startsWith('mailto:') ? href.slice('mailto:'.length) : contact.data}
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

function ClaimPanel({ contenthash, stale }: { contenthash: Hex; stale: boolean }) {
  const w = useWallet();
  const pool = poolAddress();
  const releaseHash = keccak256(contenthash);
  const reviews = useQuery(reviewsQuery(contenthash));
  const reviewers = useQuery(reviewersQuery());
  const [text, setText] = useState('');
  const [report, setReport] = useState<Report>({ source: 'text' });
  const [phase, setPhase] = useState<Phase>({ k: 'idle' });
  /** The receipt of the sent claim was downloaded; until then "File another claim" asks first. */
  const [downloaded, setDownloaded] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const busy = useRef(false);
  const reading = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const coveredReviews = reviews.data ? vettedReviews(reviews.data).filter((r) => r.covered) : [];
  /** The index answered and says no review is covered: only a warning. The index may lag the chain, so filing stays
   *  open and is gated on the simulation instead (a NotCovered revert there stops it before the wallet). */
  const notCovered = reviews.isSuccess && !reviews.data.pending && coveredReviews.length === 0;
  const coveredUntil = coveredReviews.reduce<number | undefined>((m, r) => (r.coveredUntil && (!m || r.coveredUntil > m) ? r.coveredUntil : m), undefined);
  const names = coveredReviews.map((r) => reviewerName(reviewers.data?.find((x) => x.agentId === r.agentId), r.agentId));

  const connected = w.status === 'connected' && !!w.address;
  const onArbitrum = connected && w.chainId === ARBITRUM_ONE;
  const working = phase.k === 'simulating' || phase.k === 'wallet';
  const fileSource = report.source === 'file';
  const ready = !!report.hash && !!report.salt;
  const canFile = !!pool && ready && onArbitrum && !stale && !working && phase.k !== 'sent';
  /** The commitment for the account connected now (recomputed at send time from the live account). */
  const preview = ready && w.address ? commitmentOfReportHash(w.address, report.salt!, report.hash!) : undefined;

  function onText(v: string) {
    setText(v);
    reading.current++;
    setReport(v.length ? hashed('text', new TextEncoder().encode(v)) : { source: 'text' });
    if (phase.k === 'error') setPhase({ k: 'idle' });
  }

  function removeFile() {
    reading.current++;
    if (fileInput.current) fileInput.current.value = '';
    setReport({ source: 'text' });
    if (phase.k === 'error') setPhase({ k: 'idle' });
  }

  async function onFile(file: File | undefined) {
    if (!file) return removeFile();
    const n = ++reading.current;
    // one report at a time: the file replaces the typed text
    setText('');
    if (phase.k === 'error') setPhase({ k: 'idle' });
    if (file.size > MAX_REPORT_BYTES) return setReport({ source: 'file', name: file.name, error: `${file.name} is larger than 10 MB. Hash a smaller file, or a summary.` });
    setReport({ source: 'file', name: file.name, reading: true });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (n === reading.current) setReport(hashed('file', bytes, file.name));
    } catch (e) {
      if (n === reading.current) setReport({ source: 'file', name: file.name, error: `Couldn't read ${file.name}: ${message(e)}` });
    }
  }

  // the salt exists only on this page until the receipt is downloaded: ask before the tab is closed or reloaded
  const unsaved = phase.k === 'sent' && !downloaded;
  useEffect(() => {
    if (!unsaved) return;
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ''; // older browsers
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [unsaved]);

  function startOver() {
    onText('');
    removeFile();
    setDiscarding(false);
    setPhase({ k: 'idle' });
  }

  async function file() {
    if (busy.current || !canFile || !pool || !report.hash || !report.salt) return;
    const { salt, hash: reportHash } = report;
    busy.current = true;
    try {
      // the live account and chain decide, not this render; never simulate or send off Arbitrum One
      let now = w.wallet.account();
      // the commitment names the claimant: if the account changes after the simulation, recompute and simulate again
      for (let attempt = 0; attempt < 3; attempt++) {
        if (now.chainId !== ARBITRUM_ONE) return setPhase({ k: 'error', message: 'Your wallet is not on Arbitrum One. Switch to Arbitrum One to file the claim.' });
        if (!now.address) return setPhase({ k: 'error', message: 'Connect a wallet to file the claim.' });
        const claimant = now.address;
        const args: ClaimArgs = { pool, claimant, releaseHash, evidenceHash: commitmentOfReportHash(claimant, salt, reportHash) };
        setPhase({ k: 'simulating' });
        await w.claim.simulate(args);
        now = w.wallet.account();
        if (!sameAddress(now.address, claimant) || now.chainId !== ARBITRUM_ONE) continue;
        setPhase({ k: 'wallet' });
        const tx = await w.claim.send(args);
        setDownloaded(false);
        setDiscarding(false);
        return setPhase({ k: 'sent', tx, receipt: { releaseHash, claimant, salt, reportHash, evidenceHash: args.evidenceHash, chainId: ARBITRUM_ONE, pool, txHash: tx } });
      }
      setPhase({ k: 'error', message: 'Your wallet account kept changing, so nothing was sent. Try again.' });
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
          <span role="note" className="flex flex-col gap-0.5 rounded-lg bg-[#FFF6DE] px-3 py-2 text-[#002C41]">
            <strong>Probably not covered</strong>
            <span>
              Entmoot's index shows no covered review of this release, so the pool would likely refuse the claim (NotCovered). The index can lag
              the chain: filing first simulates the claim, and nothing is sent if it would revert.
            </span>
          </span>
        ) : (
          <span>
            {coveredUntil ? `Covered until ${isoDay(coveredUntil)}` : 'Covered'} · reviewed by {names.join(', ')}
            {reviews.data.openClaims ? ` · ${reviews.data.openClaims} open claim${reviews.data.openClaims === 1 ? '' : 's'}` : ''}
          </span>
        )}
        <span className="text-muted">
          Severity (critical, high or medium) and which of these reviewers missed the bug are decided by the pool owner when accepting a claim; you
          file only the release and the commitment to your report.
        </span>
      </div>

      <div className="flex flex-col gap-2">
        <label className="flex flex-col gap-1 text-sm font-semibold">
          Your report
          <textarea
            className={`${field} min-h-32 py-2 font-normal disabled:opacity-60`}
            value={text}
            onChange={(e) => onText(e.target.value)}
            spellCheck={false}
            disabled={working || phase.k === 'sent' || fileSource}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-semibold">
          Or a report file
          <input ref={fileInput} type="file" className="text-sm font-normal" onChange={(e) => onFile(e.target.files?.[0])} disabled={working || phase.k === 'sent'} />
        </label>
        {fileSource && !working && phase.k !== 'sent' && (
          <button type="button" className={`${btn2} self-start`} onClick={removeFile}>
            Remove the file
          </button>
        )}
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
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="text-muted">Report hash</dt>
              <dd className="m-0">
                <span className="text-muted">
                  {report.source === 'file' ? `${report.name} · ` : 'The exact text above (UTF-8) · '}hashed in your browser, never uploaded
                </span>
                <code className="block break-all font-mono text-xs">{report.hash}</code>
              </dd>
              <dt className="text-muted">Salt</dt>
              <dd className="m-0">
                <code className="block break-all font-mono text-xs">{report.salt}</code>
                <span className="text-xs text-muted">Random, drawn for this report. Keep it: it is in the claim receipt you download after filing.</span>
              </dd>
              {preview && (
                <>
                  <dt className="text-muted">Commitment</dt>
                  <dd className="m-0">
                    <code className="block break-all font-mono text-xs">{preview}</code>
                    <span className="text-xs text-muted">For {w.address ? short(w.address) : ''}; recomputed for the account your wallet sends from.</span>
                  </dd>
                </>
              )}
            </dl>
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
        <span className="text-sm text-muted">No deposit. You'll be paid to this wallet if the claim is accepted. File first, then send the report.</span>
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
        <div role="status" className="flex flex-col gap-2 rounded-xl bg-[#E3F6EC] p-4 text-sm text-[#0B5A33] dark:bg-[#0B3D24] dark:text-[#B7EFCF]">
          <strong>Claim sent.</strong>
          <a href={`https://arbiscan.io/tx/${phase.tx}`} target="_blank" rel="noopener noreferrer">
            View the transaction on Arbiscan
          </a>
          <span>
            Now download your claim receipt (release, your address, the salt, both hashes and the transaction) and send it with the report privately to the security
            contact. Without the salt the pool owner can't match your report to the claim. Entmoot's index lists the claim after its next refresh.
          </span>
          <span className="flex flex-wrap gap-3">
            <button
              type="button"
              className={btn2}
              onClick={() => {
                downloadReceipt(phase.receipt);
                setDownloaded(true);
                setDiscarding(false);
              }}
            >
              Download claim receipt
            </button>
            <button type="button" className={btn2} onClick={() => (downloaded ? startOver() : setDiscarding(true))}>
              File another claim
            </button>
          </span>
          {discarding && (
            <span className="flex flex-col gap-2">
              <span role="alert" className="font-semibold">
                You haven't downloaded the claim receipt. Its salt exists only on this page: without it the pool owner can't match your report to
                this claim. Download it first, or discard it.
              </span>
              <button type="button" className={`${btn2} self-start`} onClick={startOver}>
                Discard the receipt and file another claim
              </button>
            </span>
          )}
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

// Bug-hunter scan: for every covered Pass attestation, look for a vulnerability or secret the reviewer should have
// caught, write the full report to a local file (`<releaseHash>.<evidenceHash>.md`) and file a claim carrying only a commitment to it (ruling R17):
// evidenceHash = keccak256(abi.encode(claimer, salt, keccak256(report))) (reviews/evidence.ts). The random salt is
// saved next to the report in `<releaseHash>.<evidenceHash>.claim.json` (the claim receipt, never overwritten) and
// never logged; the operator files first, then sends the report and the receipt privately to the security contact.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Account, type Client, type Hex, keccak256, parseAbi, zeroAddress } from 'viem';
import { getBlock, getChainId, getLogs, readContract, simulateContract, waitForTransactionReceipt, writeContract } from 'viem/actions';
import { redact } from '../../gateway/app.ts';
import { ATTESTED_EVENT, POOL_ABI, REGISTRY_ABI, SEVERITY } from '../../reviews/abi.ts';
import { evidenceCommitment, newSalt } from '../../reviews/evidence.ts';
import { type ReviewAddresses, getClaims, releaseHash } from '../../reviews/read.ts';
import type { Finding } from '../reviewer/checks/report.ts';
import type { Release } from '../reviewer/release.ts';

const CLAIM_ABI = parseAbi(['function claim(bytes32 releaseHash, bytes32 evidenceHash) returns (uint256 claimId)', 'error NotCovered(bytes32 releaseHash)', 'error EmptyEvidence()']);
const PASS = 0;

const DEFAULT_CHUNK = 50_000n;

const FINAL_REVERTS = new Set(['NotCovered', 'EmptyEvidence']);

/** The claim receipt's file name: keyed by release and commitment, so every salt drawn keeps its own file. */
export const receiptFile = (releaseHash: Hex, evidenceHash: Hex) => `${releaseHash}.${evidenceHash}.claim.json`;
/** The report the receipt commits to, keyed the same way. */
export const reportFile = (releaseHash: Hex, evidenceHash: Hex) => `${releaseHash}.${evidenceHash}.md`;

/** Transient failures a release may have before the hunter gives up on it. */
export const MAX_ATTEMPTS = 5;

/** Per-process memory across scans: failed-attempt counts and releases that are terminally unscannable. */
export type ScanState = { attempts: Map<Hex, number>; terminal: Map<Hex, ScanResult['action']> };
export const newScanState = (): ScanState => ({ attempts: new Map(), terminal: new Map() });

export type ScanDeps = {
  state?: ScanState;
  client: Client;
  /** The hunter never reads the Reputation registry. */
  addresses: Omit<ReviewAddresses, 'reputation'>;
  /** Fetches and CID-verifies the release behind a contenthash, then parses it. */
  loadRelease: (contenthash: Hex) => Promise<Release>;
  /** Cleans up what loadRelease fetched; called after the checks, whatever their outcome. */
  disposeRelease?: (r: Release) => Promise<void>;
  /** Throws on scanner or OSV failure. */
  checkVulns: (r: Release, at: Date) => Promise<Finding[]>;
  checkSecrets: (r: Release) => Promise<Finding[]>;
  /** Where full reports are written (never published). */
  outDir: string;
  /** false: print what would be claimed and send nothing. */
  live: boolean;
  /** The hunter account; required when live. */
  claimer?: Account;
  log: (msg: string) => void;
};

export type ScanResult = {
  releaseHash: Hex;
  action: 'not-covered' | 'already-claimed' | 'clean' | 'scan-failed' | 'would-claim' | 'claimed' | 'claim-reverted' | 'claim-would-revert' | 'incomplete' | 'gave-up';
  evidenceHash?: Hex;
  txHash?: Hex;
};

const errText = (e: unknown) => redact(String((e as any)?.message ?? e), []);

function renderReport(rh: Hex, contenthash: Hex, agentIds: bigint[], at: Date, findings: Finding[]): string {
  const lines = [
    `# Bug report for release ${rh}`,
    '',
    `- contenthash: ${contenthash}`,
    `- covered Pass attesters: ${agentIds.join(', ')}`,
    `- attestation time used for the advisory cutoff: ${at.toISOString()}`,
    '',
    '## Findings',
    '',
  ];
  for (const f of findings) lines.push(`### [${f.severity}] ${f.title}`, '', `check: ${f.check}${f.file ? `, file: ${f.file}` : ''}`, '', f.detail, '');
  return lines.join('\n');
}

/**
 * Scans Attested logs in [fromBlock, latest] and handles each distinct Pass-attested release once. A release scanned
 * clean is not re-scanned once the caller advances its cursor past the attestation (new advisories are not rechecked).
 */
export async function scanOnce(d: ScanDeps, fromBlock: bigint): Promise<ScanResult[]> {
  const { client, addresses: a } = d;
  const latest = await getBlock(client);
  const now = latest.timestamp;
  const step = a.logChunk ?? DEFAULT_CHUNK;
  const logs: any[] = [];
  for (let s = fromBlock; s <= latest.number; s += step) {
    const e = s + step - 1n < latest.number ? s + step - 1n : latest.number;
    logs.push(...(await getLogs(client, { address: a.registry, event: ATTESTED_EVENT, fromBlock: s, toBlock: e } as any)));
  }
  const byRelease = new Map<Hex, { contenthash: Hex; agents: Set<bigint> }>();
  for (const l of logs) {
    if (Number(l.args.verdict) !== PASS) continue;
    const e = byRelease.get(l.args.releaseHash) ?? { contenthash: l.args.contenthash, agents: new Set<bigint>() };
    e.agents.add(l.args.agentId);
    byRelease.set(l.args.releaseHash, e);
  }

  const state = (d.state ??= newScanState());
  const results: ScanResult[] = [];
  for (const [rh, { contenthash, agents }] of byRelease) {
    const done = state.terminal.get(rh);
    if (done) {
      results.push({ releaseHash: rh, action: done });
      continue;
    }
    try {
      const r = await scanRelease(d, rh, contenthash, [...agents], now);
      // Terminal outcomes are not rescanned; a release that completed a scan starts over on failures.
      if (r.action === 'incomplete' || r.action === 'claim-would-revert') state.terminal.set(rh, r.action);
      state.attempts.delete(rh);
      results.push(r);
    } catch (e) {
      // Transient (RPC, OSV, network, scanner crash): retry on the next poll, a bounded number of times.
      const n = (state.attempts.get(rh) ?? 0) + 1;
      state.attempts.set(rh, n);
      if (n >= MAX_ATTEMPTS) {
        d.log(`${rh}: gave up after ${n} failed scans, no claim: ${errText(e)}`);
        state.terminal.set(rh, 'gave-up');
        results.push({ releaseHash: rh, action: 'gave-up' });
      } else {
        d.log(`${rh}: scan failed (attempt ${n}/${MAX_ATTEMPTS}), no claim: ${errText(e)}`);
        results.push({ releaseHash: rh, action: 'scan-failed' });
      }
    }
  }
  return results;
}

async function scanRelease(d: ScanDeps, rh: Hex, contenthash: Hex, agents: bigint[], now: bigint): Promise<ScanResult> {
  const { client, addresses: a } = d;
  if (releaseHash(contenthash) !== rh) throw new Error('contenthash does not match releaseHash');

  const covered: { agentId: bigint; timestamp: bigint }[] = [];
  for (const agentId of agents) {
    const ok = await readContract(client, { address: a.pool, abi: POOL_ABI, functionName: 'isCovered', args: [rh, agentId, now] });
    if (!ok) continue;
    const att = await readContract(client, { address: a.registry, abi: REGISTRY_ABI, functionName: 'attestation', args: [rh, agentId] });
    covered.push({ agentId, timestamp: BigInt(att.timestamp) });
  }
  if (!covered.length) return { releaseHash: rh, action: 'not-covered' };

  if (d.claimer && (await getClaims(client, { ...a, reputation: zeroAddress }, contenthash)).some((c) => c.claimant.toLowerCase() === d.claimer!.address.toLowerCase())) {
    return { releaseHash: rh, action: 'already-claimed' };
  }

  // The advisory must predate the attestation: use the earliest covered one so every named agent could have caught it.
  const at = new Date(Number(covered.reduce((m, c) => (c.timestamp < m ? c.timestamp : m), covered[0].timestamp)) * 1000);
  const release = await d.loadRelease(contenthash);
  // checkVulns and checkSecrets throw on scanner/OSV/unpack failure. Either scan throwing aborts the whole release: a failed scan must never read as a finding.
  let vulns: Finding[];
  let secretFindings: Finding[];
  try {
    vulns = await d.checkVulns(release, at);
    secretFindings = await d.checkSecrets(release);
  } finally {
    await d.disposeRelease?.(release).catch(() => {});
  }
  // An incomplete secrets finding says part of an archive was not examined, which is the publisher's doing and
  // deterministic. It must not suppress claims on the (complete) vulnerability findings, but nothing from that
  // archive's secrets scan is trusted either, so those findings are dropped.
  const incompleteFiles = secretFindings.filter((f) => f.incomplete).map((f) => f.file ?? '');
  const hadIncomplete = incompleteFiles.length > 0;
  const trusted = secretFindings.filter((f) => !f.incomplete && !incompleteFiles.some((x) => f.file === x || f.file?.startsWith(`${x}!`)));
  // Only severities the pool has a cap for (critical, high, medium) can pay; low and info never do.
  const findings = [...vulns, ...trusted].filter((f) => f.severity in SEVERITY);

  const paying: Finding[] = [];
  for (const f of findings) {
    const cap = await readContract(client, { address: a.pool, abi: POOL_ABI, functionName: 'cap', args: [SEVERITY[f.severity as keyof typeof SEVERITY]] });
    if (cap > 0n) paying.push(f);
  }
  if (!paying.length) return { releaseHash: rh, action: hadIncomplete ? 'incomplete' : 'clean' };

  const report = renderReport(rh, contenthash, covered.map((c) => c.agentId), at, paying);
  const reportBytes = new TextEncoder().encode(report);
  mkdirSync(d.outDir, { recursive: true });
  const findingsNote = `${paying.length} finding(s), agents ${covered.map((c) => c.agentId).join(',')}`;
  if (!d.claimer) {
    if (d.live) throw new Error('live mode needs a claimer account');
    // a preview only: no commitment, nothing to keep in step with
    writeFileSync(join(d.outDir, `${rh}.md`), report);
    // the commitment names the claimer, so without one there is nothing to preview but the report
    d.log(`would claim ${rh} (${findingsNote}; no claimer account, so no evidence hash)`);
    return { releaseHash: rh, action: 'would-claim' };
  }
  const salt = newSalt();
  const evidenceHash = evidenceCommitment(d.claimer.address, salt, reportBytes);
  const claimReceipt = {
    releaseHash: rh,
    claimant: d.claimer.address,
    salt,
    reportHash: keccak256(reportBytes),
    evidenceHash,
    chainId: client.chain?.id ?? (await getChainId(client)),
    pool: a.pool,
  };
  // One report and one receipt per commitment, never overwritten ('wx' fails if the file exists): a later run (a dry
  // run, a retry) draws a new salt and must not destroy the salt, or change the report bytes, of a claim already filed.
  // Both are written before anything is sent.
  writeFileSync(join(d.outDir, reportFile(rh, evidenceHash)), report, { flag: 'wx' });
  writeFileSync(join(d.outDir, receiptFile(rh, evidenceHash)), `${JSON.stringify(claimReceipt, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

  const summary = `${rh} evidence ${evidenceHash} (${findingsNote})`;
  if (!d.live) {
    d.log(`would claim ${summary}`);
    return { releaseHash: rh, action: 'would-claim', evidenceHash };
  }
  let request;
  try {
    ({ request } = await simulateContract(client, { address: a.pool, abi: CLAIM_ABI, functionName: 'claim', args: [rh, evidenceHash], account: d.claimer } as any));
  } catch (e: any) {
    const reason = e?.cause?.data?.errorName ?? e?.data?.errorName;
    // Reverts that cannot change (not covered any more, empty evidence) are final; anything else (paused pool,
    // RPC error) is transient and goes through the per-release retry counter.
    if (!FINAL_REVERTS.has(reason)) throw new Error(`claim simulation failed: ${errText(e?.shortMessage ?? e)}`);
    d.log(`claim-would-revert for ${summary}: ${reason}`);
    return { releaseHash: rh, action: 'claim-would-revert', evidenceHash };
  }
  const txHash = await writeContract(client, request as any);
  const receipt = await waitForTransactionReceipt(client, { hash: txHash });
  if (receipt.status !== 'success') {
    d.log(`claim reverted for ${summary} tx ${txHash}`);
    return { releaseHash: rh, action: 'claim-reverted', evidenceHash, txHash };
  }
  d.log(`claimed ${summary} tx ${txHash}`);
  return { releaseHash: rh, action: 'claimed', evidenceHash, txHash };
}

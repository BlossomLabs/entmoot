// Bug-hunter scan: for every covered Pass attestation, look for a vulnerability or secret the reviewer should have
// caught, write the full report to a local file and file a claim carrying only keccak256(report).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Account, type Client, type Hex, keccak256, zeroAddress } from 'viem';
import { getBlock, getLogs, readContract, waitForTransactionReceipt, writeContract } from 'viem/actions';
import { redact } from '../../gateway/app.ts';
import { ATTESTED_EVENT, POOL_ABI, REGISTRY_ABI, SEVERITY } from '../../reviews/abi.ts';
import { type ReviewAddresses, getClaims, releaseHash } from '../../reviews/read.ts';
import type { Finding } from '../reviewer/checks/report.ts';
import type { Release } from '../reviewer/release.ts';

const CLAIM_ABI = [{ type: 'function', name: 'claim', stateMutability: 'nonpayable', inputs: [{ name: 'releaseHash', type: 'bytes32' }, { name: 'evidenceHash', type: 'bytes32' }], outputs: [{ type: 'uint256' }] }] as const;
const PASS = 0;
/** Fixed gas skips estimation, so a claim that reverts on-chain (coverage ended) is mined and logged with its hash. */
const CLAIM_GAS = 500_000n;
const DEFAULT_CHUNK = 50_000n;

export type ScanDeps = {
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
  action: 'not-covered' | 'already-claimed' | 'clean' | 'scan-failed' | 'would-claim' | 'claimed' | 'claim-reverted';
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

  const results: ScanResult[] = [];
  for (const [rh, { contenthash, agents }] of byRelease) {
    try {
      results.push(await scanRelease(d, rh, contenthash, [...agents], now));
    } catch (e) {
      d.log(`${rh}: scan failed, no claim: ${errText(e)}`);
      results.push({ releaseHash: rh, action: 'scan-failed' });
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
  let findings: Finding[];
  try {
    findings = [...(await d.checkVulns(release, at)), ...(await d.checkSecrets(release))].filter((f) => f.severity !== 'info');
  } finally {
    await d.disposeRelease?.(release).catch(() => {});
  }

  // A check that could not examine part of the release says nothing about bugs in it: never claim on partial data.
  if (findings.some((f) => f.incomplete)) throw new Error(`scan incomplete: ${findings.filter((f) => f.incomplete).map((f) => f.title).join('; ')}`);

  const paying: Finding[] = [];
  for (const f of findings) {
    const cap = await readContract(client, { address: a.pool, abi: POOL_ABI, functionName: 'cap', args: [SEVERITY[f.severity as keyof typeof SEVERITY]] });
    if (cap > 0n) paying.push(f);
  }
  if (!paying.length) return { releaseHash: rh, action: 'clean' };

  const report = renderReport(rh, contenthash, covered.map((c) => c.agentId), at, paying);
  const evidenceHash = keccak256(new TextEncoder().encode(report));
  mkdirSync(d.outDir, { recursive: true });
  writeFileSync(join(d.outDir, `${rh}.md`), report);

  const summary = `${rh} evidence ${evidenceHash} (${paying.length} finding(s), agents ${covered.map((c) => c.agentId).join(',')})`;
  if (!d.live) {
    d.log(`would claim ${summary}`);
    return { releaseHash: rh, action: 'would-claim', evidenceHash };
  }
  if (!d.claimer) throw new Error('live mode needs a claimer account');
  const txHash = await writeContract(client, { address: a.pool, abi: CLAIM_ABI, functionName: 'claim', args: [rh, evidenceHash], account: d.claimer, chain: client.chain, gas: CLAIM_GAS } as any);
  const receipt = await waitForTransactionReceipt(client, { hash: txHash });
  if (receipt.status !== 'success') {
    d.log(`claim reverted for ${summary} tx ${txHash}`);
    return { releaseHash: rh, action: 'claim-reverted', evidenceHash, txHash };
  }
  d.log(`claimed ${summary} tx ${txHash}`);
  return { releaseHash: rh, action: 'claimed', evidenceHash, txHash };
}

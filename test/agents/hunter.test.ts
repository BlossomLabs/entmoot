// Bug-hunter: a local anvil (chain id 42161) with the real ReviewRegistry and BountyPool artifacts.
// Release loading, checkVulns and checkSecrets are injected fixtures; no network, no real scanners.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, createTestClient, http, keccak256, publicActions, walletActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Finding } from '../../agents/reviewer/checks/report.ts';
import { type Release, loadRelease } from '../../agents/reviewer/release.ts';
import { type ScanDeps, scanOnce } from '../../agents/hunter/scan.ts';
import { SEVERITY } from '../../reviews/abi.ts';
import { releaseHash } from '../../reviews/read.ts';

const OUT = join(import.meta.dirname, '../../contracts/out');
const FIX = join(import.meta.dirname, 'fixtures/releases');
const art = (name: string): { abi: Abi; bytecode: { object: Hex } } => JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8'));
const AGENT_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // anvil #1: reviewer
const HUNTER_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'; // anvil #2
const reviewer = privateKeyToAccount(AGENT_KEY);
const hunter = privateKeyToAccount(HUNTER_KEY);
const APPROVED = 7n;
const UNAPPROVED = 8n;

let anvil: ReturnType<typeof Instance.anvil>;
let chain: any;
let deployer: Address;
let registry: Address;
let pool: Address;
const tmps: string[] = [];
let counter = 0;

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const s = netServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}
async function deploy(name: string, args: unknown[] = []): Promise<Address> {
  const a = art(name);
  const hash = await chain.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: deployer });
  return (await chain.waitForTransactionReceipt({ hash })).contractAddress!;
}
async function send(address: Address, name: string, functionName: string, args: unknown[] = [], account: any = deployer) {
  const hash = await chain.writeContract({ address, abi: art(name).abi, functionName, args, account, chain: arbitrum });
  const r = await chain.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
}

/** A fresh contenthash, attested Pass by `agentId`; returns the contenthash and the attestation time. */
async function attested(agentId: bigint, verdict = 0): Promise<{ contenthash: Hex; at: number; block: bigint }> {
  const contenthash: Hex = `0xe30101701220${(++counter).toString(16).padStart(64, '0')}`;
  await send(registry, 'ReviewRegistry', 'attest', [contenthash, agentId, verdict, 'ipfs://report'], reviewer);
  const b = await chain.getBlock();
  return { contenthash, at: Number(b.timestamp), block: b.number };
}

const claimCount = async () => Number(await chain.readContract({ address: pool, abi: art('BountyPool').abi, functionName: 'claimCount' }));
const claimAt = (id: number) => chain.readContract({ address: pool, abi: art('BountyPool').abi, functionName: 'claims', args: [BigInt(id)] }) as Promise<any>;

let release: Release;
const vuln = (published: number): Finding => ({ check: 'vulns', severity: 'high', title: 'CVE-2020-0001 in libfoo 1.0', detail: `published ${published}`, file: 'x.tar' });

/** checkVulns stand-in: the advisory counts only if published strictly before `at`, like the real check. */
const vulnsPublished = (published: number) => async (_r: Release, at: Date) => (published < at.getTime() / 1000 ? [vuln(published)] : []);

function deps(o: Partial<ScanDeps> & { live?: boolean } = {}) {
  const logs: string[] = [];
  const out = mkdtempSync(join(tmpdir(), 'hunter-test-'));
  tmps.push(out);
  const d: ScanDeps = {
    client: chain,
    addresses: { registry, pool, reputation: '0x0000000000000000000000000000000000000001', fromBlock: 0n },
    loadRelease: async () => release,
    checkVulns: async () => [],
    checkSecrets: async () => [],
    outDir: out,
    live: false,
    claimer: hunter,
    log: (m) => logs.push(m),
    ...o,
  };
  return { d, logs, out };
}

beforeAll(async () => {
  const port = await freePort();
  anvil = Instance.anvil({ port, host: '127.0.0.1', chainId: 42161, binary: process.env.ANVIL_BIN ?? 'anvil' } as any);
  await anvil.start();
  chain = createTestClient({ mode: 'anvil', chain: arbitrum, transport: http(`http://127.0.0.1:${port}`) }).extend(publicActions).extend(walletActions);
  [deployer] = await chain.getAddresses();
  const identity = await deploy('MockIdentity');
  registry = await deploy('ReviewRegistry', [identity]);
  const usdc = await deploy('MockUSDC');
  const rep = await deploy('MockReputation');
  pool = await deploy('BountyPool', [deployer, usdc, registry, rep]);
  for (const id of [APPROVED, UNAPPROVED]) await send(identity, 'MockIdentity', 'setAgent', [id, reviewer.address]);
  await send(pool, 'BountyPool', 'approveReviewer', [APPROVED, true]);
  await send(pool, 'BountyPool', 'setCap', [SEVERITY.critical, 30_000_000n]);
  await send(pool, 'BountyPool', 'setCap', [SEVERITY.high, 10_000_000n]);
  await send(pool, 'BountyPool', 'setCap', [SEVERITY.medium, 0n]);
  release = await loadRelease(join(FIX, 'clean'));
}, 120_000);

afterAll(async () => {
  await anvil?.stop();
  tmps.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

describe('hunter', () => {
  it('files one claim with the keccak256 of the report for an old CVE in a covered release', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    const { d, out, logs } = deps({ live: true, checkVulns: vulnsPublished(at - 86400) });
    const before = await claimCount();
    const res = await scanOnce(d, block);
    expect(await claimCount()).toBe(before + 1);
    const rh = releaseHash(contenthash);
    const file = join(out, `${rh}.md`);
    const bytes = readFileSync(file);
    const c = await claimAt(before);
    expect(c.releaseHash).toBe(rh);
    expect(c.claimant.toLowerCase()).toBe(hunter.address.toLowerCase());
    expect(c.evidenceHash).toBe(keccak256(bytes));
    expect(res.filter((r) => r.releaseHash === rh)).toMatchObject([{ action: 'claimed', evidenceHash: keccak256(bytes) }]);
    expect(bytes.toString()).toContain('CVE-2020-0001');
    expect(logs.join('\n')).not.toContain('CVE-2020-0001 in libfoo'); // the report is never printed
  });

  it('does not claim twice for the same release', async () => {
    const { at, block } = await attested(APPROVED);
    const { d } = deps({ live: true, checkVulns: vulnsPublished(at - 86400) });
    await scanOnce(d, block);
    const n = await claimCount();
    const again = await scanOnce(deps({ live: true, checkVulns: vulnsPublished(at - 86400) }).d, block);
    expect(await claimCount()).toBe(n);
    expect(again.some((r) => r.action === 'claimed')).toBe(false);
  });

  it('files no claim for a CVE published after the attestation', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    const { d, out } = deps({ live: true, checkVulns: vulnsPublished(at + 3600) });
    const before = await claimCount();
    await scanOnce(d, block);
    expect(await claimCount()).toBe(before);
    expect(existsSync(join(out, `${releaseHash(contenthash)}.md`))).toBe(false);
  });

  it('files no claim when the attester is not an approved reviewer', async () => {
    const { contenthash, at, block } = await attested(UNAPPROVED);
    const { d } = deps({ live: true, checkVulns: vulnsPublished(at - 86400) });
    const before = await claimCount();
    const res = await scanOnce(d, block);
    expect(await claimCount()).toBe(before);
    expect(res.find((r) => r.releaseHash === releaseHash(contenthash))?.action).toBe('not-covered');
  });

  it('files no claim for a Problems attestation', async () => {
    const { contenthash, at, block } = await attested(APPROVED, 1);
    const { d } = deps({ live: true, checkVulns: vulnsPublished(at - 86400) });
    const before = await claimCount();
    const res = await scanOnce(d, block);
    expect(await claimCount()).toBe(before);
    expect(res.some((r) => r.releaseHash === releaseHash(contenthash))).toBe(false);
  });

  it('dry-run sends nothing but reports what it would claim', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    const { d, logs } = deps({ live: false, checkVulns: vulnsPublished(at - 86400) });
    const before = await claimCount();
    const res = await scanOnce(d, block);
    expect(await claimCount()).toBe(before);
    const r = res.find((x) => x.releaseHash === releaseHash(contenthash))!;
    expect(r.action).toBe('would-claim');
    expect(logs.join('\n')).toContain(`would claim ${releaseHash(contenthash)}`);
  });

  it('files no claim when checkVulns throws, and logs the error without the RPC URL', async () => {
    const { contenthash, block } = await attested(APPROVED);
    const { d, logs, out } = deps({
      live: true,
      checkVulns: async () => {
        throw new Error('OSV lookup failed at https://api.osv.dev/v1/vulns/X?dkey=SECRET');
      },
    });
    const before = await claimCount();
    const res = await scanOnce(d, block);
    expect(await claimCount()).toBe(before);
    expect(res.find((r) => r.releaseHash === releaseHash(contenthash))?.action).toBe('scan-failed');
    expect(logs.join('\n')).not.toContain('SECRET');
    expect(existsSync(join(out, `${releaseHash(contenthash)}.md`))).toBe(false);
  });

  it('files no claim when checkSecrets throws even if checkVulns found something', async () => {
    const { at, block } = await attested(APPROVED);
    const { d } = deps({
      live: true,
      checkVulns: vulnsPublished(at - 86400),
      checkSecrets: async () => {
        throw new Error('unpack failed');
      },
    });
    const before = await claimCount();
    await scanOnce(d, block);
    expect(await claimCount()).toBe(before);
  });

  it('claims for a secrets finding of paying severity', async () => {
    const { block } = await attested(APPROVED);
    const secret: Finding = { check: 'secrets', severity: 'critical', title: 'Private key in .env', detail: 'x', file: '.env' };
    const before = await claimCount();
    await scanOnce(deps({ live: true, checkSecrets: async () => [secret] }).d, block);
    expect(await claimCount()).toBeGreaterThan(before);
  });

  it('ignores info findings and severities the pool does not pay (medium cap 0)', async () => {
    const { block } = await attested(APPROVED);
    const info: Finding = { check: 'vulns', severity: 'info', title: 'unverified', detail: 'x' };
    const med: Finding = { check: 'secrets', severity: 'medium', title: 'weak', detail: 'x' };
    const before = await claimCount();
    await scanOnce(deps({ live: true, checkVulns: async () => [info], checkSecrets: async () => [med] }).d, block);
    expect(await claimCount()).toBe(before);
  });
});

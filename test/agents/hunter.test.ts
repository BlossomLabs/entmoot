// Bug-hunter: a local anvil (chain id 42161) with the real ReviewRegistry and BountyPool artifacts.
// Release loading, checkVulns and checkSecrets are injected fixtures; no network, no real scanners.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, createClient, createTestClient, custom, http, keccak256, publicActions, toFunctionSelector, walletActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Finding } from '../../agents/reviewer/checks/report.ts';
import { type Release, loadRelease } from '../../agents/reviewer/release.ts';
import { runHunter } from '../../agents/hunter/main.ts';
import { type ScanDeps, newScanState, scanOnce } from '../../agents/hunter/scan.ts';
import { SEVERITY } from '../../reviews/abi.ts';
import { evidenceCommitment } from '../../reviews/evidence.ts';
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
const reports = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.md'));
const vuln = (published: number): Finding => ({ check: 'vulns', severity: 'high', title: 'CVE-2020-0001 in libfoo 1.0', detail: `published ${published}`, file: 'x.tar' });

/** checkVulns stand-in: the advisory counts only if published strictly before `at`, like the real check. */
const vulnsPublished = (published: number) => async (_r: Release, at: Date) => (published < at.getTime() / 1000 ? [vuln(published)] : []);

function deps(o: Partial<ScanDeps> & { live?: boolean } = {}) {
  const logs: string[] = [];
  const out = mkdtempSync(join(tmpdir(), 'hunter-test-'));
  tmps.push(out);
  const d: ScanDeps = {
    client: chain,
    addresses: { registry, pool, fromBlock: 0n },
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
  it('files one claim with the salted, claimant-bound commitment to the report for an old CVE in a covered release', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    const { d, out, logs } = deps({ live: true, checkVulns: vulnsPublished(at - 86400) });
    const before = await claimCount();
    const res = await scanOnce(d, block);
    expect(await claimCount()).toBe(before + 1);
    const rh = releaseHash(contenthash);
    const evidence = res.find((r) => r.releaseHash === rh)!.evidenceHash!;
    const file = join(out, `${rh}.${evidence}.md`);
    const bytes = readFileSync(file);
    const c = await claimAt(before);
    expect(c.releaseHash).toBe(rh);
    expect(c.claimant.toLowerCase()).toBe(hunter.address.toLowerCase());
    // R17: the commitment binds the claimant and a salt saved next to the report, never logged
    const receipt = JSON.parse(readFileSync(join(out, `${rh}.${evidence}.claim.json`), 'utf8'));
    expect(receipt).toMatchObject({ releaseHash: rh, claimant: hunter.address, reportHash: keccak256(bytes), pool, chainId: 42161 });
    expect(receipt.salt).toMatch(/^0x[0-9a-f]{64}$/);
    const commitment = evidenceCommitment(hunter.address, receipt.salt, bytes);
    expect(receipt.evidenceHash).toBe(commitment);
    expect(c.evidenceHash).toBe(commitment);
    expect(res.filter((r) => r.releaseHash === rh)).toMatchObject([{ action: 'claimed', evidenceHash: commitment }]);
    expect(bytes.toString()).toContain('CVE-2020-0001');
    expect(logs.join('\n')).not.toContain('CVE-2020-0001 in libfoo'); // the report is never printed
    expect(logs.join('\n')).not.toContain(receipt.salt.slice(2));
  });

  it('never overwrites a claim receipt: each run keeps its own, keyed by release and commitment', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    const rh = releaseHash(contenthash);
    const { d, out } = deps({ live: false, checkVulns: vulnsPublished(at - 86400) });
    const first = (await scanOnce(d, block)).find((r) => r.releaseHash === rh)!;
    const firstFile = join(out, `${rh}.${first.evidenceHash}.claim.json`);
    const firstBytes = readFileSync(firstFile, 'utf8');
    const second = (await scanOnce(d, block)).find((r) => r.releaseHash === rh)!;
    expect(second.evidenceHash).not.toBe(first.evidenceHash); // a fresh salt per run
    expect(readFileSync(firstFile, 'utf8')).toBe(firstBytes);
    const receipts = readdirSync(out).filter((f) => f.endsWith('.claim.json'));
    expect(receipts.sort()).toEqual([`${rh}.${first.evidenceHash}.claim.json`, `${rh}.${second.evidenceHash}.claim.json`].sort());
    expect(JSON.parse(firstBytes).evidenceHash).toBe(first.evidenceHash);
    // each receipt has its own report, and the report's bytes are the ones the receipt commits to
    for (const r of [first, second]) {
      const receipt = JSON.parse(readFileSync(join(out, `${rh}.${r.evidenceHash}.claim.json`), 'utf8'));
      expect(keccak256(readFileSync(join(out, `${rh}.${r.evidenceHash}.md`)))).toBe(receipt.reportHash);
    }
    expect(reports(out).sort()).toEqual([`${rh}.${first.evidenceHash}.md`, `${rh}.${second.evidenceHash}.md`].sort());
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
    expect(reports(out)).toEqual([]);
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
    expect(reports(out)).toEqual([]);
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
    const { contenthash, block } = await attested(APPROVED);
    const info: Finding = { check: 'vulns', severity: 'info', title: 'unverified', detail: 'x' };
    const med: Finding = { check: 'secrets', severity: 'medium', title: 'weak', detail: 'x' };
    const low: Finding = { check: 'vulns', severity: 'low', title: 'CVE-2020-0002 in libmed 1.0', detail: 'x' };
    const before = await claimCount();
    const res = await scanOnce(deps({ live: true, checkVulns: async () => [info, low], checkSecrets: async () => [med] }).d, block);
    expect(await claimCount()).toBe(before);
    expect(res.find((r) => r.releaseHash === releaseHash(contenthash))?.action).toBe('clean');
  });

  it.each([
    ['Archive too large to scan', 'medium'],
    ['Unscannable archive', 'medium'],
    ['File partially scanned', 'medium'],
  ] as const)('an incomplete secrets finding "%s" never claims (terminal incomplete, even with a paying cap)', async (title, severity) => {
    const { contenthash, block } = await attested(APPROVED);
    await send(pool, 'BountyPool', 'setCap', [SEVERITY.medium, 3_000_000n]);
    try {
      const f: Finding = { check: 'secrets', severity, title, detail: 'x', file: 'a.tar', incomplete: true };
      const before = await claimCount();
      const res = await scanOnce(deps({ live: true, checkSecrets: async () => [f] }).d, block);
      expect(await claimCount()).toBe(before);
      expect(res.find((r) => r.releaseHash === releaseHash(contenthash))?.action).toBe('incomplete');
    } finally {
      await send(pool, 'BountyPool', 'setCap', [SEVERITY.medium, 0n]);
    }
  });

  it('a hostile-archive escape finding (complete, high) is claimable', async () => {
    const { block } = await attested(APPROVED);
    const f: Finding = { check: 'secrets', severity: 'high', title: 'Archive entry escapes extraction directory', detail: 'x', file: 'a.tar' };
    const before = await claimCount();
    await scanOnce(deps({ live: true, checkSecrets: async () => [f] }).d, block);
    expect(await claimCount()).toBe(before + 1);
  });

  it('an incomplete secrets finding does not suppress a claim on an old CVE (claim covers the CVE only)', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    await send(pool, 'BountyPool', 'setCap', [SEVERITY.medium, 3_000_000n]);
    try {
      const big: Finding = { check: 'secrets', severity: 'medium', title: 'Archive too large to scan', detail: 'x', file: 'big.tar', incomplete: true };
      const sib: Finding = { check: 'secrets', severity: 'critical', title: 'Private key', detail: 'x', file: 'big.tar!/etc/key' };
      const { d, out } = deps({ live: true, checkVulns: vulnsPublished(at - 86400), checkSecrets: async () => [big, sib] });
      const before = await claimCount();
      const res = await scanOnce(d, block);
      expect(await claimCount()).toBe(before + 1);
      const rh = releaseHash(contenthash);
      const report = readFileSync(join(out, `${rh}.${res.find((r) => r.releaseHash === rh)!.evidenceHash}.md`), 'utf8');
      expect(report).toContain('CVE-2020-0001');
      expect(report).not.toContain('Archive too large');
      expect(report).not.toContain('Private key');
    } finally {
      await send(pool, 'BountyPool', 'setCap', [SEVERITY.medium, 0n]);
    }
  });

  it('a transient failure is retried up to 5 attempts, then gave-up without holding work', async () => {
    const { contenthash, block } = await attested(APPROVED);
    const state = { attempts: new Map(), terminal: new Map() };
    let calls = 0;
    const { d } = deps({ state, checkVulns: async () => { calls++; throw new Error('osv down'); } });
    const rh = releaseHash(contenthash);
    const actions: string[] = [];
    for (let i = 0; i < 7; i++) actions.push((await scanOnce(d, block)).find((r) => r.releaseHash === rh)!.action);
    expect(actions.slice(0, 4)).toEqual(['scan-failed', 'scan-failed', 'scan-failed', 'scan-failed']);
    expect(actions.slice(4)).toEqual(['gave-up', 'gave-up', 'gave-up']);
    expect(calls).toBe(5);
  });

  it('simulates the claim first: a revert is logged as claim-would-revert with the reason, nothing is sent', async () => {
    const { contenthash, block } = await attested(APPROVED);
    // coverage ends between the scan's coverage read and the claim: jump past the 90-day window while checks run
    const { d, logs } = deps({
      live: true,
      checkVulns: async (_r, atDate) => {
        await chain.increaseTime({ seconds: 91 * 86400 });
        await chain.mine({ blocks: 1 });
        return [vuln(Math.floor(atDate.getTime() / 1000) - 86400)];
      },
    });
    const before = await claimCount();
    const nonce = await chain.getTransactionCount({ address: hunter.address });
    const res = await scanOnce(d, block);
    const r = res.find((x) => x.releaseHash === releaseHash(contenthash))!;
    expect(r.action).toBe('claim-would-revert');
    expect(r.txHash).toBeUndefined();
    expect(await chain.getTransactionCount({ address: hunter.address })).toBe(nonce);
    expect(await claimCount()).toBe(before);
    expect(logs.join('\n')).toMatch(/claim-would-revert.*NotCovered/);
  });

  describe('main --once', () => {

    it('one dry-run cycle sends nothing, prints the would-claim line, never advances the cursor and writes no state file', async () => {
      const { contenthash, at, block } = await attested(APPROVED);
      const { d, logs, out } = deps();
      const stateFile = join(out, 'dry-state.json');
      const before = await claimCount();
      const { from } = await runHunter(['--once'], envFor(block, stateFile), { client: chain, outDir: out, log: (m) => logs.push(m), loadRelease: d.loadRelease, checkVulns: vulnsPublished(at - 86400), checkSecrets: async () => [] });
      expect(await claimCount()).toBe(before);
      expect(logs.join('\n')).toContain(`would claim ${releaseHash(contenthash)}`);
      expect(from).toBe(block);
      expect(existsSync(stateFile)).toBe(false);
    });

    it('dry run then --live on the same state file files the claim', async () => {
      const { contenthash, at, block } = await attested(APPROVED);
      const { d, out } = deps();
      const stateFile = join(out, 'state.json');
      const keyFile = join(out, 'hunter.key');
      writeFileSync(keyFile, HUNTER_KEY, { mode: 0o600 });
      const env = { ...envFor(block, stateFile), HUNTER_KEY_FILE: keyFile };
      const o = { client: chain, outDir: out, log: () => {}, loadRelease: d.loadRelease, checkVulns: vulnsPublished(at - 86400), checkSecrets: async () => [] };
      const before = await claimCount();
      await runHunter(['--once'], env, o);
      expect(await claimCount()).toBe(before);
      expect(existsSync(stateFile)).toBe(false);
      await runHunter(['--live', '--yes', '--once'], env, o);
      expect(await claimCount()).toBe(before + 1);
      expect((await claimAt(before)).releaseHash).toBe(releaseHash(contenthash));
      expect(existsSync(stateFile)).toBe(true);
    });

    it('an incomplete release is terminal and does not hold the cursor', async () => {
      const { block } = await attested(APPROVED);
      const { logs, out } = deps();
      const big: Finding = { check: 'secrets', severity: 'medium', title: 'Archive too large to scan', detail: 'x', file: 'a.tar', incomplete: true };
      const head = await chain.getBlockNumber({ cacheTime: 0 });
      const { from } = await runHunter(LIVE, liveEnvFor(block), { client: chain, outDir: out, log: (m) => logs.push(m), loadRelease: async () => release, checkVulns: async () => [], checkSecrets: async () => [big] });
      expect(from).toBe(head + 1n);
    });

    it('keeps the cursor when a scan fails so it is retried', async () => {
      const { block } = await attested(APPROVED);
      const { logs, out } = deps();
      const { from } = await runHunter(LIVE, liveEnvFor(block), { client: chain, outDir: out, log: (m) => logs.push(m), loadRelease: async () => release, checkVulns: async () => { throw new Error('boom'); } });
      expect(from).toBe(block);
    });

    it('refuses --live without --yes', async () => {
      await expect(runHunter(['--live', '--once'], envFor(0n), { client: chain })).rejects.toThrow('--yes');
    });
  });

  const envFor = (from: bigint, stateFile = join(deps().out, 'state.json')) => ({ RPC_URL_ARB: 'http://unused', REVIEW_REGISTRY: registry, BOUNTY_POOL: pool, REVIEW_FROM_BLOCK: String(from), HUNTER_STATE_FILE: stateFile });
  /** envFor plus a hunter key file, for `--live --yes` runs (only a live run advances and saves the cursor). */
  const liveEnvFor = (from: bigint, stateFile = join(deps().out, 'state.json')) => {
    const keyFile = join(deps().out, 'hunter.key');
    writeFileSync(keyFile, HUNTER_KEY, { mode: 0o600 });
    return { ...envFor(from, stateFile), HUNTER_KEY_FILE: keyFile };
  };
  const LIVE = ['--live', '--yes', '--once'];

  const CLAIM_SELECTOR = toFunctionSelector('function claim(bytes32,bytes32)');
  /** A client over the anvil chain whose requests can be intercepted. */
  const proxied = (intercept: (method: string, params: any, real: () => Promise<any>) => Promise<any>) =>
    createClient({ chain: arbitrum, transport: custom({ request: async ({ method, params }: any) => intercept(method, params, () => chain.request({ method, params })) }) });

  it('a non-final simulated revert is transient: counted, retried, gave-up after 5', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    const client = proxied(async (m, p, real) => {
      if (m === 'eth_call' && p[0]?.data?.startsWith(CLAIM_SELECTOR)) throw new Error('pool is paused');
      return real();
    });
    const state = newScanState();
    const { d } = deps({ live: true, client, state, checkVulns: vulnsPublished(at - 86400) });
    const rh = releaseHash(contenthash);
    const actions: string[] = [];
    for (let i = 0; i < 6; i++) actions.push((await scanOnce(d, block)).find((r) => r.releaseHash === rh)!.action);
    expect(actions).toEqual(['scan-failed', 'scan-failed', 'scan-failed', 'scan-failed', 'gave-up', 'gave-up']);
  });

  it('a final simulated revert (NotCovered) is terminal and does not hold the cursor', async () => {
    const { contenthash, block } = await attested(APPROVED);
    const state = newScanState();
    const { d } = deps({
      live: true,
      state,
      checkVulns: async (_r, atDate) => {
        await chain.increaseTime({ seconds: 91 * 86400 });
        await chain.mine({ blocks: 1 });
        return [vuln(Math.floor(atDate.getTime() / 1000) - 86400)];
      },
    });
    const rh = releaseHash(contenthash);
    expect((await scanOnce(d, block)).find((r) => r.releaseHash === rh)!.action).toBe('claim-would-revert');
    expect(state.terminal.get(rh)).toBe('claim-would-revert');
    expect(state.attempts.get(rh)).toBeUndefined();
  });

  it('clears the attempt counter on success: fail, succeed, fail leaves 1', async () => {
    const { contenthash, block } = await attested(APPROVED);
    const rh = releaseHash(contenthash);
    const state = newScanState();
    let mode: 'fail' | 'ok' = 'fail';
    const { d } = deps({ state, checkVulns: async () => { if (mode === 'fail') throw new Error('osv down'); return []; } });
    await scanOnce(d, block);
    expect(state.attempts.get(rh)).toBe(1);
    mode = 'ok';
    await scanOnce(d, block);
    expect(state.attempts.has(rh)).toBe(false);
    mode = 'fail';
    state.terminal.delete(rh);
    await scanOnce(d, block);
    expect(state.attempts.get(rh)).toBe(1);
  });

  it('reports claim-reverted with the tx hash when the mined claim has a reverted receipt', async () => {
    const { contenthash, at, block } = await attested(APPROVED);
    let sent: string | undefined;
    const client = proxied(async (m, p, real) => {
      const r = await real();
      if (m === 'eth_sendRawTransaction') sent = r;
      if (m === 'eth_getTransactionReceipt' && r && r.transactionHash === sent) return { ...r, status: '0x0' };
      return r;
    });
    const { d, logs } = deps({ live: true, client, checkVulns: vulnsPublished(at - 86400) });
    const res = await scanOnce(d, block);
    const r = res.find((x) => x.releaseHash === releaseHash(contenthash))!;
    expect(r.action).toBe('claim-reverted');
    expect(r.txHash).toBe(sent);
    expect(logs.join('\n')).toContain(sent!);
  });

  describe('state file', () => {
    it('restart resumes the cursor, attempts and terminal outcomes', async () => {
      const A = await attested(APPROVED);
      const B = await attested(APPROVED);
      const stateFile = join(deps().out, 'state.json');
      const env = liveEnvFor(A.block, stateFile);
      const loads: Hex[] = [];
      const run = (extra: Partial<Parameters<typeof runHunter>[2]> = {}) =>
        runHunter(LIVE, env, {
          client: chain,
          outDir: deps().out,
          log: () => {},
          loadRelease: async (ch) => (loads.push(ch), release),
          checkVulns: async () => {
            if (loads[loads.length - 1] === B.contenthash) throw new Error('osv down');
            return [];
          },
          checkSecrets: async () => (loads[loads.length - 1] === A.contenthash ? [{ check: 'secrets', severity: 'medium', title: 'Archive too large to scan', detail: 'x', file: 'a.tar', incomplete: true }] : []),
          ...extra,
        });
      const r1 = await run();
      expect(r1.from).toBe(A.block); // B failed: cursor held
      expect(loads.filter((c) => c === A.contenthash)).toHaveLength(1);
      loads.length = 0;
      const r2 = await run(); // a fresh process: state comes from the file
      expect(loads.filter((c) => c === A.contenthash)).toHaveLength(0); // terminal incomplete remembered
      expect(loads.filter((c) => c === B.contenthash)).toHaveLength(1);
      const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
      expect(saved.attempts).toContainEqual([releaseHash(B.contenthash), 2]);
      expect(saved.terminal).toContainEqual([releaseHash(A.contenthash), 'incomplete']);
      expect(r2.from).toBe(A.block);
      // when nothing fails, the cursor advances and a later start resumes from it, whatever REVIEW_FROM_BLOCK says
      const head = await chain.getBlockNumber({ cacheTime: 0 });
      const r3 = await run({ checkVulns: async () => [] });
      expect(r3.from).toBe(head + 1n);
      const r4 = await runHunter(LIVE, { ...env, REVIEW_FROM_BLOCK: '0' }, { client: chain, outDir: deps().out, log: () => {}, loadRelease: async () => release });
      expect(r4.from).toBe(head + 1n);
    });
  });
});

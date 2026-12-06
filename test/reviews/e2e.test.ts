// The review and bounty loop end to end on an anvil fork of Arbitrum One (agent-reviews spec §8, §9), against the
// real ERC-8004 Identity and Reputation registries and real native USDC:
//   package tree (mirror/fork.ts deployPackageStack, the DeployL2Names topology) + ReviewRegistry + BountyPool;
//   the Safe (a fresh key here) sets caps, funds the pool and approves the reviewer it registered in ERC-8004;
//   the copy bot (publisher only, ruling R18) mirrors a seeded release into `public` and its review hook pays the
//   reviewer service over x402 (a stub facilitator that settles the EIP-3009 authorization on the fork);
//   the reviewer (checks, model and pin stubbed) attests Pass; the hunter files a claim; the Safe accepts ->
//   the claimant is paid, getSummary = (1, -100), and reviews/read.ts shows it.
// Writes only to the local fork. Needs RPC_URL_ARB (from .env); skipped without it.
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { CarWriter } from '@ipld/car';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { Hono } from 'hono';
import { importer } from 'ipfs-unixfs-importer';
import { CID } from 'multiformats/cid';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, bytesToHex, createTestClient, encodeAbiParameters, http, keccak256, parseAbi, parseEther, publicActions, walletActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../../agents/reviewer/app.ts';
import { JobStore } from '../../agents/reviewer/jobs.ts';
import { scanOnce } from '../../agents/hunter/scan.ts';
import { deployPackageStack } from '../../mirror/fork.ts';
import { spentToday } from '../../mirror/review.ts';
import { preflight, sync } from '../../mirror/sync.ts';
import type { ApmPackage, Controllers } from '../../mirror/types.ts';
import { POOL_ABI, REGISTRY_ABI, REPUTATION_ABI } from '../../reviews/abi.ts';
import { getClaims, getPool, getReviewer, getReviews, reviewsLine } from '../../reviews/read.ts';

const ARB = process.env.RPC_URL_ARB;
const IDENTITY: Address = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';
const REPUTATION: Address = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63';
const USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const OUT = join(import.meta.dirname, '../../contracts/out');
const art = (name: string): { abi: Abi; bytecode: { object: Hex } } => JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8'));
const RELEASE_DIR = join(import.meta.dirname, '../agents/fixtures/releases/clean');
const NAME = 'v0-1-0.seeded.public.dappnode.blossomlabs.eth';

const USDC_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
]);
const IDENTITY_ABI = parseAbi(['function register(string agentURI) returns (uint256)', 'function getAgentWallet(uint256 agentId) view returns (address)']);
const CONTROLLER_ABI = parseAbi(['function createPackage(string name, address admin, address[] publishers)']);
const POOL_OWNER_ABI = parseAbi([
  'function setCap(uint8 severity, uint256 amount)',
  'function fund(uint256 amount)',
  'function approveReviewer(uint256 agentId, bool approved)',
  'function accept(uint256 claimId, uint8 severity, uint256 amount, uint256[] agentIds)',
]);
const SEV = { medium: 0, high: 1, critical: 2 } as const;

const port = () =>
  new Promise<number>((res, rej) => {
    const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
const closers: (() => unknown)[] = [];
async function listen(app: Hono): Promise<string> {
  const p = await port();
  return new Promise((ok) => {
    const s = serve({ fetch: app.fetch, port: p, hostname: '127.0.0.1' }, () => ok(`http://127.0.0.1:${p}`));
    closers.push(() => s.close());
  });
}

/** CAR of a release directory (CIDv0 dag-pb, as DAppNode releases are) and its ENSIP-7 contenthash. */
async function car(dir: string) {
  const blocks = new Map<string, Uint8Array>();
  let root: CID | undefined;
  const files = readdirSync(dir).sort().map((f) => ({ path: f, content: readFileSync(join(dir, f)) }));
  for await (const e of importer(files, { put: async (cid: CID, b: Uint8Array) => (blocks.set(cid.toString(), b), cid) } as any, { wrapWithDirectory: true, cidVersion: 0, rawLeaves: false })) root = e.cid as any;
  const { writer, out } = CarWriter.create([root!]);
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const c of out) chunks.push(c);
  })();
  for (const [k, v] of blocks) await writer.put({ cid: CID.parse(k), bytes: v });
  await writer.close();
  await done;
  return { cid: root!, bytes: Buffer.concat(chunks), contenthash: `0xe301${bytesToHex(root!.toV1().bytes).slice(2)}` as Hex };
}

describe.skipIf(!ARB)('reviews end to end on an Arbitrum One fork (needs RPC_URL_ARB, skipped without it)', () => {
  let anvil: ReturnType<typeof Instance.anvil>;
  let url: string;
  let c: any;
  const tmp = mkdtempSync(join(tmpdir(), 'reviews-e2e-'));
  const safe = privateKeyToAccount(generatePrivateKey()); // stands in for the Blossom Safe: namespace admin, pool owner
  const botKey = generatePrivateKey();
  const bot = privateKeyToAccount(botKey); // mirror key: publisher only
  const agent = privateKeyToAccount(generatePrivateKey()); // reviewer agent wallet (ERC-8004 owner, payTo)
  const hunter = privateKeyToAccount(generatePrivateKey());
  const relayer = privateKeyToAccount(generatePrivateKey()); // the stub facilitator's gas account
  let controllers: Controllers;
  let registry: Address;
  let pool: Address;
  let fromBlock: bigint;
  let agentId: bigint;
  let release: Awaited<ReturnType<typeof car>>;
  let reviewerUrl: string;

  const send = async (account: typeof safe, address: Address, abi: Abi, functionName: string, args: unknown[]) => {
    const { request, result } = await c.simulateContract({ address, abi, functionName, args, account });
    const r = await c.waitForTransactionReceipt({ hash: await c.writeContract(request) });
    if (r.status !== 'success') throw new Error(`${functionName} reverted`);
    return result;
  };
  const deploy = async (name: string, args: unknown[]) => {
    const a = art(name);
    const r = await c.waitForTransactionReceipt({ hash: await c.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: safe }) });
    return r.contractAddress as Address;
  };
  const balance = (a: Address): Promise<bigint> => c.readContract({ address: USDC, abi: USDC_ABI, functionName: 'balanceOf', args: [a] });
  /** Native USDC (FiatTokenV2_2) keeps balances in `balanceAndBlacklistStates`, slot 9. */
  const deal = async (a: Address, amount: bigint) => {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n]));
    await c.setStorageAt({ address: USDC, index: slot, value: `0x${amount.toString(16).padStart(64, '0')}` });
    expect(await balance(a)).toBe(amount);
  };

  /** Stub x402 facilitator: verify = simulate transferWithAuthorization, settle = send it on the fork. */
  function facilitator(): Hono {
    const call = (body: any) => {
      const a = body.paymentPayload.payload.authorization;
      return {
        address: USDC,
        abi: USDC_ABI,
        functionName: 'transferWithAuthorization',
        args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, body.paymentPayload.payload.signature],
        account: relayer,
      } as const;
    };
    const ok = (body: any) => {
      const a = body.paymentPayload.payload.authorization;
      const r = body.paymentRequirements;
      return a.to.toLowerCase() === r.payTo.toLowerCase() && BigInt(a.value) === BigInt(r.amount) && r.asset.toLowerCase() === USDC.toLowerCase();
    };
    const app = new Hono();
    app.get('/supported', (x) => x.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:42161' }], extensions: [], signers: {} }));
    app.post('/verify', async (x) => {
      const body = await x.req.json();
      const payer = body.paymentPayload.payload.authorization.from;
      if (!ok(body)) return x.json({ isValid: false, invalidReason: 'wrong recipient, amount or asset' });
      try {
        await c.simulateContract(call(body));
        return x.json({ isValid: true, payer });
      } catch {
        return x.json({ isValid: false, invalidReason: 'transferWithAuthorization would revert' });
      }
    });
    app.post('/settle', async (x) => {
      const body = await x.req.json();
      const payer = body.paymentPayload.payload.authorization.from;
      const { request } = await c.simulateContract(call(body));
      const hash = await c.writeContract(request);
      const r = await c.waitForTransactionReceipt({ hash });
      return x.json({ success: r.status === 'success', transaction: hash, network: 'eip155:42161', payer });
    });
    return app;
  }

  beforeAll(async () => {
    const p = await port();
    anvil = Instance.anvil({ port: p, host: '127.0.0.1', forkUrl: ARB!, hardfork: 'Cancun', binary: process.env.ANVIL_BIN ?? 'anvil' } as any);
    await anvil.start();
    url = `http://127.0.0.1:${p}`;
    c = createTestClient({ mode: 'anvil', chain: arbitrum, transport: http(url), pollingInterval: 100 }).extend(publicActions).extend(walletActions);
    for (const a of [safe, bot, agent, hunter, relayer]) await c.setBalance({ address: a.address, value: parseEther('1') });

    // package tree with the Safe as the only namespace admin; the Safe creates the seeded test package with the bot as publisher
    ({ controllers } = await deployPackageStack(c, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: [safe.address], account: safe }));
    await send(safe, controllers.public, CONTROLLER_ABI, 'createPackage', ['seeded', safe.address, [bot.address]]);

    fromBlock = await c.getBlockNumber();
    registry = await deploy('ReviewRegistry', [IDENTITY]);
    pool = await deploy('BountyPool', [safe.address, USDC, registry, REPUTATION]);

    agentId = (await send(agent, IDENTITY, IDENTITY_ABI, 'register', ['ipfs://registration'])) as bigint;

    // Safe: caps (demo values), fund 50 USDC, approve the reviewer
    await deal(safe.address, usdc(50));
    for (const [sev, amount] of [[SEV.critical, usdc(30)], [SEV.high, usdc(10)], [SEV.medium, usdc(3)]] as const) await send(safe, pool, POOL_OWNER_ABI, 'setCap', [sev, amount]);
    await send(safe, USDC, USDC_ABI, 'approve', [pool, usdc(50)]);
    await send(safe, pool, POOL_OWNER_ABI, 'fund', [usdc(50)]);
    await send(safe, pool, POOL_OWNER_ABI, 'approveReviewer', [agentId, true]);
    await deal(bot.address, usdc(5));

    // IPFS: a stub trustless gateway serving the seeded release
    release = await car(RELEASE_DIR);
    const gw = new Hono();
    gw.get('/ipfs/*', (x) => {
      const u = new URL(x.req.url);
      if (u.searchParams.get('format') !== 'car' || CID.parse(u.pathname.split('/')[2]).toV1().toString() !== release.cid.toV1().toString()) return x.text('not found', 404);
      return new Response(release.bytes, { headers: { 'content-type': 'application/vnd.ipld.car; version=1' } });
    });
    const gateway = await listen(gw);

    // the reviewer service, paid through the stub facilitator; checks, model and pin stubbed
    const x402 = new x402ResourceServer(new HTTPFacilitatorClient({ url: await listen(facilitator()) })).register('eip155:42161', new ExactEvmScheme());
    await x402.initialize();
    const { app } = createApp({
      client: c,
      account: agent,
      agentId,
      reviewRegistry: registry,
      packageControllers: controllers,
      priceUsdc: '1',
      x402,
      store: new JobStore(join(tmp, 'jobs.json')),
      job: {
        ipfs: { gateway, maxBytes: 64 << 20, maxFiles: 100 },
        checks: async () => [],
        review: async () => ({ summary: 'Looks fine.', findings: [] }),
        pin: async () => 'ipfs://bafkreireport',
      },
      secrets: [ARB!],
      watchIntervalMs: 100,
    });
    reviewerUrl = await listen(app);
  }, 600_000);

  afterAll(async () => {
    for (const close of closers) await close();
    await anvil?.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  const seeded = (n: number): ApmPackage => ({
    namespace: 'public',
    name: 'seeded',
    repo: '0x0000000000000000000000000000000000000001',
    versions: [{ version: '0.1.0', contenthash: release.contenthash, rawURI: '', apmId: 1 }, { version: '0.1.1', contenthash: `0xe30101701220${'ab'.repeat(32)}`, rawURI: '', apmId: 2 }].slice(0, n),
    latest: n === 1 ? '0.1.0' : '0.1.1',
  });
  const env = (o: Record<string, string>) => (k: string) =>
    ({
      RPC_URL_MAINNET: 'http://127.0.0.1:1', // unused: APM comes from the fixture
      RPC_URL_ARB: url,
      MIRROR_KEY: botKey,
      MIRROR_ADMIN: safe.address,
      PACKAGE_CONTROLLER_DNP: controllers.dnp,
      PACKAGE_CONTROLLER_PUBLIC: controllers.public,
      REVIEW_ENDPOINT: reviewerUrl,
      REVIEW_PAY_TO: agent.address,
      ...o,
    })[k] || undefined;

  test('the loop: mirror + paid review -> attestation -> claim -> accept -> payout, feedback and read module', async () => {
    // the reviewer registered from its agent wallet, which is also its ERC-8004 agent wallet
    expect((await c.readContract({ address: IDENTITY, abi: IDENTITY_ABI, functionName: 'getAgentWallet', args: [agentId] })).toLowerCase()).toBe(agent.address.toLowerCase());
    // R18: the bot is a publisher only and may not create packages
    expect((await preflight(c, controllers, safe.address, bot.address)).canCreate).toEqual({ dnp: false, public: false });

    // copy bot pass: publishes the seeded release and pays the reviewer 1 USDC from its own wallet
    const logs: string[] = [];
    const r = await sync(env({ REVIEW_BUDGET_USDC_PER_DAY: '5' }), (m) => logs.push(m), { apm: async () => ({ packages: [seeded(1)], skips: [] }) });
    expect(r.reviews?.outcomes).toEqual([{ name: NAME, result: 'paid' }]);
    expect(await balance(bot.address)).toBe(usdc(4));
    expect(await balance(agent.address)).toBe(usdc(1));
    expect(await spentToday(c, bot.address)).toBe(usdc(1));

    // the reviewer attests Pass
    const rh = keccak256(release.contenthash);
    let att: any;
    for (let end = Date.now() + 120_000; ; ) {
      att = await c.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'attestation', args: [rh, agentId] });
      if (att.timestamp > 0n || Date.now() > end) break;
      await new Promise((ok) => setTimeout(ok, 200));
    }
    expect(att).toMatchObject({ agentId, verdict: 0, reportURI: 'ipfs://bafkreireport' });
    const now = (await c.getBlock()).timestamp;
    expect(await c.readContract({ address: pool, abi: POOL_ABI, functionName: 'isCovered', args: [rh, agentId, now] })).toBe(true);

    // next pass (as after a restart): the budget is read back from the chain; 1 USDC left of 1 -> nothing requested
    const r2 = await sync(env({ REVIEW_BUDGET_USDC_PER_DAY: '1' }), () => {}, { apm: async () => ({ packages: [seeded(2)], skips: [] }) });
    expect(r2.txs.length).toBeGreaterThan(0);
    expect(r2.reviews?.outcomes.map((o) => o.result)).toEqual(['over-budget']);
    expect(await balance(bot.address)).toBe(usdc(4));

    // the hunter finds an advisory that predates the attestation and files a claim
    const scan = await scanOnce(
      {
        client: c,
        addresses: { registry, pool, fromBlock },
        loadRelease: async () => ({}) as any,
        checkVulns: async () => [{ check: 'vulns', severity: 'critical', title: 'CVE-2026-0001 in the image', detail: 'fixed upstream, advisory published before the attestation' }],
        checkSecrets: async () => [],
        outDir: join(tmp, 'hunter'),
        live: true,
        claimer: hunter,
        log: () => {},
      },
      fromBlock,
    );
    expect(scan.map((s) => s.action)).toEqual(['claimed']);

    // the Safe accepts: 30 USDC (critical cap) to the hunter, -100 feedback to the reviewer
    // accept wraps giveFeedback in try/catch, so gas estimation finds a limit at which accept succeeds while the
    // feedback call runs out of gas and is skipped (FeedbackFailed). Estimate, then send with headroom.
    const acceptArgs = [0n, SEV.critical, usdc(30), [agentId]] as const;
    const estimated: bigint = await c.estimateContractGas({ address: pool, abi: POOL_OWNER_ABI, functionName: 'accept', args: acceptArgs, account: safe });
    const receipt = await c.waitForTransactionReceipt({
      hash: await c.writeContract({ address: pool, abi: POOL_OWNER_ABI, functionName: 'accept', args: acceptArgs, account: safe, gas: estimated * 2n }),
    });
    expect(receipt.status).toBe('success');
    const failed = await c.getContractEvents({ address: pool, abi: POOL_ABI, eventName: 'FeedbackFailed', fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber });
    expect(failed).toEqual([]);
    expect(await balance(hunter.address)).toBe(usdc(30));
    const [count, value, decimals] = await c.readContract({ address: REPUTATION, abi: REPUTATION_ABI, functionName: 'getSummary', args: [agentId, [pool], 'dappnode-review', ''] });
    expect([count, value, decimals]).toEqual([1n, -100n, 0]);

    // reviews/read.ts
    const addrs = { registry, pool, reputation: REPUTATION, fromBlock };
    const list = await getReviews(c, addrs, release.contenthash);
    expect(list.reviews).toHaveLength(1);
    expect(list.reviews[0]).toMatchObject({ agentId, verdict: 'pass', approvedAtAttestation: true, covered: true, missed: true, closed: false });
    expect(reviewsLine(list)).toMatch(/^1 review, covered until \d{4}-\d{2}-\d{2}, 1 missed an accepted claim$/);
    const claims = await getClaims(c, addrs, release.contenthash);
    expect(claims.map((x) => [x.status, x.claimant.toLowerCase()])).toEqual([['accepted', hunter.address.toLowerCase()]]);
    expect(await getReviewer(c, addrs, agentId)).toMatchObject({ approved: true, reputation: { count: 1, value: -100 }, pool: { missed: 1, feedbackFailed: 0 } });
    expect((await getPool(c, addrs)).balance).toBe(usdc(20));
  }, 600_000);
});

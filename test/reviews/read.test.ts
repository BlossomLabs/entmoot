import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, createTestClient, http, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getClaims, getPool, getReviewer, getReviews, releaseHash, reviewsLine } from '../../reviews/read.ts';
import type { ReviewAddresses } from '../../reviews/types.ts';

const OUT = join(import.meta.dirname, '../../contracts/out');
const art = (name: string, file = name): { abi: Abi; bytecode: { object: Hex } } =>
  JSON.parse(readFileSync(join(OUT, `${file}.sol`, `${name}.json`), 'utf8'));

const DAY = 86_400;
const USDC = (n: number) => BigInt(n) * 1_000_000n;
const ch1: Hex = '0xe30101701220' + 'aa'.repeat(32);
const ch2: Hex = '0xe30101701220' + 'bb'.repeat(32);
const AGENT_A = 1n; // approved, passes ch1, later accepted claim, feedback works
const AGENT_B = 2n; // approved, reports problems on ch1
const AGENT_C = 3n; // approved, passes ch1, feedback blocked
const AGENT_D = 4n; // never approved

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let addrs: ReviewAddresses;
let pool: Address;
let rep: Address;
let reg: Address;
let ident: Address;
let usdc: Address;
let deployer: Address, claimant: Address;

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

async function send(address: Address, name: string, functionName: string, args: unknown[] = [], file = name) {
  const hash = await client.writeContract({ address, abi: art(name, file).abi, functionName, args, account: deployer });
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
}

async function deploy(name: string, args: unknown[] = []): Promise<Address> {
  const a = art(name);
  const hash = await client.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: deployer });
  return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
}

const warp = async (s: number) => {
  await client.increaseTime({ seconds: s });
  await client.mine({ blocks: 1 });
};

beforeAll(async () => {
  const port = await freePort();
  anvil = Instance.anvil({ port, host: '127.0.0.1', binary: process.env.ANVIL_BIN ?? 'anvil' });
  await anvil.start();
  client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(`http://127.0.0.1:${port}`) })
    .extend(publicActions)
    .extend(walletActions);
  [deployer, claimant] = await client.getAddresses();

  ident = await deploy('MockIdentity');
  rep = await deploy('MockReputation');
  usdc = await deploy('MockUSDC');
  reg = await deploy('ReviewRegistry', [ident]);
  pool = await deploy('BountyPool', [deployer, usdc, reg, rep]);
  addrs = { registry: reg, pool, reputation: rep };

  for (const id of [AGENT_A, AGENT_B, AGENT_C, AGENT_D]) {
    await send(ident, 'MockIdentity', 'setAgent', [id, deployer]);
    await send(ident, 'MockIdentity', 'setAgentURI', [id, `ipfs://agent-${id}`]);
  }
  for (const id of [AGENT_A, AGENT_B, AGENT_C]) await send(pool, 'BountyPool', 'approveReviewer', [id, true]);
  await send(pool, 'BountyPool', 'setCap', [2, USDC(30)]);
  await send(pool, 'BountyPool', 'setCap', [1, USDC(10)]);
  await send(pool, 'BountyPool', 'setCap', [0, USDC(3)]);
  await send(usdc, 'MockUSDC', 'mint', [deployer, USDC(100)]);
  await send(usdc, 'MockUSDC', 'approve', [pool, USDC(100)]);
  await send(pool, 'BountyPool', 'fund', [USDC(50)]);
  await send(rep, 'MockReputation', 'setFailFor', [AGENT_C, true]);
});

afterAll(async () => {
  await anvil?.stop();
});

describe('reviews read module', () => {
  it('releaseHash is keccak256 of the raw contenthash bytes', () => {
    expect(releaseHash('0x')).toBe('0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  });

  it('empty state: no reviews, no claims', async () => {
    expect(await getReviews(client, addrs, ch1)).toEqual([]);
    expect(reviewsLine([])).toBe('no reviews');
    expect(await getClaims(client, addrs, ch1)).toEqual([]);
  });

  it('reads reviews with coverage, and the claim/miss lifecycle', async () => {
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_A, 0, 'ipfs://report-a']);
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_B, 1, 'ipfs://report-b']);
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_C, 0, 'ipfs://report-c']);
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_D, 0, 'ipfs://report-d']);

    const reviews = await getReviews(client, addrs, ch1);
    expect(reviews.map((r) => r.agentId)).toEqual([AGENT_A, AGENT_B, AGENT_C, AGENT_D]);
    const [a, b, , d] = reviews;
    expect(a).toMatchObject({ verdict: 'pass', reportURI: 'ipfs://report-a', covered: true, missed: false, closed: false });
    expect(a.coveredUntil).toBe(a.timestamp + 90 * DAY);
    expect(b).toMatchObject({ verdict: 'problems', covered: false, coveredUntil: null });
    expect(d).toMatchObject({ verdict: 'pass', covered: false, coveredUntil: null });
    const line = reviewsLine(reviews);
    expect(line).toMatch(/^4 reviews, covered until \d{4}-\d{2}-\d{2}, 1 reporting problems$/);
    expect(await getReviews(client, addrs, ch2)).toEqual([]);

    // claim, accept naming A and C (C blocks its own feedback)
    await send(pool, 'BountyPool', 'claim', [releaseHash(ch1), `0x${'11'.repeat(32)}`]);
    const claims = await getClaims(client, addrs, ch1);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ id: 0n, claimant: deployer, status: 'pending' });
    expect(await getClaims(client, addrs, ch2)).toEqual([]);

    await send(pool, 'BountyPool', 'accept', [0n, 2, USDC(20), [AGENT_A, AGENT_C]]);
    expect((await getClaims(client, addrs, ch1))[0].status).toBe('accepted');
    const after = await getReviews(client, addrs, ch1);
    expect(after.filter((r) => r.missed).map((r) => r.agentId)).toEqual([AGENT_A, AGENT_C]);
    expect(reviewsLine(after)).toContain('2 missed an accepted claim');
  });

  it('reports the reviewer with ERC-8004 summary and the pool record', async () => {
    const a = await getReviewer(client, addrs, AGENT_A);
    expect(a).toMatchObject({ agentId: AGENT_A, owner: deployer, agentURI: 'ipfs://agent-1', approved: true });
    expect(a.reputation).toEqual({ count: 1, value: -100 });
    expect(a.pool).toEqual({ missed: 1, feedbackFailed: 0 });

    // C blocked its -100: ERC-8004 looks clean, the pool's own record does not
    const c = await getReviewer(client, addrs, AGENT_C);
    expect(c.reputation).toEqual({ count: 0, value: 0 });
    expect(c.pool).toEqual({ missed: 1, feedbackFailed: 1 });

    const b = await getReviewer(client, addrs, AGENT_B);
    expect(b.pool).toEqual({ missed: 0, feedbackFailed: 0 });
    expect((await getReviewer(client, addrs, AGENT_D)).approved).toBe(false);
  });

  it('shows an expired review as no longer covered but still with its window', async () => {
    await warp(91 * DAY);
    const reviews = await getReviews(client, addrs, ch1);
    expect(reviews[0].covered).toBe(false);
    expect(reviews[0].coveredUntil).toBe(reviews[0].timestamp + 90 * DAY);
    expect(reviewsLine(reviews)).not.toContain('covered until');
  });

  it('reads pool balance and caps', async () => {
    expect(await getPool(client, addrs)).toEqual({
      balance: USDC(30),
      caps: { critical: USDC(30), high: USDC(10), medium: USDC(3) },
    });
  });

  it('does not leak RPC URLs in errors', async () => {
    const bad = { ...addrs, pool: '0x000000000000000000000000000000000000dEaD' as Address };
    const err = await getPool(client, bad).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).not.toMatch(/127\.0\.0\.1|http/);
  });
});

import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, createClient, createTestClient, custom, http, publicActions, toFunctionSelector, walletActions } from 'viem';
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
    expect((await getReviews(client, addrs, ch1)).reviews).toHaveLength(0);
    expect(reviewsLine({ reviews: [], unvetted: 0, skipped: 0 })).toBe('no reviews');
    expect(await getClaims(client, addrs, ch1)).toEqual([]);
  });

  it('reads reviews with coverage, and the claim/miss lifecycle', async () => {
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_A, 0, 'ipfs://report-a']);
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_B, 1, 'ipfs://report-b']);
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_C, 0, 'ipfs://report-c']);
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_D, 0, 'ipfs://report-d']);

    const list1 = await getReviews(client, addrs, ch1);
    const reviews = list1.reviews;
    // D was never approved by the pool: not a review, only counted as unvetted
    expect(reviews.map((r) => r.agentId)).toEqual([AGENT_A, AGENT_B, AGENT_C]);
    expect(list1.unvetted).toBe(1);
    const [a, b] = reviews;
    expect(a).toMatchObject({ verdict: 'pass', reportURI: 'ipfs://report-a', covered: true, missed: false, closed: false });
    expect(a.coveredUntil).toBe(a.timestamp + 90 * DAY);
    expect(b).toMatchObject({ verdict: 'problems', covered: false, coveredUntil: null });
    const line = reviewsLine(list1);
    expect(line).toMatch(/^3 reviews, covered until \d{4}-\d{2}-\d{2}, 1 reporting problem, \+1 unvetted$/);
    expect((await getReviews(client, addrs, ch2)).reviews).toHaveLength(0);

    // claim, accept naming A and C (C blocks its own feedback)
    await send(pool, 'BountyPool', 'claim', [releaseHash(ch1), `0x${'11'.repeat(32)}`]);
    const claims = await getClaims(client, addrs, ch1);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ id: 0n, claimant: deployer, status: 'pending' });
    expect(await getClaims(client, addrs, ch2)).toEqual([]);

    await send(pool, 'BountyPool', 'accept', [0n, 2, USDC(20), [AGENT_A, AGENT_C]]);
    expect((await getClaims(client, addrs, ch1))[0].status).toBe('accepted');
    const afterList = await getReviews(client, addrs, ch1);
    const after = afterList.reviews;
    expect(after.filter((r) => r.missed).map((r) => r.agentId)).toEqual([AGENT_A, AGENT_C]);
    expect(reviewsLine(afterList)).toContain('2 missed an accepted claim');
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
    const expired = await getReviews(client, addrs, ch1);
    const reviews = expired.reviews;
    expect(reviews[0].covered).toBe(false);
    expect(reviews[0].coveredUntil).toBe(reviews[0].timestamp + 90 * DAY);
    expect(reviewsLine(expired)).not.toContain('covered until');
  });

  it('reads pool balance and caps', async () => {
    expect(await getPool(client, addrs)).toEqual({
      balance: USDC(30),
      caps: { critical: USDC(30), high: USDC(10), medium: USDC(3) },
    });
  });

  it('does not leak RPC URLs or keys in errors', async () => {
    const leaky = createClient({
      transport: custom({
        request: async () => {
          throw new Error('fetch failed for https://x/v2/KEY?dkey=SECRET');
        },
      }),
    });
    const err = await getPool(leaky, addrs).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).not.toMatch(/dkey|SECRET|https?:|x\/v2/);
  });

  it('requires a deployment block off local anvil', async () => {
    const mainnetLike = createClient({
      transport: custom({ request: async ({ method }: any) => (method === 'eth_chainId' ? '0xa4b1' : '0x') }),
    });
    await expect(getReviewer(mainnetLike, addrs, 1n)).rejects.toThrow(/fromBlock/);
  });

  it('chunks log scans', async () => {
    const tiny = { ...addrs, logChunk: 2n, fromBlock: 0n };
    expect((await getReviewer(client, tiny, AGENT_C)).pool).toEqual({ missed: 1, feedbackFailed: 1 });
    expect(await getClaims(client, tiny, ch1)).toHaveLength(1);
  });

  it('claims: only the release\'s own claims, found via ClaimFiled', async () => {
    await send(reg, 'ReviewRegistry', 'attest', [ch2, AGENT_B, 0, 'ipfs://b2']);
    await send(pool, 'BountyPool', 'claim', [releaseHash(ch2), `0x${'22'.repeat(32)}`]);
    const c2 = await getClaims(client, addrs, ch2);
    expect(c2.map((c) => c.id)).toEqual([1n]);
    expect((await getClaims(client, addrs, ch1)).map((c) => c.id)).toEqual([0n]);
  });

  it('many spam attesters are not reviews; a failing read skips only that reviewer', async () => {
    const ch3: Hex = '0xe30101701220' + 'cc'.repeat(32);
    for (let id = 100n; id < 160n; id++) {
      await send(ident, 'MockIdentity', 'setAgent', [id, deployer]);
      await send(reg, 'ReviewRegistry', 'attest', [ch3, id, 1, 'spam']);
    }
    await send(reg, 'ReviewRegistry', 'attest', [ch3, AGENT_A, 0, 'ipfs://a3']);
    await send(reg, 'ReviewRegistry', 'attest', [ch3, AGENT_B, 0, 'ipfs://b3']);
    const list = await getReviews(client, addrs, ch3);
    expect(list.reviews.map((r) => r.agentId)).toEqual([AGENT_A, AGENT_B]);
    expect(list.unvetted).toBe(60);
    expect(reviewsLine(list)).toMatch(/^2 reviews, covered until \d{4}-\d{2}-\d{2}, \+60 unvetted$/);

    // reviewersOf (attacker-growable) is never called
    const seen: string[] = [];
    const spy = createClient({
      chain: foundry,
      transport: custom({
        request: async (r: any) => {
          seen.push(r.params?.[0]?.data ?? '');
          return client.request(r);
        },
      }),
    });
    await getReviews(spy, addrs, ch3);
    expect(seen.some((d) => d.startsWith(toFunctionSelector('reviewersOf(bytes32)')))).toBe(false);
    expect(seen.length).toBeGreaterThan(0);

    // transport that fails the attestation read of agent 2 only
    const flaky = createClient({
      chain: foundry,
      transport: custom({
        request: async (r: any) => {
          const d = r.params?.[0]?.data as string | undefined;
          if (r.method === 'eth_call' && d && d.length === 10 + 128 && d.endsWith('0'.repeat(63) + '2')) throw new Error('boom');
          return client.request(r);
        },
      }),
    });
    const partial = await getReviews(flaky, addrs, ch3);
    expect(partial.reviews.map((r) => r.agentId)).toEqual([AGENT_A]);
    expect(partial.skipped).toBe(1);
    expect(reviewsLine(partial)).toContain('1 unreadable');

    const capped = await getReviews(client, { ...addrs, maxReviewers: 1 }, ch3);
    expect(capped.reviews).toHaveLength(1);
    expect(capped.skipped).toBe(2);
  });

  it('vets by approval at attestation time, not ever-approved', async () => {
    const ch4: Hex = '0xe30101701220' + 'dd'.repeat(32);
    const [E, F, G] = [5n, 6n, 7n];
    for (const id of [E, F, G]) await send(ident, 'MockIdentity', 'setAgent', [id, deployer]);
    await warp(2);
    await send(reg, 'ReviewRegistry', 'attest', [ch4, E, 0, 'e']); // before approval
    await warp(2);
    await send(pool, 'BountyPool', 'approveReviewer', [E, true]);
    await send(pool, 'BountyPool', 'approveReviewer', [F, true]);
    await send(pool, 'BountyPool', 'approveReviewer', [G, true]);
    await warp(2);
    await send(reg, 'ReviewRegistry', 'attest', [ch4, F, 0, 'f']); // during approval
    await warp(2);
    await send(pool, 'BountyPool', 'approveReviewer', [G, false]);
    await warp(2);
    await send(reg, 'ReviewRegistry', 'attest', [ch4, G, 0, 'g']); // after revocation
    await send(pool, 'BountyPool', 'approveReviewer', [F, false]); // revoking is not retroactive
    const list = await getReviews(client, addrs, ch4);
    const flag = Object.fromEntries(list.reviews.map((r) => [r.agentId, r.approvedAtAttestation]));
    expect(flag).toEqual({ 5: false, 6: true, 7: false });
    expect(reviewsLine(list)).toMatch(/^1 review, covered until [\d-]+, \+2 not approved when reviewing$/);
  });

  it('works through Multicall3 when deployed', async () => {
    const tmp = await deploy('MockMulticall3');
    const runtime = await client.getCode({ address: tmp });
    await client.setCode({ address: '0xcA11bde05977b3631167028862bE2a173976CA11', bytecode: runtime });
    const mc = createClient({ chain: foundry, transport: custom({ request: (r: any) => client.request(r) }) });
    const seen: string[] = [];
    const spy = createClient({
      chain: foundry,
      transport: custom({
        request: async (r: any) => {
          seen.push(String(r.params?.[0]?.to).toLowerCase());
          return mc.request(r);
        },
      }),
    });
    const list = await getReviews(spy, addrs, ch1);
    expect(list.reviews.length).toBeGreaterThan(0);
    expect(seen).toContain('0xca11bde05977b3631167028862be2a173976ca11');
  });
});

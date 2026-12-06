// Review index cron and review routes. Offline: local anvil with the real ReviewRegistry and BountyPool from
// contracts/out (`forge build --root contracts`) and the ERC-8004 mocks, and a fake IPFS trustless gateway
// serving agent registration files as CARs, so the registration bytes are CID-checked for real.
import { CarWriter } from '@ipld/car';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { Instance } from 'prool';
import { type Address, type Hex, createTestClient, http, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../../api/app.ts';
import { withLease } from '../../api/kv.ts';
import { REVIEW_INDEX_LEASE, displayURI, parseRegistration, refreshReviewIndex, releaseKey, releasesPrefix, runReviewIndex } from '../../api/reviews/index-job.ts';
import { releaseHash } from '../../reviews/read.ts';
import { artifact, freePort } from '../e2e/setup.ts';
import { memoryKv } from './memory-kv.ts';

const GATEWAY = 'https://gateway.ipfs.dappnode.io';
const USDC = (n: number) => BigInt(n) * 1_000_000n;
const ch1: Hex = `0xe30101701220${'aa'.repeat(32)}`;
const ch2: Hex = `0xe30101701220${'bb'.repeat(32)}`;
const chNone: Hex = `0xe30101701220${'cc'.repeat(32)}`;
const AGENT_A = 1n; // approved, IPFS registration file
const AGENT_B = 2n; // never approved, attests ch1
const AGENT_C = 3n; // approved, https agentURI (not fetched)
const AGENT_D = 4n; // approved, registration served with a flipped byte
const AGENT_E = 5n; // attests ch1 before it is approved

// ---------- IPFS fixtures ----------

const files = new Map<string, Uint8Array>(); // CIDv1 string -> bytes
const tampered = new Set<string>();
let ipfsHits: string[] = [];

async function put(json: unknown): Promise<CID> {
  const bytes = new TextEncoder().encode(JSON.stringify(json));
  const cid = CID.create(1, raw.code, await sha256.digest(bytes));
  files.set(cid.toString(), bytes);
  return cid;
}

const ipfsFetch = (async (input: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.origin !== GATEWAY) throw new Error(`unexpected fetch ${url.origin}`);
  ipfsHits.push(url.pathname);
  const cid = CID.parse(url.pathname.split('/')[2]!).toV1();
  const bytes = files.get(cid.toString());
  if (!bytes) return new Response('not found', { status: 404 });
  const served = tampered.has(cid.toString()) ? bytes.map((b, i) => (i === 0 ? b ^ 1 : b)) : bytes;
  const { writer, out } = CarWriter.create([cid]);
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const c of out) chunks.push(c);
  })();
  await writer.put({ cid, bytes: served });
  await writer.close();
  await done;
  return new Response(Buffer.concat(chunks), { headers: { 'content-type': 'application/vnd.ipld.car; version=1' } });
}) as typeof fetch;

// ---------- chain ----------

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let deployer: Address;
let ident: Address, rep: Address, usdc: Address, reg: Address, pool: Address;
let regA: CID, regD: CID;

async function deploy(name: string, args: unknown[] = []): Promise<Address> {
  const a = artifact(name);
  const hash = await client.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: deployer });
  return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
}

async function send(address: Address, name: string, functionName: string, args: unknown[] = []) {
  const hash = await client.writeContract({ address, abi: artifact(name).abi, functionName, args, account: deployer });
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
}

beforeAll(async () => {
  const port = await freePort();
  anvil = Instance.anvil({ port, host: '127.0.0.1', binary: process.env.ANVIL_BIN ?? 'anvil' });
  await anvil.start();
  client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(`http://127.0.0.1:${port}`) })
    .extend(publicActions)
    .extend(walletActions);
  [deployer] = await client.getAddresses();

  ident = await deploy('MockIdentity');
  rep = await deploy('MockReputation');
  usdc = await deploy('MockUSDC');
  reg = await deploy('ReviewRegistry', [ident]);
  pool = await deploy('BountyPool', [deployer, usdc, reg, rep]);

  regA = await put({
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'Blossom Labs DAppNode reviewer',
    description: 'Reviews DAppNode releases.',
    image: 'ipfs://bafyimage',
    services: [
      { name: 'web', endpoint: 'https://reviewer.example/' },
      { name: 'x402', endpoint: 'https://reviewer.example/review', version: '2' },
      { name: 'evil', endpoint: 'javascript:alert(1)' },
    ],
    extra: { ignored: true },
  });
  regD = await put({ name: 'Tampered reviewer', services: [{ name: 'x402', endpoint: 'https://tampered.example/review' }] });
  tampered.add(regD.toString());

  const uris: Record<string, string> = {
    [String(AGENT_A)]: `ipfs://${regA}`,
    [String(AGENT_B)]: 'ipfs://bafyunapproved',
    [String(AGENT_C)]: 'https://agent-c.example/registration.json',
    [String(AGENT_D)]: `ipfs://${regD}`,
  };
  uris[String(AGENT_E)] = 'ipfs://bafyagente';
  for (const id of [AGENT_A, AGENT_B, AGENT_C, AGENT_D, AGENT_E]) {
    await send(ident, 'MockIdentity', 'setAgent', [id, deployer]);
    await send(ident, 'MockIdentity', 'setAgentURI', [id, uris[String(id)]]);
  }
  for (const id of [AGENT_A, AGENT_C, AGENT_D]) await send(pool, 'BountyPool', 'approveReviewer', [id, true]);
  await send(pool, 'BountyPool', 'setCap', [2, USDC(30)]);
  await send(pool, 'BountyPool', 'setCap', [1, USDC(10)]);
  await send(pool, 'BountyPool', 'setCap', [0, USDC(3)]);
  await send(usdc, 'MockUSDC', 'mint', [deployer, USDC(100)]);
  await send(usdc, 'MockUSDC', 'approve', [pool, USDC(100)]);
  await send(pool, 'BountyPool', 'fund', [USDC(50)]);

  await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_A, 0, 'ipfs://report-a']);
  await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_B, 0, 'ipfs://report-b']);
}, 120_000);
afterAll(() => anvil?.stop());

const kv = memoryKv();
const logs: string[] = [];
const deps = (over: Record<string, unknown> = {}) => ({
  kv,
  client,
  addresses: { registry: reg, pool, reputation: rep, fromBlock: 0n },
  chunkSize: 5n, // several chunks over the fixture
  confirmations: 0n,
  ipfs: { gateway: GATEWAY, fetch: ipfsFetch, timeoutMs: 2_000 },
  log: (m: string) => logs.push(m),
  ...over,
});
const env = (k: string) =>
  ({ REVIEW_REGISTRY: reg, BOUNTY_POOL: pool, REPUTATION_REGISTRY: rep, REVIEW_INDEX_FROM_BLOCK: '0' })[k];
const app = () => createServer(env, { kv, fetch: ipfsFetch });
const getJson = async (path: string) => {
  const res = await app().request(path);
  return { status: res.status, body: (await res.json()) as any };
};

describe('review routes before the first run', () => {
  it('answer 503 until the index has run', async () => {
    expect((await getJson(`/api/reviews/${ch1}`)).status).toBe(503);
    expect((await getJson('/api/reviewers')).status).toBe(503);
    expect((await getJson('/api/pool')).status).toBe(503);
    expect((await getJson(`/api/claims/${ch1}`)).status).toBe(503);
  });

  it('reject a contenthash that is not hex bytes', async () => {
    expect((await getJson('/api/reviews/0xzz')).status).toBe(400);
    expect((await getJson('/api/reviews/abc')).status).toBe(400);
    expect((await getJson(`/api/claims/0x${'a'.repeat(3)}`)).status).toBe(400);
  });
});

describe('review index', () => {
  it('serves an approved reviewer\'s attestation; an unapproved attester only counts as unvetted', async () => {
    await refreshReviewIndex(deps());
    const r = await getJson(`/api/reviews/${ch1}`);
    expect(r.status).toBe(200);
    expect(r.body.reviews).toHaveLength(1);
    expect(r.body.reviews[0]).toMatchObject({
      agentId: '1',
      verdict: 'pass',
      reportURI: 'ipfs://report-a',
      approvedAtAttestation: true,
      covered: true,
      missed: false,
      closed: false,
    });
    expect(r.body.unvetted).toBe(1);
    expect(r.body.skipped).toBe(0);
    expect(typeof r.body.indexedAt).toBe('number');
  });

  it('a release nobody attested has an empty list once the index has run', async () => {
    const r = await getJson(`/api/reviews/${chNone}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ reviews: [], unvetted: 0, skipped: 0 });
    expect((await getJson(`/api/claims/${chNone}`)).body).toEqual([]);
  });

  it('lists approved reviewers only, with CID-checked registration fields from an allow-list', async () => {
    const { status, body } = await getJson('/api/reviewers');
    expect(status).toBe(200);
    expect(body.map((x: any) => x.agentId)).toEqual(['1', '3', '4']);
    const a = body[0];
    expect(a).toMatchObject({ agentId: '1', owner: deployer, agentURI: `ipfs://${regA}`, approved: true });
    expect(a.reputation).toEqual({ count: 0, value: 0 });
    expect(a.pool).toEqual({ missed: 0, feedbackFailed: 0 });
    expect(a.registration).toEqual({
      name: 'Blossom Labs DAppNode reviewer',
      description: 'Reviews DAppNode releases.',
      endpoints: [
        { name: 'web', url: 'https://reviewer.example/' },
        { name: 'x402', url: 'https://reviewer.example/review', version: '2' },
      ],
    });
    expect(a.recent).toEqual([expect.objectContaining({ contenthash: ch1, verdict: 'pass' })]);
    // https agentURI: the URI only, nothing fetched
    expect(body[1].agentURI).toBe('https://agent-c.example/registration.json');
    expect(body[1].registration).toBeUndefined();
    expect(ipfsHits.some((p) => p.includes('agent-c'))).toBe(false);
    // a registration whose bytes do not match its CID is not used
    expect(body[2].agentURI).toBe(`ipfs://${regD}`);
    expect(body[2].registration).toBeUndefined();
    expect(logs.some((m) => /agent 4: registration/.test(m))).toBe(true);
  });

  it('serves the pool balance and caps as decimal strings', async () => {
    expect((await getJson('/api/pool')).body).toEqual({
      balance: String(USDC(50)),
      caps: { critical: String(USDC(30)), high: String(USDC(10)), medium: String(USDC(3)) },
      indexedAt: expect.any(Number),
    });
  });

  it('picks up new claims and attestations on the next run; spam attestations create no entries (I1)', async () => {
    const spam = Array.from({ length: 5 }, (_, i) => `0xe30101701220${(i + 16).toString(16).repeat(32)}` as Hex);
    for (const ch of spam) await send(reg, 'ReviewRegistry', 'attest', [ch, AGENT_B, 0, 'ipfs://spam']);
    await send(pool, 'BountyPool', 'claim', [releaseHash(ch1), `0x${'11'.repeat(32)}`]);
    await send(reg, 'ReviewRegistry', 'attest', [ch2, AGENT_C, 1, 'ipfs://report-c']);
    await refreshReviewIndex(deps({ maxUnvettedPerRun: 0 }));
    for (const ch of spam) {
      expect((await kv.get(releaseKey(pool, releaseHash(ch)))).value).toBeNull();
      expect((await getJson(`/api/reviews/${ch}`)).body).toMatchObject({ reviews: [], unvetted: 0 });
    }
    const entries = [];
    for await (const e of kv.list({ prefix: releasesPrefix(pool) })) entries.push(e.key);
    expect(entries).toHaveLength(2); // ch1 and ch2 only
    const claims = await getJson(`/api/claims/${ch1}`);
    expect(claims.status).toBe(200);
    expect(claims.body).toEqual([expect.objectContaining({ id: '0', claimant: deployer, status: 'pending', releaseHash: releaseHash(ch1) })]);
    const r2 = await getJson(`/api/reviews/${ch2}`);
    expect(r2.body.reviews).toEqual([expect.objectContaining({ agentId: '3', verdict: 'problems', covered: false })]);

    await send(pool, 'BountyPool', 'reject', [0n, 'ipfs://why']);
    await refreshReviewIndex(deps());
    expect((await getJson(`/api/claims/${ch1}`)).body[0].status).toBe('rejected');
  });

  it('keeps the true open-claim count when the stored list is capped (M4)', async () => {
    await send(pool, 'BountyPool', 'claim', [releaseHash(ch1), `0x${'12'.repeat(32)}`]);
    await send(pool, 'BountyPool', 'claim', [releaseHash(ch1), `0x${'13'.repeat(32)}`]);
    await refreshReviewIndex(deps({ maxClaims: 1 }));
    const claims = (await getJson(`/api/claims/${ch1}`)).body;
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ id: '2', status: 'pending' });
    expect((await getJson(`/api/reviews/${ch1}`)).body.openClaims).toBe(2);
  });

  it('serves review counts for many releases in one request (M5)', async () => {
    const { status, body } = await getJson(`/api/reviews?ch=${ch1}&ch=${ch2}&ch=${chNone}`);
    expect(status).toBe(200);
    expect(body).toEqual({
      [ch1]: { reviews: 1, covered: true, openClaims: 2 },
      [ch2]: { reviews: 1, covered: false, openClaims: 0 },
      [chNone]: { reviews: 0, covered: false, openClaims: 0 },
    });
    expect((await getJson('/api/reviews')).status).toBe(400);
    expect((await getJson(`/api/reviews?ch=0xzz`)).status).toBe(400);
    // at most 50 per request, so a batch URL stays near 4 KB (the client chunks longer lists)
    const fifty = Array.from({ length: 50 }, () => `ch=${ch1}`).join('&');
    expect((await getJson(`/api/reviews?${fifty}`)).status).toBe(200);
    const many = Array.from({ length: 51 }, () => `ch=${ch1}`).join('&');
    expect((await getJson(`/api/reviews?${many}`)).status).toBe(400);
  });

  it('a revoked reviewer leaves /api/reviewers (M6)', async () => {
    await send(pool, 'BountyPool', 'approveReviewer', [AGENT_C, false]);
    await refreshReviewIndex(deps());
    expect((await getJson('/api/reviewers')).body.map((x: any) => x.agentId)).toEqual(['1', '4']);
  });

  it('an approval marks every release due; the re-read lists the newly approved agent (M6)', async () => {
    const never = { maxAgeMs: 1e12 }; // only due flags trigger reads
    await send(reg, 'ReviewRegistry', 'attest', [ch1, AGENT_E, 0, 'ipfs://report-e']);
    await refreshReviewIndex(deps(never));
    let r = (await getJson(`/api/reviews/${ch1}`)).body;
    expect(r.reviews.map((x: any) => x.agentId)).toEqual(['1']);
    expect(r.unvetted).toBe(2);
    await client.increaseTime({ seconds: 60 }); // approval in a later second than the attestation
    await send(pool, 'BountyPool', 'approveReviewer', [AGENT_E, true]);
    await refreshReviewIndex(deps(never));
    r = (await getJson(`/api/reviews/${ch1}`)).body;
    expect(r.reviews.find((x: any) => x.agentId === '5')).toMatchObject({ approvedAtAttestation: false });
    expect(r.unvetted).toBe(1);
  });

  it('indexes only blocks at least `confirmations` deep', async () => {
    const fresh = memoryKv();
    await refreshReviewIndex(deps({ kv: fresh, confirmations: 100_000n }));
    const res = await createServer(env, { kv: fresh }).request(`/api/reviews/${ch1}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).reviews).toEqual([]);
  });

  it('answers 503 until the scan has reached the head once (M1)', async () => {
    const fresh = memoryKv();
    let calls = 0;
    const flaky = {
      ...client,
      getLogs: async (a: any) => {
        if (++calls > 2) throw new Error('rpc down');
        return client.getLogs(a);
      },
    };
    await refreshReviewIndex(deps({ kv: fresh, client: flaky }));
    const srv = createServer(env, { kv: fresh });
    for (const path of [`/api/reviews/${ch1}`, '/api/reviewers', '/api/pool', `/api/claims/${ch1}`, `/api/reviews?ch=${ch1}`]) {
      const res = await srv.request(path);
      expect(res.status).toBe(503);
      expect(((await res.json()) as any).message).toMatch(/catching up/);
    }
    await refreshReviewIndex(deps({ kv: fresh }));
    expect((await srv.request(`/api/reviews/${ch1}`)).status).toBe(200);
  });

  it('does not run while another run holds the lease', async () => {
    const fresh = memoryKv();
    await withLease(fresh, REVIEW_INDEX_LEASE, 60_000, async () => {
      expect(await refreshReviewIndex(deps({ kv: fresh }))).toEqual({ ran: false });
    });
  });

  it('the cron body logs a redacted failure instead of throwing', async () => {
    const out: string[] = [];
    const bad = (k: string) => ({ ...{ RPC_URL_ARB: 'http://127.0.0.1:1/v2/KEY?dkey=SECRET' }, REVIEW_REGISTRY: reg, BOUNTY_POOL: pool, REPUTATION_REGISTRY: rep })[k];
    await runReviewIndex(bad, memoryKv(), { log: (m) => out.push(m) });
    expect(out.join('\n')).toMatch(/review-index/);
    expect(out.join('\n')).not.toMatch(/SECRET|KEY|127\.0\.0\.1:1/);
  });
});

describe('coverage windows', () => {
  it('a covered window that ends triggers a re-read (M6)', async () => {
    const before = (await getJson(`/api/reviews/${ch1}`)).body.reviews.find((x: any) => x.agentId === '1');
    expect(before.covered).toBe(true);
    await client.increaseTime({ seconds: 91 * 86_400 });
    await client.mine({ blocks: 1 });
    await refreshReviewIndex(deps({ maxAgeMs: 1e12, now: () => (before.coveredUntil + 1) * 1000 }));
    const after = (await getJson(`/api/reviews/${ch1}`)).body.reviews.find((x: any) => x.agentId === '1');
    expect(after.covered).toBe(false);
  });
});

describe('parseRegistration', () => {
  const enc = (x: unknown) => new TextEncoder().encode(typeof x === 'string' ? x : JSON.stringify(x));
  it('keeps only bounded name, description and http(s) endpoints', () => {
    expect(parseRegistration(enc({ name: 'x'.repeat(200), endpoints: [{ name: 'a', endpoint: 'http://ok.example' }, { endpoint: 'ftp://no' }, 5] }))).toEqual({
      name: 'x'.repeat(80),
      endpoints: [{ name: 'a', url: 'http://ok.example' }],
    });
    expect(parseRegistration(enc('not json'))).toBeUndefined();
    // zero-width, direction marks and bidi isolates are removed (M3)
    expect(parseRegistration(enc({ name: 'Re\u200bview\u200f\u202eer\u2066', endpoints: [] }))).toEqual({ name: 'Reviewer', endpoints: [] });
    expect(displayURI('https://a.example/\u202egnp.exe\u200b')).toBe('https://a.example/gnp.exe');
    expect(displayURI('x'.repeat(600))).toBe(`${'x'.repeat(512)}…`);
    expect(parseRegistration(enc([1, 2]))).toBeUndefined();
  });
});

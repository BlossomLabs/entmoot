// Package index cron and package routes. Offline: local anvil with the real PackageControllers from
// contracts/out (`forge build --root contracts`), and a fake IPFS trustless gateway serving CARs of
// releases built here (CIDv0 and CIDv1), so every byte the index uses is CID-checked for real.
import { readFileSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { join } from 'node:path';
import { CarWriter } from '@ipld/car';
import * as dagPB from '@ipld/dag-pb';
import { UnixFS } from 'ipfs-unixfs';
import { exporter } from 'ipfs-unixfs-exporter';
import { importer } from 'ipfs-unixfs-importer';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, bytesToHex, createPublicClient, createWalletClient, http } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../../api/app.ts';
import { avatarCache } from '../../api/packages/routes.ts';
import { withLease } from '../../api/kv.ts';
import { fetchVerifiedFile } from '../../api/ipfs.ts';
import { PACKAGE_INDEX_LEASE, type PackageCard, avatarKey, cardKey, cursorKey, pendingKey, refreshPackageIndex } from '../../api/packages/index-job.ts';
import { deployPackageStack } from '../../mirror/fork.ts';
import { memoryKv } from './memory-kv.ts';

const GATEWAY = 'https://gateway.ipfs.dappnode.io';
const CONTROLLER_ABI = JSON.parse(readFileSync(join(import.meta.dirname, '../../contracts/out/PackageController.sol/PackageController.json'), 'utf8')).abi as Abi;

// ---------- IPFS fixtures ----------

const blocks = new Map<string, { cid: CID; bytes: Uint8Array }>(); // by multihash
const mh = (cid: CID) => bytesToHex(cid.multihash.bytes);
const localStore = {
  put: async (cid: CID, bytes: Uint8Array) => (blocks.set(mh(cid), { cid, bytes }), cid),
  async *get(cid: CID) {
    const b = blocks.get(mh(cid));
    if (!b) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
    yield b.bytes;
  },
};

type Release = { root: CID; contenthash: Hex; files: Record<string, CID> };
async function release(files: Record<string, Uint8Array | string>, v: 0 | 1): Promise<Release> {
  const source = Object.entries(files).map(([path, c]) => ({ path, content: typeof c === 'string' ? new TextEncoder().encode(c) : c }));
  let root: CID | undefined;
  const out: Record<string, CID> = {};
  for await (const e of importer(source, localStore as any, { wrapWithDirectory: true, cidVersion: v, rawLeaves: v === 1 })) {
    if (e.path && e.path in files) out[e.path] = e.cid as any;
    root = e.cid as any;
  }
  // v0 releases carry the raw CIDv0 bytes (the multihash) in the contenthash, like old APM imports
  const bytes = v === 0 ? root!.bytes : root!.toV1().bytes;
  return { root: root!, contenthash: `0xe301${bytesToHex(bytes).slice(2)}`, files: out };
}

const png = (n: number, seed: number) => {
  const b = new Uint8Array(n);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
};
const manifest = (o: unknown) => JSON.stringify(o);

const failing = new Set<string>(); // root CIDs (v1 string) whose requests time out
const tampered = new Set<string>(); // CIDs (v1 string) whose own block is served with a flipped byte
let ipfsHits: string[] = [];
let ipfsDelayMs = 0;
let onIpfs: (() => void | Promise<void>) | undefined;

const ipfsFetch = (async (input: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.origin !== GATEWAY) throw new Error(`unexpected fetch ${url.origin}`);
  ipfsHits.push(decodeURIComponent(url.pathname));
  await onIpfs?.();
  if (ipfsDelayMs) await new Promise((r) => setTimeout(r, ipfsDelayMs));
  if (url.searchParams.get('format') !== 'car') return new Response('trustless only', { status: 400 });
  const [, , cidStr, ...rest] = url.pathname.split('/');
  let cid: CID;
  try {
    cid = CID.parse(cidStr);
  } catch {
    return new Response('bad cid', { status: 400 });
  }
  if (failing.has(cid.toV1().toString())) {
    await new Promise((r) => setTimeout(r, 5));
    throw new DOMException('The operation timed out.', 'TimeoutError');
  }
  const path = rest.map(decodeURIComponent).join('/');
  // dag-scope=entity: the blocks on the path plus the whole file (all blocks if the DAG cannot be walked)
  const used = new Set<string>();
  const recording = {
    async *get(c: CID) {
      used.add(mh(c));
      yield* localStore.get(c);
    },
  };
  let entry: any;
  try {
    entry = await exporter(path ? `${cid}/${path}` : cid, recording as any);
  } catch {
    return new Response('not found', { status: 404 });
  }
  try {
    if (entry.type === 'file' || entry.type === 'raw') for await (const _ of entry.content()) void _;
  } catch {
    for (const k of blocks.keys()) used.add(k);
  }
  const { writer, out } = CarWriter.create([cid]);
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const c of out) chunks.push(c);
  })();
  for (const [k, b] of blocks) {
    if (!used.has(k)) continue;
    let bytes = b.bytes;
    if (tampered.has(b.cid.toV1().toString())) {
      bytes = bytes.slice();
      bytes[bytes.length - 1] ^= 1;
    }
    await writer.put({ cid: b.cid, bytes });
  }
  await writer.close();
  await done;
  return new Response(Buffer.concat(chunks), { headers: { 'content-type': 'application/vnd.ipld.car; version=1' } });
}) as typeof fetch;

const manifestHits = () => ipfsHits.filter((p) => p.endsWith('/dappnode_package.json'));

// ---------- chain ----------

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let wallet: any;
let bot: Address;
let controllers: { dnp: Address; public: Address };

async function tx(ns: 'dnp' | 'public', functionName: string, args: unknown[]) {
  const hash = await wallet.writeContract({ address: controllers[ns], abi: CONTROLLER_ABI, functionName, args, account: bot, chain: foundry });
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
}

let relA4: Release;
let relA1: Release, relA2: Release, relA3: Release, relB: Release, relG: Release, relX: Release;
const A2_AVATAR = png(300_000, 2); // more than one 256 KiB chunk

beforeAll(async () => {
  const port = await new Promise<number>((res) => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
  anvil = Instance.anvil({ port, host: '127.0.0.1', hardfork: 'Cancun', binary: process.env.ANVIL_BIN ?? 'anvil' });
  await anvil.start();
  const url = `http://127.0.0.1:${port}`;
  client = createPublicClient({ chain: foundry, transport: http(url) });
  [bot] = await createWalletClient({ chain: foundry, transport: http(url) }).getAddresses();
  wallet = createWalletClient({ account: bot, chain: foundry, transport: http(url) });
  ({ controllers } = (await deployPackageStack(wallet, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: [bot] })) as any);

  relA1 = await release({ 'dappnode_package.json': manifest({ name: 'alpha', shortDescription: 'Alpha one' }), 'avatar.png': png(64, 1) }, 1);
  relA2 = await release(
    { 'dappnode_package.json': manifest({ name: 'alpha', shortDescription: '  Alpha two  ', categories: ['Blockchain'], description: 'long', links: { x: 1 } }), 'avatar.png': A2_AVATAR },
    1,
  );
  relA3 = await release({ 'dappnode_package.json': manifest({ shortDescription: 'Alpha three' }), 'avatar.png': png(64, 3) }, 1);
  relB = await release(
    {
      'dappnode_package.json': manifest({
        shortDescription: ` ${'b'.repeat(300)} `,
        categories: ['ok', 'x'.repeat(41), 5, null, 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10'],
        avatar: '/ipfs/QmNotUsed',
      }),
      'avatar.png': png(80, 4),
    },
    0,
  );
  relG = await release({ 'dappnode_package.json': manifest({ name: 'gamma', categories: 'not-an-array' }), 'docker-compose.yml': 'services: {}' }, 1);
  relX = await release({ 'notes.txt': 'not an image' }, 1);
  relA4 = await release({ 'dappnode_package.json': manifest({ shortDescription: 'Alpha four' }) }, 1);

  await tx('dnp', 'createPackage', ['alpha', bot, []]);
  await tx('dnp', 'publish', ['alpha', '1.0.0', relA1.contenthash]);
  await tx('dnp', 'setTag', ['alpha', 'latest', '1.0.0']);
  await tx('dnp', 'publish', ['alpha', '1.0.1', relA2.contenthash]);
  await tx('dnp', 'setTag', ['alpha', 'quickbeam', '1.0.0']);
  await tx('dnp', 'setTag', ['alpha', 'latest', '1.0.1']); // last TagSet wins
  await tx('dnp', 'createPackage', ['beta', bot, []]);
  await tx('dnp', 'publish', ['beta', '2.0.0', relB.contenthash]);
  await tx('dnp', 'setTag', ['beta', 'latest', '2.0.0']);
  await tx('public', 'createPackage', ['gamma', bot, []]);
  await tx('public', 'publish', ['gamma', '0.1.0', relG.contenthash]);
  await tx('public', 'setTag', ['gamma', 'latest', '0.1.0']);
}, 120_000);
afterAll(() => anvil?.stop());

const kv = memoryKv();
const logs: string[] = [];
const deps = (over: Record<string, unknown> = {}) => ({
  kv,
  client,
  controllers: { dnp: controllers.dnp, public: controllers.public },
  fromBlock: 0n,
  chunkSize: 4n, // several chunks over the fixture, so tags and versions cross chunk boundaries
  confirmations: 0n,
  ipfs: { gateway: GATEWAY, fetch: ipfsFetch, timeoutMs: 2_000 },
  log: (m: string) => logs.push(m),
  ...over,
});
const env = (k: string) => ({ PACKAGE_CONTROLLER_DNP: controllers.dnp, PACKAGE_CONTROLLER_PUBLIC: controllers.public })[k];
const app = () => createServer(env, { kv, fetch: ipfsFetch });
const getJson = async (path: string) => {
  const res = await app().request(path);
  return { status: res.status, body: (await res.json()) as any };
};

describe('package index', () => {
  it('builds cards from controller events and CID-checked manifests', async () => {
    const { updated } = await refreshPackageIndex(deps());
    expect(updated).toBe(3);
    const dnp = await getJson('/api/packages?ns=dnp');
    expect(dnp.status).toBe(200);
    expect(dnp.body).toEqual([
      {
        ns: 'dnp',
        name: 'alpha',
        shortDescription: 'Alpha two',
        categories: ['Blockchain'],
        avatarCid: relA2.files['avatar.png'].toString(),
        latest: '1.0.1',
        quickbeam: '1.0.0',
        versions: 2,
      },
      {
        ns: 'dnp',
        name: 'beta',
        shortDescription: 'b'.repeat(280),
        categories: ['ok', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'],
        avatarCid: relB.files['avatar.png'].toString(),
        latest: '2.0.0',
        versions: 1,
      },
    ] satisfies PackageCard[]);
  });

  it('a manifest with no shortDescription and a release with no avatar.png still yield a card', async () => {
    const pub = await getJson('/api/packages?ns=public');
    expect(pub.body).toEqual([{ ns: 'public', name: 'gamma', categories: [], latest: '0.1.0', versions: 1 }]);
  });

  it('serves one package with its versions', async () => {
    const one = await getJson('/api/packages/dnp/alpha');
    expect(one.status).toBe(200);
    expect(one.body.name).toBe('alpha');
    expect(one.body.versionsList).toEqual([
      { version: '1.0.0', contenthash: relA1.contenthash, index: 0 },
      { version: '1.0.1', contenthash: relA2.contenthash, index: 1 },
    ]);
    expect((await app().request('/api/packages/dnp/nope')).status).toBe(404);
    expect((await app().request('/api/packages/other/alpha')).status).toBe(400);
    expect((await app().request('/api/packages?ns=other')).status).toBe(400);
  });

  it('a second run with no new events fetches no manifests', async () => {
    ipfsHits = [];
    const { updated } = await refreshPackageIndex(deps());
    expect(updated).toBe(0);
    expect(manifestHits()).toEqual([]);
    // only gamma's missing avatar.png is asked again (a gateway 404 is retried before it counts as absent)
    expect(ipfsHits).toEqual([`/ipfs/${relG.root}/avatar.png`]);
  });

  it('does not run while another run holds the lease', async () => {
    const held = await withLease(kv, PACKAGE_INDEX_LEASE, 60_000, async () => {
      ipfsHits = [];
      return refreshPackageIndex(deps({ client: { getBlockNumber: () => Promise.reject(new Error('must not be called')) } }));
    });
    expect(held).toEqual({ ran: true, value: { updated: 0 } });
    expect(ipfsHits).toEqual([]);
  });

  it('an IPFS timeout keeps the previous card and the manifest is fetched on a later run', async () => {
    await tx('dnp', 'publish', ['alpha', '1.0.2', relA3.contenthash]);
    await tx('dnp', 'setTag', ['alpha', 'latest', '1.0.2']);
    failing.add(relA3.root.toV1().toString());
    ipfsHits = [];
    await refreshPackageIndex(deps());
    expect(manifestHits()).toEqual([`/ipfs/${relA3.root.toV1()}/dappnode_package.json`]);
    let alpha = (await getJson('/api/packages/dnp/alpha')).body;
    expect(alpha.shortDescription).toBe('Alpha two');
    expect(alpha.avatarCid).toBe(relA2.files['avatar.png'].toString());
    // chain facts still move on: only the manifest fields wait for IPFS
    expect(alpha.latest).toBe('1.0.2');
    expect(alpha.versionsList).toHaveLength(3);

    failing.clear();
    ipfsHits = [];
    const { updated } = await refreshPackageIndex(deps());
    expect(updated).toBe(1);
    expect(manifestHits()).toHaveLength(1);
    alpha = (await getJson('/api/packages/dnp/alpha')).body;
    expect(alpha.shortDescription).toBe('Alpha three');
    expect(alpha.avatarCid).toBe(relA3.files['avatar.png'].toString());
    expect(alpha.latest).toBe('1.0.2');
  });

  it('stores the cursor only after a whole chunk, and resumes from it', async () => {
    const kv2 = memoryKv();
    let calls = 0;
    const flaky = {
      getBlockNumber: () => client.getBlockNumber(),
      getLogs: (a: any) => (++calls === 2 ? Promise.reject(new Error('upstream https://arb.example/?dkey=SECRET down')) : client.getLogs(a)),
    };
    logs.length = 0;
    await refreshPackageIndex(deps({ kv: kv2, client: flaky, controllers: { dnp: controllers.dnp } }));
    expect((await kv2.get(cursorKey('dnp', controllers.dnp))).value).toBe('4'); // chunk [0, 3] done, [4, 7] failed
    expect(logs.join('\n')).not.toMatch(/SECRET|arb\.example/);
    await refreshPackageIndex(deps({ kv: kv2, controllers: { dnp: controllers.dnp } }));
    const full = await refreshPackageIndex(deps({ kv: kv2, controllers: { dnp: controllers.dnp } }));
    expect(full.updated).toBe(0);
    const head = await client.getBlockNumber();
    expect((await kv2.get(cursorKey('dnp', controllers.dnp))).value).toBe(String(head + 1n));
  });

  it('matches a tag to its version by ENS label (1-0-3 is 1.0.3)', async () => {
    await tx('dnp', 'publish', ['alpha', '1.0.3', relA4.contenthash]);
    await tx('dnp', 'setTag', ['alpha', 'latest', '1-0-3']);
    await refreshPackageIndex(deps());
    const alpha = (await getJson('/api/packages/dnp/alpha')).body;
    expect(alpha.latest).toBe('1.0.3');
    expect(alpha.shortDescription).toBe('Alpha four');
  });

  it('retries a gateway 404 on three runs before accepting the file as absent', async () => {
    const kv3 = memoryKv();
    const hits: number[] = [];
    for (let i = 0; i < 4; i++) {
      ipfsHits = [];
      await refreshPackageIndex(deps({ kv: kv3, controllers: { public: controllers.public } }));
      hits.push(ipfsHits.filter((h) => h === `/ipfs/${relG.root}/avatar.png`).length);
    }
    expect(hits).toEqual([1, 1, 1, 0]);
    expect((await kv3.get(pendingKey('public', controllers.public))).value ?? {}).toEqual({});
  });

  it('caps: an oversized manifest or a non-PNG avatar leaves those fields out; an oversized avatar keeps the manifest', async () => {
    const big = await release({ 'dappnode_package.json': manifest({ shortDescription: 'too big', pad: 'x'.repeat(300 * 1024) }), 'avatar.png': 'GIF89a not png' }, 1);
    const huge = await release({ 'dappnode_package.json': manifest({ shortDescription: 'Epsilon', categories: ['Tools'] }), 'avatar.png': png(1_100_000, 9) }, 1);
    await tx('public', 'createPackage', ['delta', bot, []]);
    await tx('public', 'publish', ['delta', '1.0.0', big.contenthash]);
    await tx('public', 'setTag', ['delta', 'latest', '1.0.0']);
    await tx('public', 'createPackage', ['epsilon', bot, []]);
    await tx('public', 'publish', ['epsilon', '1.0.0', huge.contenthash]);
    await tx('public', 'setTag', ['epsilon', 'latest', '1.0.0']);
    await refreshPackageIndex(deps());
    const cards = (await getJson('/api/packages?ns=public')).body;
    expect(cards.find((c: any) => c.name === 'delta')).toEqual({ ns: 'public', name: 'delta', categories: [], latest: '1.0.0', versions: 1 });
    expect(cards.find((c: any) => c.name === 'epsilon')).toEqual({ ns: 'public', name: 'epsilon', shortDescription: 'Epsilon', categories: ['Tools'], latest: '1.0.0', versions: 1 });
    // too large is final: not retried
    ipfsHits = [];
    await refreshPackageIndex(deps());
    expect(ipfsHits.filter((h) => h.includes(String(big.root)) || h.includes(String(huge.root)))).toEqual([]);
    // and the avatar route answers 413 for it
    await kv.set(avatarKey(huge.files['avatar.png']), true);
    expect((await app().request(`/api/avatar/${huge.files['avatar.png']}`)).status).toBe(413);
  });

  it('indexes only blocks at least `confirmations` deep', async () => {
    const kv4 = memoryKv();
    await refreshPackageIndex(deps({ kv: kv4, controllers: { public: controllers.public }, confirmations: 3n }));
    await tx('public', 'createPackage', ['zeta', bot, []]);
    await refreshPackageIndex(deps({ kv: kv4, controllers: { public: controllers.public }, confirmations: 3n }));
    expect((await kv4.get(cardKey('public', controllers.public, 'zeta'))).value).toBeNull();
    await client.request({ method: 'anvil_mine', params: ['0x3', '0x0'] } as any);
    await refreshPackageIndex(deps({ kv: kv4, controllers: { public: controllers.public }, confirmations: 3n }));
    expect((await kv4.get(cardKey('public', controllers.public, 'zeta'))).value).not.toBeNull();
  });

  it('stops fetching at the run deadline: unfetched packages stay pending, the cursor still moves, the next run catches up', async () => {
    const kv5 = memoryKv();
    ipfsDelayMs = 150;
    try {
      await refreshPackageIndex(deps({ kv: kv5, controllers: { dnp: controllers.dnp }, chunkSize: 50_000n, concurrency: 1, budgetMs: 100 }));
    } finally {
      ipfsDelayMs = 0;
    }
    const head = await client.getBlockNumber();
    expect((await kv5.get(cursorKey('dnp', controllers.dnp))).value).toBe(String(head + 1n));
    const pending = (await kv5.get<Record<string, any>>(pendingKey('dnp', controllers.dnp))).value ?? {};
    // alpha (first in log order) was fetched; beta was not started, so it waits with no failed attempt
    expect(pending.beta).toEqual({ contenthash: relB.contenthash, attempts: 0 });
    expect(((await kv5.get<any>(cardKey('dnp', controllers.dnp, 'alpha'))).value).card.shortDescription).toBe('Alpha four');
    expect(((await kv5.get<any>(cardKey('dnp', controllers.dnp, 'beta'))).value).card.shortDescription).toBeUndefined();
    await refreshPackageIndex(deps({ kv: kv5, controllers: { dnp: controllers.dnp } }));
    expect(((await kv5.get<any>(cardKey('dnp', controllers.dnp, 'beta'))).value).card.shortDescription).toBe('b'.repeat(280));
  });

  it('a run that lost its lease writes no cursor', async () => {
    const kv6 = memoryKv();
    onIpfs = async () => {
      await kv6.set(PACKAGE_INDEX_LEASE, 'someone else');
    };
    try {
      await refreshPackageIndex(deps({ kv: kv6, controllers: { dnp: controllers.dnp }, chunkSize: 50_000n }));
    } finally {
      onIpfs = undefined;
    }
    expect((await kv6.get(cursorKey('dnp', controllers.dnp))).value).toBeNull();
    expect((await kv6.get(cardKey('dnp', controllers.dnp, 'alpha'))).value).toBeNull();
  });

  it('a failed write for one package is logged and skipped; the others and the cursor go on', async () => {
    const base = memoryKv();
    const kv7 = {
      ...base,
      atomic: () => base.atomic(),
      set: (key: any, value: any, o?: any) => (key.includes('beta') ? Promise.reject(new Error('kv write failed')) : base.set(key, value, o)),
    };
    logs.length = 0;
    await refreshPackageIndex(deps({ kv: kv7, controllers: { dnp: controllers.dnp }, chunkSize: 50_000n }));
    const head = await client.getBlockNumber();
    expect((await base.get(cursorKey('dnp', controllers.dnp))).value).toBe(String(head + 1n));
    expect((await base.get(cardKey('dnp', controllers.dnp, 'alpha'))).value).not.toBeNull();
    expect(logs.join('\n')).toMatch(/dnp\/beta.*kv write failed/);
  });

  it('skips and logs a namespace without a controller', async () => {
    logs.length = 0;
    await refreshPackageIndex(deps({ kv: memoryKv(), controllers: { dnp: controllers.dnp } }));
    expect(logs.join('\n')).toMatch(/public.*skipped/);
  });
});

describe('GET /api/avatar/:cid', () => {
  it('serves CID-verified PNG bytes, immutable and nosniff', async () => {
    const res = await app().request(`/api/avatar/${relA2.files['avatar.png']}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(A2_AVATAR);
  });

  it('serves a CIDv0 avatar too', async () => {
    const res = await app().request(`/api/avatar/${relB.files['avatar.png']}`);
    expect(res.status).toBe(200);
  });

  it('404 for a CID that is not in the index, without fetching it', async () => {
    ipfsHits = [];
    const res = await app().request(`/api/avatar/${relX.files['notes.txt']}`);
    expect(res.status).toBe(404);
    expect(ipfsHits).toEqual([]);
  });

  it('502 when the bytes do not match the CID', async () => {
    const cid = relA2.files['avatar.png'];
    tampered.add(cid.toV1().toString());
    try {
      const res = await app().request(`/api/avatar/${cid}`);
      expect(res.status).toBe(502);
      expect(res.headers.get('cache-control')).toBeNull();
    } finally {
      tampered.clear();
    }
  });

  it('415 for bytes that are not a PNG', async () => {
    await kv.set(avatarKey(relX.files['notes.txt']), true);
    const res = await app().request(`/api/avatar/${relX.files['notes.txt']}`);
    expect(res.status).toBe(415);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('caches verified bytes per CID: a second request (v0 or v1 spelling) fetches nothing (M2)', async () => {
    const server = app();
    const cid = relA2.files['avatar.png'];
    ipfsHits = [];
    const first = await server.request(`/api/avatar/${cid}`);
    expect(first.status).toBe(200);
    expect(ipfsHits.length).toBeGreaterThan(0);
    ipfsHits = [];
    const again = await server.request(`/api/avatar/${cid.toV1()}`);
    expect(again.status).toBe(200);
    expect(again.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(again.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await again.arrayBuffer())).toEqual(A2_AVATAR);
    expect(ipfsHits).toEqual([]);
  });

  it('the avatar cache is bounded (M2)', () => {
    const c = avatarCache({ maxEntries: 2, maxBytes: 10 });
    c.set('a', new Uint8Array(4));
    c.set('b', new Uint8Array(4));
    c.get('a'); // a is now the most recent
    c.set('c', new Uint8Array(4)); // over 10 bytes: b (least recent) goes
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBeDefined();
    expect(c.get('c')).toBeDefined();
    c.set('d', new Uint8Array(1)); // over 2 entries: a goes
    expect(c.get('a')).toBeUndefined();
    c.set('huge', new Uint8Array(11)); // bigger than the whole cache: not kept
    expect(c.get('huge')).toBeUndefined();
  });

  it('avatar error logs redact IPFS_GATEWAY (M3)', async () => {
    const gw = 'gw.secret.test/k/SECRETKEY';
    const failing = (async (input: any) => {
      throw new Error(`cannot reach ${String(input)}`);
    }) as typeof fetch;
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(' '));
    try {
      const server = createServer((k) => (k === 'IPFS_GATEWAY' ? gw : env(k)), { kv, fetch: failing, log: true });
      const res = await server.request(`/api/avatar/${relB.files['avatar.png']}`);
      expect(res.status).toBe(502);
    } finally {
      console.error = orig;
    }
    expect(errors.join('\n')).toMatch(/avatar/);
    expect(errors.join('\n')).not.toContain('SECRETKEY');
  });

  it('400 for an invalid CID, 404 for an unknown one', async () => {
    expect((await app().request('/api/avatar/not-a-cid')).status).toBe(400);
    const unknown = CID.parse('bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy');
    await kv.set(avatarKey(unknown), true);
    expect((await app().request(`/api/avatar/${unknown}`)).status).toBe(404);
  });
});

describe('hostile DAGs', () => {
  const put = async (bytes: Uint8Array, codec: 'pb' | 'raw') => {
    const cid = CID.createV1(codec === 'pb' ? dagPB.code : raw.code, await sha256.digest(bytes));
    await localStore.put(cid, bytes);
    return cid;
  };
  const fileNode = (children: CID[], sizes: bigint[]) =>
    dagPB.encode(dagPB.prepare({ Data: new UnixFS({ type: 'file', blockSizes: sizes }).marshal(), Links: children.map((Hash, i) => ({ Hash, Tsize: Number(sizes[i]) })) }));
  const o = { gateway: GATEWAY, fetch: ipfsFetch, timeoutMs: 2_000 };

  it('rejects a file DAG nested deeper than the bound', async () => {
    let cid = await put(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'raw');
    for (let i = 0; i < 12; i++) cid = await put(fileNode([cid], [8n]), 'pb');
    await expect(fetchVerifiedFile(cid, '', 1 << 20, o)).rejects.toThrow(/deeper/);
  });

  it('rejects a file that links one block thousands of times', async () => {
    const leaf = await put(new Uint8Array([1]), 'raw');
    const cid = await put(fileNode(Array(3000).fill(leaf), Array(3000).fill(1n)), 'pb');
    await expect(fetchVerifiedFile(cid, '', 1 << 20, o)).rejects.toThrow(/blocks/);
  });

  it('rejects zero-length children', async () => {
    const leaf = await put(new Uint8Array([]), 'raw');
    const cid = await put(fileNode([leaf, leaf], [0n, 0n]), 'pb');
    await expect(fetchVerifiedFile(cid, '', 1 << 20, o)).rejects.toThrow(/zero-length/);
    await kv.set(avatarKey(cid), true);
    expect((await app().request(`/api/avatar/${cid}`)).status).toBe(502);
  });
});

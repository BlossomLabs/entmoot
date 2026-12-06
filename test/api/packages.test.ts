// Package index cron and package routes. Offline: local anvil with the real PackageControllers from
// contracts/out (`forge build --root contracts`), and a fake IPFS trustless gateway serving CARs of
// releases built here (CIDv0 and CIDv1), so every byte the index uses is CID-checked for real.
import { readFileSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { join } from 'node:path';
import { CarWriter } from '@ipld/car';
import { exporter } from 'ipfs-unixfs-exporter';
import { importer } from 'ipfs-unixfs-importer';
import { CID } from 'multiformats/cid';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, bytesToHex, createPublicClient, createWalletClient, http } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../../api/app.ts';
import { withLease } from '../../api/kv.ts';
import { PACKAGE_INDEX_LEASE, type PackageCard, cursorKey, refreshPackageIndex } from '../../api/packages/index-job.ts';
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

const ipfsFetch = (async (input: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.origin !== GATEWAY) throw new Error(`unexpected fetch ${url.origin}`);
  ipfsHits.push(decodeURIComponent(url.pathname));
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
  try {
    await exporter(path ? `${cid}/${path}` : cid, localStore as any);
  } catch {
    return new Response('not found', { status: 404 });
  }
  const { writer, out } = CarWriter.create([cid]);
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const c of out) chunks.push(c);
  })();
  for (const b of blocks.values()) {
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
    expect(ipfsHits).toEqual([]);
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

  it('502 when the bytes do not match the CID', async () => {
    const cid = relA1.files['avatar.png'];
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
    const res = await app().request(`/api/avatar/${relX.files['notes.txt']}`);
    expect(res.status).toBe(415);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('400 for an invalid CID, 404 for an unknown one', async () => {
    expect((await app().request('/api/avatar/not-a-cid')).status).toBe(400);
    const unknown = CID.parse('bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy');
    expect((await app().request(`/api/avatar/${unknown}`)).status).toBe(404);
  });
});

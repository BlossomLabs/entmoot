// The app's verified package reads (app/lib/packages.ts, app/lib/release.ts) against the local fork harness:
// ENSv2 + UnruggableEnsResolver + UniversalResolverV2 on L1, a PackageController tree on L2, the real
// Unruggable gateway serving storage proofs, the real SelfVerifier checking them.
//
// COLIBRI IS STUBBED HERE. Colibri verifies Ethereum mainnet only; it cannot follow a local anvil chain.
// The app's real transport (`colibriTransport` in app/lib/colibri.ts: method refusal, block pinning, revert
// passthrough, UnverifiedError) runs unchanged on top of a stub that replaces the Colibri client class.
// What the stub does:
//   - answers `getMethodSupport` like Colibri for the methods used here (eth_call, eth_blockNumber provable;
//     anything else unsupported, so the transport refuses it);
//   - refuses an eth_call whose block is not a hex block number it handed out as the head (so every call must
//     arrive pinned), and records every eth_call;
//   - forwards to the anvil node and reports reverts as EIP-1193 code 3 with the revert data, as Colibri does;
//   - can be told to fail every request (as Colibri does when a proof does not verify).
// What it does NOT do: any cryptographic check. No sync-committee signature, no Merkle proof of the call's
// state. The answers are whatever anvil returns. The storage proofs of the Arbitrum (here: self-rollup) state
// ARE real: the resolver checks them inside the call via the SelfVerifier, as on mainnet.
//
// IPFS: an in-memory trustless gateway (test/app/ipfs-fixture.ts) serves a release built with the real UnixFS
// importer; its directory CID is what the package's contenthash records.
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { type Address, type Hex, ccipRequest, createPublicClient, toHex, zeroAddress } from 'viem';
import { foundry } from 'viem/chains';
import { Ipfs, bytes } from '../app/ipfs-fixture';
import { type Env, type PackageTree, abis, dnsEncode, launch } from './setup';

const stub = vi.hoisted(() => {
  const state = {
    rpcUrl: '',
    fail: false,
    heads: new Set<string>(),
    calls: [] as { block: unknown }[],
  };
  class StubColibri {
    static async register_storage() {}
    static async reset_caches() {}
    async getMethodSupport(method: string) {
      return method === 'eth_call' || method === 'eth_blockNumber' ? 1 : 3;
    }
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (state.fail) throw new Error('stub: proof did not verify');
      if (method === 'eth_call') {
        const block = params?.[1];
        state.calls.push({ block });
        if (typeof block !== 'string' || !state.heads.has(block)) throw new Error(`stub: eth_call not pinned to a verified head (${String(block)})`);
      }
      const res = await fetch(state.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
      });
      const body = (await res.json()) as { result?: unknown; error?: { message: string; data?: string } };
      if (body.error) {
        if (typeof body.error.data === 'string' && body.error.data.startsWith('0x'))
          throw Object.assign(new Error(body.error.message), { code: 3, data: body.error.data });
        throw new Error(body.error.message);
      }
      if (method === 'eth_blockNumber') state.heads.add(body.result as string);
      return body.result;
    }
  }
  return { state, StubColibri };
});

vi.mock('@corpus-core/colibri-stateless', () => ({
  default: stub.StubColibri,
  Strategy: { VerifiedOnly: 'verified-only' },
  MethodType: { PROOFABLE: 1, UNPROOFABLE: 2, NOT_SUPPORTED: 3, LOCAL: 4 },
}));

// imported after the mock is registered (vi.mock is hoisted)
const { colibriTransport } = await import('../../app/lib/colibri.ts');
const { memoryStateStore } = await import('../../app/lib/colibri-state.ts');
const { resolveRelease, versionName } = await import('../../app/lib/packages.ts');
const { downloadFile, releaseFiles, releaseManifest } = await import('../../app/lib/release.ts');

const ROOT = 'dappnode.blossomlabs.eth';
const CHECKPOINT = toHex(new Uint8Array(32).fill(0x11));
const status = (steps: { id: string; status: string }[]) => Object.fromEntries(steps.map((s) => [s.id, s.status]));

let env: Env;
let tree: PackageTree;
const ipfs = new Ipfs();
const image = bytes(700_000, 9);
let release: Awaited<ReturnType<Ipfs['release']>>;
let older: Awaited<ReturnType<Ipfs['release']>>;

const client = (o: { ccipRead?: { request: typeof ccipRequest } } = {}) =>
  createPublicClient({
    chain: foundry,
    transport: colibriTransport({ checkpoint: CHECKPOINT, store: memoryStateStore() }),
    ...(o.ccipRead ? { ccipRead: o.ccipRead } : {}),
  });
const opts = () => ({ client: client() as any, universalResolver: env.ur as Address, ensResolver: env.resolver as Address });
const ipfsOpts = { fetch: ipfs.fetch, gateway: 'https://gw.test' };

async function pc(functionName: string, args: unknown[], account?: Address) {
  await env.send({ address: tree.controllers.dnp, abi: abis.packages, functionName, args, account: account ?? env.accounts.alice } as any);
  await env.commitL2();
}

beforeAll(async () => {
  env = await launch();
  stub.state.rpcUrl = env.rpcUrl;
  const { alice, bob } = env.accounts;
  release = await ipfs.release(
    {
      'dappnode_package.json': JSON.stringify({ name: 'prysm.dnp.dappnode.eth', shortDescription: 'Prysm beacon chain', upstreamVersion: 'v5.0.4' }),
      'prysm.tar.xz': image,
    },
    { chunk: 16 * 1024 },
  );
  older = await ipfs.release({ 'dappnode_package.json': JSON.stringify({ shortDescription: 'older' }) });
  tree = await env.newPackageTree(ROOT, ['dnp', 'public'], alice);
  await pc('createPackage', ['prysm', bob, []]);
  await pc('publishBatch', ['prysm', [
    { version: '3.0.28', contenthash: older.contenthash },
    { version: '3.0.29', contenthash: release.contenthash },
  ]], bob);
  await pc('setTag', ['prysm', 'latest', '3.0.29'], bob);
  await pc('setTag', ['prysm', 'quickbeam', '3.0.28'], bob);
  await pc('setText', ['prysm', 'description', 'Prysm'], bob);
  await pc('setVersionText', ['prysm', '3.0.29', 'security', 'audited by agent 7'], bob);
  await env.registerEthSub('blossomlabs', 'dappnode', alice);
  await env.send({
    address: env.resolver,
    abi: abis.resolver,
    functionName: 'setConfig',
    args: [dnsEncode(ROOT), 0n, tree.root, zeroAddress, dnsEncode(ROOT), true, zeroAddress],
    account: alice,
  });
}, 120_000);
afterAll(async () => {
  await env?.shutdown();
});

describe('verified release reads through the Colibri-shaped transport (stub Colibri, real storage proofs)', () => {
  test('version name, latest and the bare package name resolve to the same contenthash', async () => {
    stub.state.calls.length = 0;
    const byVersion = await resolveRelease('dnp', 'prysm', '3.0.29', opts());
    const byTag = await resolveRelease('dnp', 'prysm', 'latest', opts());
    const bare = await resolveRelease('dnp', 'prysm', undefined, opts());
    for (const r of [byVersion, byTag, bare]) {
      expect(r.contenthash).toBe(release.contenthash);
      expect(r.cid).toBe(release.dir.toString());
      expect(status(r.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
    }
    expect(byVersion.texts.security).toBe('audited by agent 7');
    expect(byTag.texts.version).toBe('3.0.29');
    expect(bare.texts.description).toBe('Prysm');
    // every eth_call (first legs and CCIP-Read callbacks) went through the stub, pinned to a head it handed out
    expect(stub.state.calls.length).toBeGreaterThan(0);
    for (const c of stub.state.calls) expect(stub.state.heads.has(c.block as string)).toBe(true);
  });

  test('one resolution pins all its calls, CCIP-Read callbacks included, to one verified head', async () => {
    stub.state.calls.length = 0;
    await env.mine(3n); // a fresh head, distinct from earlier ones
    await resolveRelease('dnp', 'prysm', '3.0.29', opts());
    const blocks = new Set(stub.state.calls.map((c) => c.block));
    // five first legs plus their callbacks
    expect(stub.state.calls.length).toBeGreaterThanOrEqual(10);
    expect(blocks.size).toBe(1);
  });

  test('a tag that points elsewhere resolves to its own release', async () => {
    const r = await resolveRelease('dnp', 'prysm', 'quickbeam', opts());
    expect(r.contenthash).toBe(older.contenthash);
    expect(r.texts.version).toBe('3.0.28');
    expect(versionName('dnp', 'prysm', 'quickbeam')).toBe(`quickbeam.prysm.dnp.${ROOT}`);
  });

  test('an unknown version is proven absent', async () => {
    const err = await resolveRelease('dnp', 'prysm', '9.9.9', opts()).catch((e) => e);
    expect(err?.message).toMatch(/no release/i);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
  });

  test('Colibri failing to verify: colibri failed, nothing later marked ok', async () => {
    stub.state.fail = true;
    try {
      const err = await resolveRelease('dnp', 'prysm', '3.0.29', opts()).catch((e) => e);
      expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
    } finally {
      stub.state.fail = false;
    }
  });

  test('an answer from any resolver other than ours is not Verified: proof failed', async () => {
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { ...opts(), ensResolver: env.verifier as Address }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
    expect(err.steps.find((x: { id: string }) => x.id === 'proof').detail).toMatch(/not Entmoot's resolver/);
  });

  test('a tampered gateway answer is refused by the resolver: proof failed', async () => {
    const tampering = {
      async request(p: Parameters<typeof ccipRequest>[0]) {
        const data = await ccipRequest(p);
        const b = Buffer.from(data.slice(2), 'hex');
        b[b.length - 40] ^= 0xff;
        return `0x${b.toString('hex')}` as Hex;
      },
    };
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: client({ ccipRead: tampering }) as any, universalResolver: env.ur, ensResolver: env.resolver }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
  });

  test('from the verified contenthash: file list, manifest and a CID-checked download', async () => {
    const r = await resolveRelease('dnp', 'prysm', 'latest', opts());
    const files = await releaseFiles(r.cid, ipfsOpts);
    expect(files.map((f) => [f.name, f.size])).toEqual([
      ['dappnode_package.json', expect.any(Number)],
      ['prysm.tar.xz', image.length],
    ]);
    const m = await releaseManifest(r.cid, ipfsOpts);
    expect(m).toEqual({ shortDescription: 'Prysm beacon chain', upstreamVersion: 'v5.0.4' });

    const got: Uint8Array[] = [];
    let closed = false;
    const sink = new WritableStream<Uint8Array>({ write: (c) => void got.push(c), close: () => void (closed = true) });
    const file = files.find((f) => f.name === 'prysm.tar.xz')!;
    await downloadFile(file.cid, file.name, () => {}, new AbortController().signal, { ...ipfsOpts, sink });
    expect(closed).toBe(true);
    expect(Buffer.concat(got)).toEqual(Buffer.from(image));
  });
});

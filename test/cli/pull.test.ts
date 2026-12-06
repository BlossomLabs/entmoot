// `entmoot pull` (cli/src/pull.ts) against the local fork harness: ENSv2 + UnruggableEnsResolver +
// UniversalResolverV2 on L1, a PackageController tree on L2, the real Unruggable gateway serving storage proofs,
// the real SelfVerifier checking them.
//
// COLIBRI IS STUBBED HERE, the same way as in test/e2e/app-packages.test.ts. Colibri verifies Ethereum mainnet
// only and cannot follow a local anvil chain. The CLI's real path runs unchanged on top of the stub:
// `colibriTransport` (method refusal, block pinning, revert passthrough, UnverifiedError), `resolveRelease`,
// `releaseFiles`, `downloadFile` and the CLI's on-disk Colibri state store. The local verifying stub:
//   - answers `getMethodSupport` like Colibri for eth_call and eth_blockNumber (anything else unsupported);
//   - refuses an eth_call whose block is not a head it handed out (every call must arrive pinned);
//   - forwards to anvil and reports reverts as EIP-1193 code 3 with the revert data, as Colibri does;
//   - can be told to fail every request (as Colibri does when a proof does not verify);
//   - records the storage the transport registers and the config each client was built with.
// It does NOT check sync-committee signatures or Merkle proofs: the answers are whatever anvil returns. The
// Arbitrum (here: self-rollup) storage proofs ARE real and checked inside the resolver call.
//
// IPFS: the in-memory trustless gateway of test/app/ipfs-fixture.ts. Docker: a stub `spawn`.
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import * as dagPB from '@ipld/dag-pb';
import { CID } from 'multiformats/cid';
import { type Address, toHex, zeroAddress } from 'viem';
import { Ipfs, bytes } from '../app/ipfs-fixture';
import { type Env, type PackageTree, abis, dnsEncode, launch } from '../e2e/setup';

const stub = vi.hoisted(() => {
  const state = {
    rpcUrl: '',
    fail: false,
    failMessage: 'stub: proof did not verify',
    heads: new Set<string>(),
    calls: [] as { method: string; block?: unknown }[],
    configs: [] as Record<string, unknown>[],
    storage: [] as unknown[],
  };
  class StubColibri {
    constructor(config: Record<string, unknown>) {
      state.configs.push(config);
    }
    static async register_storage(s: unknown) {
      state.storage.push(s);
    }
    static async reset_caches() {}
    async getMethodSupport(method: string) {
      return method === 'eth_call' || method === 'eth_blockNumber' ? 1 : 3;
    }
    async request({ method, params }: { method: string; params?: unknown[] }) {
      state.calls.push({ method, block: params?.[1] });
      if (state.fail) throw new Error(state.failMessage);
      if (method === 'eth_call') {
        const block = params?.[1];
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
const { pull, parseTarget, imageArchives } = await import('../../cli/src/pull.ts');
const { fileStateStore } = await import('../../cli/src/state.ts');

const ROOT = 'dappnode.blossomlabs.eth';
const NAME = `v3-0-29.prysm.dnp.${ROOT}`;
const CHECKPOINT = toHex(new Uint8Array(32).fill(0x11));
const IMAGE = 'prysm.dnp.dappnode.eth_3.0.29_linux-amd64.txz';
const ARM_IMAGE = 'prysm.dnp.dappnode.eth_3.0.29_linux-arm64.txz';
const DECOY = 'not-in-manifest.tar.xz';

let env: Env;
let tree: PackageTree;
const ipfs = new Ipfs();
const image = bytes(300_000, 9);
const armImage = bytes(200_000, 10);
const decoy = bytes(50_000, 11);
const manifest = JSON.stringify({
  name: 'prysm.dnp.dappnode.eth',
  version: '3.0.29',
  shortDescription: 'Prysm beacon chain',
  architectures: ['linux/amd64', 'linux/arm64'],
});
let release: Awaited<ReturnType<Ipfs['release']>>;
let older: Awaited<ReturnType<Ipfs['release']>>;
let hostile: Awaited<ReturnType<Ipfs['release']>>;
let oversize: Awaited<ReturnType<Ipfs['release']>>;
let work: string;

type Spawned = { cmd: string; args: string[]; opts: Record<string, unknown>; existed: Record<string, boolean> };

/** A stub `child_process.spawn` for docker: records calls and answers like `docker load`. */
function dockerStub(o: { missing?: boolean; code?: number; out?: (args: string[]) => string } = {}) {
  const calls: Spawned[] = [];
  const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
    const input = args[args.indexOf('--input') + 1];
    const dir = input ? input.slice(0, input.lastIndexOf('/')) : '';
    const existed = Object.fromEntries((dir && existsSync(dir) ? readdirSync(dir) : []).map((f) => [f, true]));
    calls.push({ cmd, args, opts, existed });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      if (o.missing) {
        child.emit('error', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }));
        return;
      }
      child.stdout.end(o.out ? o.out(args) : 'Loaded image: dappnode/prysm.dnp.dappnode.eth:3.0.29\n');
      child.stderr.end();
      setImmediate(() => child.emit('close', o.code ?? 0));
    });
    return child;
  };
  return { calls, spawn: spawn as any };
}

async function run(argv: string[], extra: Record<string, unknown> = {}) {
  let out = '';
  const docker = (extra.docker as ReturnType<typeof dockerStub>) ?? dockerStub();
  const code = await pull(argv, {
    universalResolver: env.ur as Address,
    ensResolver: env.resolver as Address,
    fetch: ipfs.fetch,
    gateway: 'https://gw.test',
    spawn: docker.spawn,
    cacheDir: join(work, 'cache'),
    tmpDir: join(work, 'tmp'),
    platform: 'linux/amd64',
    bakedCheckpoint: () => ({ root: CHECKPOINT, slot: 123, fetchedAt: '2026-12-01T00:00:00.000Z' }),
    write: (s: string) => void (out += s),
    ...extra,
  });
  return { code, out, docker };
}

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
      'dappnode_package.json': manifest,
      'docker-compose.yml': 'services: {}\n',
      [IMAGE]: image,
      [ARM_IMAGE]: armImage,
      [DECOY]: decoy,
    },
    { chunk: 16 * 1024 },
  );
  older = await ipfs.release({ 'dappnode_package.json': JSON.stringify({ shortDescription: 'older' }) });
  // no `architectures`, and an image.path naming a file that is not the R19 archive
  hostile = await ipfs.release({
    'dappnode_package.json': JSON.stringify({ name: 'prysm.dnp.dappnode.eth', version: '3.0.30', image: { path: DECOY } }),
    [DECOY]: decoy,
    'prysm.dnp.dappnode.eth_3.0.30_linux-amd64.txz': image,
  });
  oversize = await ipfs.release({
    'dappnode_package.json': JSON.stringify({ name: 'prysm.dnp.dappnode.eth', version: '3.0.31', architectures: ['linux/amd64'], pad: 'x'.repeat(600 * 1024) }),
    'prysm.dnp.dappnode.eth_3.0.31_linux-amd64.txz': image,
  });
  tree = await env.newPackageTree(ROOT, ['dnp', 'public'], alice);
  await pc('createPackage', ['prysm', bob, []]);
  await pc('publishBatch', ['prysm', [
    { version: '3.0.28', contenthash: older.contenthash },
    { version: '3.0.29', contenthash: release.contenthash },
    { version: '3.0.30', contenthash: hostile.contenthash },
    { version: '3.0.31', contenthash: oversize.contenthash },
  ]], bob);
  await pc('setTag', ['prysm', 'latest', '3.0.29'], bob);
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
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'entmoot-test-'));
  stub.state.calls.length = 0;
  stub.state.configs.length = 0;
  stub.state.storage.length = 0;
  stub.state.fail = false;
  stub.state.failMessage = 'stub: proof did not verify';
  ipfs.onPull = undefined;
  ipfs.tampered.clear();
  ipfs.requests.length = 0;
  return () => rmSync(work, { recursive: true, force: true });
});

/** A data block of the image (not its root, which the directory listing reads): tampering it fails the file check. */
function imageLeaf(): string {
  const root = dagPB.decode(ipfs.blocks.get(Ipfs.key(release.files[IMAGE]))!.bytes);
  return Ipfs.key(CID.asCID(root.Links[3].Hash)!);
}

const lineIndex = (out: string, re: RegExp) => out.split('\n').findIndex((l) => re.test(l));

describe('parseTarget', () => {
  test('full ENS names and ns/name/version name the same release', () => {
    expect(parseTarget(NAME)).toMatchObject({ ensName: NAME, ns: 'dnp', name: 'prysm', versionOrTag: '3-0-29', kind: 'version' });
    expect(parseTarget(`latest.prysm.dnp.${ROOT}`)).toMatchObject({ ensName: `latest.prysm.dnp.${ROOT}`, versionOrTag: 'latest', kind: 'tag' });
    expect(parseTarget(`prysm.public.${ROOT}`)).toEqual({ ensName: `prysm.public.${ROOT}`, ns: 'public', name: 'prysm' });
    expect(parseTarget('dnp/prysm/3.0.29').ensName).toBe(NAME);
    expect(parseTarget('dnp/prysm/latest').ensName).toBe(`latest.prysm.dnp.${ROOT}`);
    expect(parseTarget('dnp/prysm').ensName).toBe(`prysm.dnp.${ROOT}`);
  });

  test.each([
    ['../../etc/passwd'],
    ['dnp/prysm/../3.0.29'],
    ['dnp/prysm/..'],
    ['dnp\\prysm\\3.0.29'],
    [`v3-0-29.pry/sm.dnp.${ROOT}`],
    [`v3-0-29.prysm\u0007.dnp.${ROOT}`],
    [`v3-0-29.prysm‮.dnp.${ROOT}`],
    [`v3-0-29.Prysm.dnp.${ROOT}`],
    [`v3-0-29.prysm.other.${ROOT}`],
    [`a.v3-0-29.prysm.dnp.${ROOT}`],
    ['prysm.dnp.example.eth'],
    [''],
  ])('rejects %j', (input) => {
    expect(() => parseTarget(input)).toThrow();
  });
});

describe('entmoot pull (stub Colibri, real storage proofs)', () => {
  test('--out: prints the trust anchors and the checks in order, writes CID-checked files, no docker', async () => {
    const out = join(work, 'out');
    const { code, out: text, docker } = await run([NAME, '--out', out, '--prover', 'https://prover.test/x', '--checkpoint', CHECKPOINT]);
    expect(text).not.toMatch(/✗/);
    expect(code).toBe(0);
    // what is trusted
    expect(text).toContain(CHECKPOINT);
    expect(text).toMatch(/--checkpoint/);
    // only the prover's origin is printed
    expect(text).toContain('https://prover.test');
    expect(text).not.toContain('prover.test/x');
    expect(stub.state.configs[0]).toMatchObject({ trusted_checkpoint: CHECKPOINT, prover: ['https://prover.test/x'], proofStrategy: 'verified-only' });
    // the four checks, in order
    const colibri = lineIndex(text, /✓ Colibri/);
    const proof = lineIndex(text, /✓ Resolver proof/);
    const dir = lineIndex(text, /✓ Release directory/);
    const files = Object.keys(release.files).sort().map((f) => lineIndex(text, new RegExp(`✓ File .*${f.replace(/\./g, '\\.')}`)));
    expect(colibri).toBeGreaterThanOrEqual(0);
    expect(proof).toBeGreaterThan(colibri);
    expect(dir).toBeGreaterThan(proof);
    expect(text.split('\n')[dir]).toContain(release.dir.toString());
    for (const f of files) expect(f).toBeGreaterThan(dir);
    expect(files).toEqual([...files].sort((a, b) => a - b));
    // each file's CID printed, and the bytes on disk are the release's
    for (const [name, cid] of Object.entries(release.files)) expect(text.split('\n')[lineIndex(text, new RegExp(`✓ File .*${name.replace(/\./g, '\\.')}`))]).toContain(cid.toString());
    const target = join(out, NAME);
    expect(readdirSync(target).sort()).toEqual(Object.keys(release.files).sort());
    expect(Buffer.from(readFileSync(join(target, IMAGE)))).toEqual(Buffer.from(image));
    expect(readFileSync(join(target, 'dappnode_package.json'), 'utf8')).toBe(manifest);
    expect(docker.calls).toEqual([]);
    // every L1 read was pinned to a head the stub handed out
    for (const c of stub.state.calls.filter((c) => c.method === 'eth_call')) expect(stub.state.heads.has(c.block as string)).toBe(true);
    // Colibri state lives in the cache dir, namespaced by the checkpoint
    expect(stub.state.storage.length).toBeGreaterThan(0);
    expect(readdirSync(join(work, 'cache'))).toEqual([expect.stringMatching(/^colibri-[0-9a-f]{16}$/)]);
  });

  test('no --out: docker load runs only after every file verified, only on the manifest image for this platform', async () => {
    const docker = dockerStub();
    const { code, out: text } = await run([`latest.prysm.dnp.${ROOT}`], { docker });
    expect(code).toBe(0);
    expect(docker.calls).toHaveLength(1);
    const [call] = docker.calls;
    expect(call.cmd).toBe('docker');
    expect(call.args.slice(0, 2)).toEqual(['load', '--input']);
    expect(call.args[2].endsWith(`/${IMAGE}`)).toBe(true);
    expect(call.opts.shell).toBeFalsy();
    // all files were verified and in place when docker ran; no partial files
    expect(Object.keys(call.existed).sort()).toEqual(Object.keys(release.files).sort());
    expect(text).toContain('dappnode/prysm.dnp.dappnode.eth:3.0.29');
    expect(lineIndex(text, /dappnode\/prysm/)).toBeGreaterThan(lineIndex(text, new RegExp(`✓ File .*${DECOY.replace(/\./g, '\\.')}`)));
    // the temporary download is removed after a successful load
    expect(readdirSync(join(work, 'tmp'))).toEqual([]);
  });

  test('ns/name/version input and the arm64 image on an arm64 host', async () => {
    const docker = dockerStub();
    const { code } = await run(['dnp/prysm/3.0.29'], { docker, platform: 'linux/arm64' });
    expect(code).toBe(0);
    expect(docker.calls.map((c) => c.args[2].slice(c.args[2].lastIndexOf('/') + 1))).toEqual([ARM_IMAGE]);
  });

  test('a tampered file aborts with a non-zero exit, names the failed check, and docker never runs', async () => {
    ipfs.tampered.add(imageLeaf());
    const docker = dockerStub();
    const { code, out: text } = await run([NAME], { docker });
    expect(code).not.toBe(0);
    expect(text).toMatch(new RegExp(`✗ File .*${IMAGE.replace(/\./g, '\\.')}`));
    expect(text).toMatch(/does not match its CID/);
    expect(docker.calls).toEqual([]);
    // nothing from the failed release is left behind
    expect(readdirSync(join(work, 'tmp'))).toEqual([]);
  });

  test('a tampered file with --out leaves no file and no partial file', async () => {
    ipfs.tampered.add(imageLeaf());
    const out = join(work, 'out');
    const { code } = await run([NAME, '--out', out]);
    expect(code).not.toBe(0);
    expect(existsSync(join(out, NAME))).toBe(false);
    expect(readdirSync(out)).toEqual([]);
  });

  test('--out stages the release in a hidden partial directory and renames it only at the end', async () => {
    const out = join(work, 'out');
    const seen: string[][] = [];
    ipfs.onPull = () => void seen.push(existsSync(out) ? readdirSync(out) : []);
    const { code } = await run([NAME, '--out', out]);
    expect(code).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    // while files download, only the hidden staging directory exists
    for (const entries of seen) {
      expect(entries).not.toContain(NAME);
      for (const e of entries) expect(e).toMatch(new RegExp(`^\\.${NAME.replace(/\./g, '\\.')}\\.partial-`));
    }
    expect(readdirSync(out)).toEqual([NAME]);
  });

  test('--out: the final release directory gets 0755 under the umask, not mkdtemp\'s 0700 (M7)', async () => {
    const out = join(work, 'out-mode');
    const old = process.umask(0o022);
    try {
      const { code } = await run([NAME, '--out', out]);
      expect(code).toBe(0);
    } finally {
      process.umask(old);
    }
    expect(statSync(join(out, NAME)).mode & 0o777).toBe(0o755);
  });

  test('--out: a stricter umask is respected (M7)', async () => {
    const out = join(work, 'out-umask');
    const old = process.umask(0o077);
    try {
      const { code } = await run([NAME, '--out', out]);
      expect(code).toBe(0);
    } finally {
      process.umask(old);
    }
    expect(statSync(join(out, NAME)).mode & 0o777).toBe(0o700);
  });

  test.each([
    ['path separators', `../${NAME}`],
    ['a path in the version', 'dnp/prysm/../../x'],
    ['a control character', `v3-0-29.prysm\u001b[2J.dnp.${ROOT}`],
    ['a bidi override', `v3-0-29.pry‮sm.dnp.${ROOT}`],
  ])('a name with %s is rejected before any network call', async (_, name) => {
    const { code, out: text } = await run([name]);
    expect(code).toBe(2);
    expect(text).toMatch(/invalid release name/i);
    // the raw control or bidi characters are not echoed to the terminal
    expect(text).not.toMatch(/[\u001b\u0007‮]/);
    expect(stub.state.calls).toEqual([]);
    expect(ipfs.requests).toEqual([]);
  });

  test('an existing output directory is refused before any network call', async () => {
    const out = join(work, 'out');
    mkdirSync(join(out, NAME), { recursive: true });
    const { code, out: text } = await run([NAME, '--out', out]);
    expect(code).toBe(2);
    expect(text).toMatch(/already exists/);
    expect(readdirSync(join(out, NAME))).toEqual([]);
    expect(stub.state.calls).toEqual([]);
    expect(ipfs.requests).toEqual([]);
  });

  test('--prover must be an https URL', async () => {
    const { code, out: text } = await run([NAME, '--prover', 'http://prover.test']);
    expect(code).toBe(2);
    expect(text).toMatch(/https/);
    expect(stub.state.calls).toEqual([]);
  });

  test('a malformed --checkpoint is refused', async () => {
    const { code } = await run([NAME, '--checkpoint', '0x1234']);
    expect(code).toBe(2);
    expect(stub.state.configs).toEqual([]);
  });

  test('the baked checkpoint and the default prover are named as such', async () => {
    const { code, out: text } = await run([NAME, '--out', join(work, 'out')]);
    expect(code).toBe(0);
    expect(text).toMatch(/2026-12-01/);
    expect(text).toMatch(/baked into this build/);
    expect(text).toMatch(/Colibri's default provers/);
    expect(stub.state.configs[0]).not.toHaveProperty('prover');
  });

  test('Colibri failing to verify: exit 1, the Colibri step is named, nothing fetched', async () => {
    stub.state.fail = true;
    const docker = dockerStub();
    const { code, out: text } = await run([NAME], { docker });
    expect(code).toBe(1);
    expect(text).toMatch(/✗ Colibri/);
    expect(text).not.toMatch(/✓ Resolver proof/);
    expect(ipfs.requests).toEqual([]);
    expect(docker.calls).toEqual([]);
  });

  test('an unknown version is proven absent: exit 1', async () => {
    const { code, out: text } = await run(['dnp/prysm/9.9.9']);
    expect(code).toBe(1);
    expect(text).toMatch(/no release/i);
  });

  test('docker missing: says so, keeps the verified files, exit 3', async () => {
    const docker = dockerStub({ missing: true });
    const { code, out: text } = await run([NAME], { docker });
    expect(code).toBe(3);
    expect(text).toMatch(/docker was not found/i);
    const kept = readdirSync(join(work, 'tmp'));
    expect(kept).toHaveLength(1);
    expect(readdirSync(join(work, 'tmp', kept[0], NAME)).sort()).toEqual(Object.keys(release.files).sort());
  });

  test('R19: a hostile image.path and no architectures: nothing is loaded, the reason is printed, exit 3', async () => {
    const docker = dockerStub();
    const { code, out: text } = await run(['dnp/prysm/3.0.30'], { docker });
    expect(code).toBe(3);
    expect(text).toMatch(/architectures/);
    expect(docker.calls).toEqual([]);
  });

  test('R19: the host architecture is not in the release: nothing is loaded, exit 3', async () => {
    const docker = dockerStub();
    const { code, out: text } = await run([NAME], { docker, platform: 'linux/riscv64' });
    expect(code).toBe(3);
    expect(text).toMatch(/linux\/riscv64/);
    expect(docker.calls).toEqual([]);
  });

  test('a manifest over 512 KiB is a failed check: exit 1, nothing loaded or kept', async () => {
    const docker = dockerStub();
    const { code, out: text } = await run(['dnp/prysm/3.0.31'], { docker });
    expect(code).toBe(1);
    expect(text).toMatch(/✗ Manifest: .*512 KiB/);
    expect(docker.calls).toEqual([]);
    expect(readdirSync(join(work, 'tmp'))).toEqual([]);
  });

  test('error text never shows prover or gateway paths and queries, even without a scheme', async () => {
    stub.state.fail = true;
    stub.state.failMessage = 'fetch failed: prover.test/v1/proof?dkey=SECRET1';
    const a = await run([NAME, '--prover', 'https://prover.test']);
    expect(a.code).toBe(1);
    expect(a.out).not.toMatch(/SECRET1|prover\.test\/v1/);
    stub.state.fail = false;
    const failing = (async () => {
      throw new Error('getaddrinfo ENOTFOUND gw.test/ipfs/bafy?key=SECRET2');
    }) as unknown as typeof fetch;
    const b = await run([NAME], { fetch: failing });
    expect(b.code).toBe(1);
    expect(b.out).toMatch(/✗ Release directory/);
    expect(b.out).not.toMatch(/SECRET2|gw\.test\/ipfs/);
  });

  test('docker load failing: non-zero exit, files kept', async () => {
    const docker = dockerStub({ code: 1, out: () => '' });
    const { code, out: text } = await run([NAME], { docker });
    expect(code).not.toBe(0);
    expect(text).toMatch(/docker load failed/i);
    expect(readdirSync(join(work, 'tmp'))).toHaveLength(1);
  });
});

describe('imageArchives (ruling R19)', () => {
  const enc = (m: unknown) => new TextEncoder().encode(JSON.stringify(m));
  const m = { name: 'prysm.dnp.dappnode.eth', version: '3.0.29', architectures: ['linux/amd64', 'linux/arm64'] };
  const files = [IMAGE, ARM_IMAGE, DECOY, 'dappnode_package.json'];

  test("only the host arch's <name>_<version>_linux-<arch>.txz", () => {
    expect(imageArchives(enc(m), files, 'linux/amd64')).toEqual({ file: IMAGE });
    expect(imageArchives(enc(m), files, 'linux/arm64')).toEqual({ file: ARM_IMAGE });
  });

  test('a hostile image.path is never used', () => {
    expect(imageArchives(enc({ ...m, image: { path: DECOY } }), [DECOY, 'dappnode_package.json'], 'linux/amd64')).toHaveProperty('reason');
    expect(imageArchives(enc({ ...m, architectures: undefined, image: { path: IMAGE } }), files, 'linux/amd64')).toHaveProperty('reason');
  });

  test('no architectures: no default, nothing loaded', () => {
    expect(imageArchives(enc({ name: m.name, version: m.version }), files, 'linux/amd64')).toEqual({ reason: expect.stringMatching(/architectures/) });
  });

  test('the legacy <name>_<version>.tar.xz is never used', () => {
    expect(imageArchives(enc(m), ['prysm.dnp.dappnode.eth_3.0.29.tar.xz'], 'linux/amd64')).toHaveProperty('reason');
  });

  test('host arch not declared, or its file not in the verified listing', () => {
    expect(imageArchives(enc({ ...m, architectures: ['linux/arm64'] }), files, 'linux/amd64')).toHaveProperty('reason');
    expect(imageArchives(enc(m), [ARM_IMAGE], 'linux/amd64')).toHaveProperty('reason');
    expect(imageArchives(enc(m), files, 'linux/riscv64')).toHaveProperty('reason');
  });

  test('a name or version that could build a path is refused', () => {
    expect(imageArchives(enc({ ...m, name: '../x' }), ['../x_3.0.29_linux-amd64.txz'], 'linux/amd64')).toHaveProperty('reason');
  });
});

describe('fileStateStore (Colibri state on disk)', () => {
  test('one directory per namespace; others removed on open; unsafe keys ignored; clear empties it', async () => {
    const dir = join(work, 'state');
    const a = await fileStateStore(dir).open('colibri-aaaa');
    a.set('states_1', new Uint8Array([1, 2, 3]));
    expect(a.get('states_1')).toEqual(new Uint8Array([1, 2, 3]));
    a.set('../escape', new Uint8Array([9]));
    expect(a.get('../escape')).toBeNull();
    expect(existsSync(join(dir, 'escape'))).toBe(false);
    a.del('states_1');
    expect(a.get('states_1')).toBeNull();
    a.set('k', new Uint8Array([4]));
    const b = await fileStateStore(dir).open('colibri-bbbb');
    expect(readdirSync(dir)).toEqual(['colibri-bbbb']);
    b.set('k', new Uint8Array([5]));
    await b.clear();
    expect(b.get('k')).toBeNull();
  });
});

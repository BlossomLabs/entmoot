// Mainnet fork + live Arbitrum One: deploys our ownerless ArbitrumVerifier and UnruggablePackageResolver
// on an anvil fork of Ethereum mainnet, wires dappnode.blossomlabs.eth to it by impersonating the real
// blossomlabs.eth owner, and resolves the real imported packages (prysm, mev-boost in both namespaces)
// through the real UniversalResolverV2 with real Arbitrum One storage proofs. Nothing is broadcast.
//
// Needs RPC_URL_MAINNET, RPC_URL_ARB and the imported registries (PACKAGES_DNP_REGISTRY,
// PACKAGES_PUBLIC_REGISTRY, from deployments/arbitrum.packages.json). Reports skipped otherwise.
// Run ~3 h after the import, once the BoLD assertion that covers it is confirmed on L1.
// TEST_GATEWAY_URL=<origin> uses a hosted gateway instead of the local gateway/app.ts.
//
// Wiring note: the fork test sets the package resolver as the resolver of blossomlabs.eth itself (the
// resolver matches namespaces by label under any parent, so dappnode.blossomlabs.eth names resolve
// through the wildcard path). The production wiring (a subregistry with `dappnode` registered) is
// runbook step 7.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type Address,
  type Hex,
  createPublicClient,
  createTestClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseEther,
  publicActions,
  stringToBytes,
  walletActions,
} from 'viem';
import { arbitrum, mainnet } from 'viem/chains';
import { labelhash, namehash } from 'viem/ens';
import { serve } from '@hono/node-server';
import { createApp } from '../../gateway/app';
import { BATCH_GATEWAY, abis, artifact, dnsEncode } from '../e2e/setup';

const RPC_L1 = process.env.RPC_URL_MAINNET;
const RPC_L2 = process.env.RPC_URL_ARB;
const DNP = process.env.PACKAGES_DNP_REGISTRY as Address | undefined;
const PUBLIC = process.env.PACKAGES_PUBLIC_REGISTRY as Address | undefined;

const chains = JSON.parse(readFileSync(join(import.meta.dirname, '../../contracts/script/chains.json'), 'utf8'));
const ARB = chains.mainnet.l2.find((x: { name: string }) => x.name === 'arb');

const ETH_REGISTRY: Address = '0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2';
const UR_V2: Address = '0x06fdd07f007adac667177b46ab2eb9a75132cfd5';
const ROOT = 'dappnode.blossomlabs.eth';

const profiles = parseAbi(['function contenthash(bytes32) view returns (bytes)']);
const ethRegistryAbi = parseAbi([
  'function getTokenId(uint256) view returns (uint256)',
  'function ownerOf(uint256 id) view returns (address)',
  'function setResolver(uint256 anyId, address resolver)',
]);
const registryAbi = parseAbi([
  'function getPackageCount() view returns (uint256)',
  'function packages(uint256 idx) view returns (uint64 flags, address repo, string name)',
  'function repoByLabel(bytes32 label) view returns (address)',
]);
const repoAbi = parseAbi(['function getTag(string tag) view returns (string version, bytes contenthash)']);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function linked(name: string, libs: Record<string, Address>): Hex {
  const a = artifact(name);
  let hex = a.bytecode.object.slice(2);
  for (const file of Object.values(a.bytecode.linkReferences)) {
    for (const [lib, refs] of Object.entries(file)) {
      const addr = libs[lib];
      if (!addr) throw new Error(`missing library ${lib}`);
      for (const { start, length } of refs) {
        hex = hex.slice(0, start * 2) + addr.slice(2).toLowerCase() + hex.slice((start + length) * 2);
      }
    }
  }
  return `0x${hex}`;
}

const run = RPC_L1 && RPC_L2 && DNP && PUBLIC ? describe : describe.skip;

run('packages: mainnet fork + Arbitrum One (real proofs)', () => {
  let anvil: ReturnType<typeof Instance.anvil>;
  let client: any;
  let arb: any;
  let shutdownGateway: () => Promise<void> = async () => {};
  let deployer: Address;

  async function deploy(name: string, args: unknown[] = [], libs: Record<string, Address> = {}) {
    const hash = await client.deployContract({ abi: artifact(name).abi, bytecode: linked(name, libs), args, account: deployer });
    const r = await client.waitForTransactionReceipt({ hash });
    if (!r.contractAddress) throw new Error(`deploy ${name} failed`);
    return r.contractAddress as Address;
  }

  async function contenthash(name: string): Promise<Hex> {
    const data = encodeFunctionData({ abi: profiles, functionName: 'contenthash', args: [namehash(name)] });
    const [result] = (await client.readContract({
      address: UR_V2,
      abi: abis.ur,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(name), data, [BATCH_GATEWAY]],
    })) as [Hex, Address];
    return decodeFunctionResult({ abi: profiles, functionName: 'contenthash', data: result }) as Hex;
  }

  /** The `latest` tag of a package as stored on Arbitrum One (the source of truth for the comparison). */
  async function onChainLatest(registry: Address, pkg: string): Promise<{ version: string; contenthash: Hex }> {
    const repo = (await arb.readContract({ address: registry, abi: registryAbi, functionName: 'repoByLabel', args: [keccak256(stringToBytes(pkg))] })) as Address;
    expect(repo, `${pkg} is not imported in ${registry}`).not.toMatch(/^0x0+$/);
    const [version, ch] = (await arb.readContract({ address: repo, abi: repoAbi, functionName: 'getTag', args: ['latest'] })) as [string, Hex];
    return { version, contenthash: ch };
  }

  beforeAll(async () => {
    const port = await freePort();
    anvil = Instance.anvil({ port, host: '127.0.0.1', forkUrl: RPC_L1!, binary: process.env.ANVIL_BIN ?? 'anvil' });
    await anvil.start();
    const rpcUrl = `http://127.0.0.1:${port}`;
    client = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(rpcUrl, { timeout: 120_000 }) })
      .extend(publicActions)
      .extend(walletActions);
    arb = createPublicClient({ chain: arbitrum, transport: http(RPC_L2!) });
    [deployer] = await client.getAddresses();

    const hosted = process.env.TEST_GATEWAY_URL?.replace(/\/+$/, '');
    const gwEnv: Record<string, string> = { RPC_URL_MAINNET: rpcUrl, RPC_URL_ARB: RPC_L2! };
    let origin: string;
    if (hosted) {
      origin = hosted;
    } else {
      const app = createApp((k) => gwEnv[k]);
      const gwPort = await freePort();
      const server = serve({ fetch: app.fetch, port: gwPort, hostname: '127.0.0.1' });
      origin = `http://127.0.0.1:${gwPort}`;
      shutdownGateway = () => new Promise<void>((res) => server.close(() => res()));
    }

    // our ownerless ArbitrumVerifier (chains.json mainnet params) + the package resolver
    const libs = {
      GatewayVM: await deploy('GatewayVM'),
      BoLDVerifierLib: await deploy('BoLDVerifierLib'),
      NitroVerifierLib: await deploy('NitroVerifierLib'),
    };
    const hooks = await deploy('EthVerifierHooks');
    const verifier = await deploy('ArbitrumVerifier', [[`${origin}/arb`], BigInt(ARB.window), hooks, ARB.rollupAddress, BigInt(ARB.minAge), true], libs);
    const resolver = await deploy('UnruggablePackageResolver', [verifier, [{ label: 'dnp', registry: DNP }, { label: 'public', registry: PUBLIC }]]);

    // wire dappnode.blossomlabs.eth: the owner is read from ENSv2, never hard-coded
    const tokenId = await client.readContract({ address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: 'getTokenId', args: [BigInt(labelhash('blossomlabs'))] });
    const owner = getAddress(await client.readContract({ address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: 'ownerOf', args: [tokenId] }));
    await client.impersonateAccount({ address: owner });
    await client.setBalance({ address: owner, value: parseEther('10') });
    const hash = await client.writeContract({ address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: 'setResolver', args: [tokenId, resolver], account: owner });
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe('success');
  }, 600_000);

  afterAll(async () => {
    await shutdownGateway().catch(() => {});
    await anvil?.stop().catch(() => {});
  });

  test('both registries are populated on Arbitrum One', async () => {
    for (const r of [DNP!, PUBLIC!]) {
      expect(Number(await arb.readContract({ address: r, abi: registryAbi, functionName: 'getPackageCount' }))).toBeGreaterThan(100);
    }
  });

  for (const [pkg, ns] of [['prysm', 'dnp'], ['mev-boost', 'dnp'], ['mev-boost', 'public']] as const) {
    test(`${pkg}.${ns}.${ROOT} resolves to the on-chain latest contenthash`, async () => {
      const registry = ns === 'dnp' ? DNP! : PUBLIC!;
      const latest = await onChainLatest(registry, pkg);
      const bare = await contenthash(`${pkg}.${ns}.${ROOT}`);
      expect(bare).toBe(latest.contenthash);
      expect(await contenthash(`latest.${pkg}.${ns}.${ROOT}`)).toBe(latest.contenthash);
      const v = `v${latest.version.replaceAll('.', '-')}`;
      expect(await contenthash(`${v}.${pkg}.${ns}.${ROOT}`)).toBe(latest.contenthash);
    }, 300_000);
  }

  test('unknown package resolves empty', async () => {
    expect(await contenthash(`not-a-real-package.dnp.${ROOT}`)).toBe('0x');
  }, 300_000);
});

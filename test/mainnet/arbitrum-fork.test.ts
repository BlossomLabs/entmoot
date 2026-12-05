// Mainnet fork + live Arbitrum One: deploys our ownerless ArbitrumVerifier and UnruggableDurinResolver
// on an anvil fork of Ethereum mainnet, points a real ENSv2 name at a real Durin L2Registry on
// Arbitrum One, runs the stock Unruggable BoLD gateway (L1 = the fork, L2 = live Arbitrum One) and
// resolves through the real UniversalResolverV2 with real storage proofs. Nothing is broadcast.
//
// Needs RPC_URL_MAINNET and RPC_URL_ARB (archive/proof-capable; see gateway/README.md). Skipped otherwise.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type Address,
  type Hex,
  createTestClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  http,
  parseAbi,
  parseEther,
  publicActions,
  stringToHex,
  walletActions,
  zeroAddress,
} from 'viem';
import { mainnet } from 'viem/chains';
import { labelhash, namehash } from 'viem/ens';
import { serve } from '@hono/node-server';
import { createApp } from '../../gateway/app';
import { BATCH_GATEWAY, abis, artifact, dnsEncode, expectRevert } from '../e2e/setup';

const RPC_L1 = process.env.RPC_URL_MAINNET;
const RPC_L2 = process.env.RPC_URL_ARB;

const chains = JSON.parse(readFileSync(join(import.meta.dirname, '../../contracts/script/chains.json'), 'utf8'));
const ROOT: Address = chains.mainnet.rootRegistry;
const ARB = chains.mainnet.l2.find((x: { name: string }) => x.name === 'arb');

// ENSv2 mainnet (docs.ens.domains/learn/deployments)
const ETH_REGISTRY: Address = '0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2';
const UR_V2: Address = '0x06fdd07f007adac667177b46ab2eb9a75132cfd5';

// Live Durin data on Arbitrum One (factory 0xDddd…d22d, RegistryDeployed events)
const NAME = 'moistbandz.eth'; // registered in ENSv2; its owner also holds the name in its Durin registry
const OWNER: Address = '0x39ace7E33C2d8C720ac7B843fb3444188E88311E';
const REGISTRY: Address = '0x3f19B09304786198c89D395B12Cc7050ef7FDCb2'; // Durin L2Registry, baseNode = namehash(NAME)
const OTHER_REGISTRY: Address = '0x257Ed5B68C2A32273Db8490e744028a63aCC771F'; // jnhng.eth's registry

const profiles = parseAbi([
  'function addr(bytes32) view returns (address)',
  'function text(bytes32, string) view returns (string)',
  'function contenthash(bytes32) view returns (bytes)',
]);
const registryAbi = parseAbi([
  'function getTokenId(uint256) view returns (uint256)',
  'function setResolver(uint256 anyId, address resolver)',
  'function getResolver(string label) view returns (address)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
const gatewayAbi = parseAbi(['function proveRequest(bytes context, (bytes ops) req) returns (bytes)']);
const verifierAbi = parseAbi(['function getLatestContext() view returns (bytes)']);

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

const run = RPC_L1 && RPC_L2 ? describe : describe.skip;

run('mainnet fork + Arbitrum One (real proofs)', () => {
  let anvil: ReturnType<typeof Instance.anvil>;
  let client: any;
  let resolver: Address;
  let verifier: Address;
  let gatewayUrl: string;
  let shutdownGateway: () => Promise<void>;
  let deployer: Address;

  async function send(tx: any) {
    const hash = await client.writeContract(tx);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`tx reverted: ${hash}`);
  }

  async function deploy(name: string, args: unknown[] = [], libs: Record<string, Address> = {}) {
    const hash = await client.deployContract({ abi: artifact(name).abi, bytecode: linked(name, libs), args, account: deployer });
    const r = await client.waitForTransactionReceipt({ hash });
    if (!r.contractAddress) throw new Error(`deploy ${name} failed`);
    return r.contractAddress as Address;
  }

  async function urResolve(name: string, data: Hex): Promise<Hex> {
    const [result] = (await client.readContract({
      address: UR_V2,
      abi: abis.ur,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(name), data, [BATCH_GATEWAY]],
    })) as [Hex, Address];
    return result;
  }

  beforeAll(async () => {
    const port = await freePort();
    anvil = Instance.anvil({ port, host: '127.0.0.1', forkUrl: RPC_L1!, binary: process.env.ANVIL_BIN ?? 'anvil' });
    await anvil.start();
    const rpcUrl = `http://127.0.0.1:${port}`;
    client = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(rpcUrl, { timeout: 120_000 }) })
      .extend(publicActions)
      .extend(walletActions);
    [deployer] = await client.getAddresses();

    // gateway: the deployed Hono app (gateway/app.ts), L1 = the fork, L2 = live Arbitrum One.
    // TEST_GATEWAY_URL=<origin> uses a hosted gateway instead (it reads real mainnet, which matches the
    // fork while the fork is fresh).
    const hosted = process.env.TEST_GATEWAY_URL?.replace(/\/+$/, '');
    const gwEnv: Record<string, string> = { RPC_URL_MAINNET: rpcUrl, RPC_URL_ARB: RPC_L2! };
    let origin: string;
    if (hosted) {
      origin = hosted;
      shutdownGateway = async () => {};
    } else {
      const app = createApp((k) => gwEnv[k]);
      const gwPort = await freePort();
      const server = serve({ fetch: app.fetch, port: gwPort, hostname: '127.0.0.1' });
      origin = `http://127.0.0.1:${gwPort}`;
      shutdownGateway = () => new Promise<void>((res) => server.close(() => res()));
    }
    gatewayUrl = `${origin}/arb`;
    const health = await (await fetch(`${origin}/`)).json();
    expect(Object.keys(health.chains)).toEqual(['arb']);

    // our ownerless ArbitrumVerifier (chains.json mainnet params) + resolver (Arbitrum only, chainKey 0)
    const libs = {
      GatewayVM: await deploy('GatewayVM'),
      BoLDVerifierLib: await deploy('BoLDVerifierLib'),
      NitroVerifierLib: await deploy('NitroVerifierLib'),
    };
    const hooks = await deploy('EthVerifierHooks');
    verifier = await deploy('ArbitrumVerifier', [[gatewayUrl], BigInt(ARB.window), hooks, ARB.rollupAddress, BigInt(ARB.minAge), true], libs);
    resolver = await deploy('UnruggableDurinResolver', [ROOT, [{ chainId: 42161n, verifier }]]);

    // the real ENSv2 owner points moistbandz.eth at our resolver and configures it (wildcard)
    await client.impersonateAccount({ address: OWNER });
    await client.setBalance({ address: OWNER, value: parseEther('10') });
    const tokenId = await client.readContract({
      address: ETH_REGISTRY,
      abi: registryAbi,
      functionName: 'getTokenId',
      args: [BigInt(labelhash('moistbandz'))],
    });
    await send({ address: ETH_REGISTRY, abi: registryAbi, functionName: 'setResolver', args: [tokenId, resolver], account: OWNER });
    await setConfig(REGISTRY);
  }, 600_000);

  afterAll(async () => {
    await shutdownGateway?.().catch(() => {});
    await anvil?.stop().catch(() => {});
  });

  async function setConfig(registry: Address, account: Address = OWNER) {
    await send({
      address: resolver,
      abi: abis.resolver,
      functionName: 'setConfig',
      args: [dnsEncode(NAME), 0n, registry, true, zeroAddress],
      account,
    });
  }

  async function now(): Promise<bigint> {
    return (await client.getBlock()).timestamp;
  }

  /** What a dapp does for the holder path: holderRequest -> gateway proveRequest(latest context). */
  async function fetchHolderProof(name: string): Promise<Hex> {
    const [v, req, urls] = (await client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'holderRequest',
      args: [dnsEncode(name)],
    })) as [Address, { ops: Hex }, string[]];
    expect(isAddressEqual(v, verifier)).toBe(true);
    const context = await client.readContract({ address: v, abi: verifierAbi, functionName: 'getLatestContext' });
    const data = encodeFunctionData({ abi: gatewayAbi, functionName: 'proveRequest', args: [context, req] });
    const res = await fetch(urls[0], {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sender: resolver, data }),
    });
    if (!res.ok) throw new Error(`gateway ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { data: Hex }).data;
  }

  const urlWrite = (value: string) => [{ record: { kind: 1, coinType: 0n, key: 'url' }, value: stringToHex(value) }];

  async function text(name: string, key: string): Promise<string> {
    const r = await urResolve(name, encodeFunctionData({ abi: profiles, functionName: 'text', args: [namehash(name), key] }));
    return decodeFunctionResult({ abi: profiles, functionName: 'text', data: r }) as string;
  }
  async function addr(name: string): Promise<Address> {
    const r = await urResolve(name, encodeFunctionData({ abi: profiles, functionName: 'addr', args: [namehash(name)] }));
    return decodeFunctionResult({ abi: profiles, functionName: 'addr', data: r }) as Address;
  }

  test('real ENSv2 name points at our resolver', async () => {
    expect(await client.readContract({ address: ETH_REGISTRY, abi: registryAbi, functionName: 'getResolver', args: ['moistbandz'] })).toBe(getAddress(resolver));
    const [, , cfg, covers] = (await client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'findConfig',
      args: [dnsEncode(`x.${NAME}`)],
    })) as [Hex, bigint, { l2Registry: Address }, boolean];
    expect(covers).toBe(true);
    expect(isAddressEqual(cfg.l2Registry, REGISTRY)).toBe(true);
  });

  test('non-owner cannot configure the real name', async () => {
    await expectRevert(
      client.simulateContract({
        address: resolver,
        abi: abis.resolver,
        functionName: 'setConfig',
        args: [dnsEncode(NAME), 0n, REGISTRY, true, zeroAddress],
        account: deployer,
      }),
      'Unauthorized',
    );
  });

  test('resolves through UniversalResolverV2 with real Arbitrum One proofs', async () => {
    // moistbandz.eth has no records on L2 yet: the proven answer is empty (base node proven to match)
    expect(await addr(NAME)).toBe(zeroAddress);
    expect(await text(NAME, 'url')).toBe('');
    // wildcard: an unminted subname resolves (empty) from the same registry
    expect(await addr(`anything.${NAME}`)).toBe(zeroAddress);
  }, 300_000);

  test('a registry for another name is rejected by proof (BaseNodeMismatch)', async () => {
    await setConfig(OTHER_REGISTRY);
    try {
      await expectRevert(addr(NAME), 'BaseNodeMismatch');
    } finally {
      await setConfig(REGISTRY);
    }
  }, 300_000);

  test('L2 holder overrides with a real ownership proof; others cannot', async () => {
    const proof = await fetchHolderProof(NAME);
    await expectRevert(
      client.simulateContract({
        address: resolver,
        abi: abis.resolver,
        functionName: 'setOverridesAsHolder',
        args: [dnsEncode(NAME), urlWrite('not-the-holder'), (await now()) + 3600n, proof],
        account: deployer,
      }),
      'NotHolder',
      [OWNER],
    );
    await send({
      address: resolver,
      abi: abis.resolver,
      functionName: 'setOverridesAsHolder',
      args: [dnsEncode(NAME), urlWrite('https://holder.example'), (await now()) + 3600n, proof],
      account: OWNER,
    });
    expect(await text(NAME, 'url')).toBe('https://holder.example');
  }, 300_000);

  // Runs last: transfers the real name on the fork.
  test('after the ENSv2 name is sold, the old owner\'s config and ENSv2 overrides stop applying', async () => {
    const desc = { kind: 1, coinType: 0n, key: 'description' };
    await send({
      address: resolver,
      abi: abis.resolver,
      functionName: 'setOverrides',
      args: [dnsEncode(NAME), [{ record: desc, value: stringToHex('owner-override') }], (await now()) + 3600n],
      account: OWNER,
    });
    expect(await text(NAME, 'description')).toBe('owner-override');

    const buyer = '0x000000000000000000000000000000000000bEEF' as Address;
    const tokenId = await client.readContract({
      address: ETH_REGISTRY,
      abi: registryAbi,
      functionName: 'getTokenId',
      args: [BigInt(labelhash('moistbandz'))],
    });
    await send({
      address: ETH_REGISTRY,
      abi: registryAbi,
      functionName: 'safeTransferFrom',
      args: [OWNER, buyer, tokenId, 1n, '0x'],
      account: OWNER,
    });

    const [, , , covers] = (await client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'findConfig',
      args: [dnsEncode(NAME)],
    })) as [Hex, bigint, unknown, boolean];
    expect(covers).toBe(false);
    const [, active] = (await client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'activeOverride',
      args: [dnsEncode(NAME), desc],
    })) as [unknown, boolean];
    expect(active).toBe(false);
  }, 300_000);
});

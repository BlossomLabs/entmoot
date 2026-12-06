// Two mainnet-fork suites for UnruggableEnsResolver. Nothing is broadcast.
//
// 1. Live Arbitrum One, real BoLD proofs: our ownerless ArbitrumVerifier and the resolver on an anvil fork
//    of Ethereum mainnet, a real ENSv2 name pointed at it by impersonating its owner, the deployed gateway
//    app (gateway/app.ts; L1 = the fork, L2 = live Arbitrum One) and the real UniversalResolverV2. Our L2
//    stack isn't on Arbitrum One yet, so the config's tree root is a live contract that isn't a registry:
//    every walk is proven empty, and the holder path proves "no holder".
// 2. The new L2 stack on an Arbitrum One fork (test/mainnet/forks.ts): a NamesController tree for the same
//    real name, resolved through the real UniversalResolverV2; holder path and recovery.
//
// The Durin-registry cases (moistbandz.eth's live Durin L2Registry) return with Task 9 (Durin migration).
//
// Needs RPC_URL_MAINNET and RPC_URL_ARB (archive/proof-capable; see gateway/README.md). Skipped otherwise.
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  type Address,
  type Hex,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  parseAbi,
  stringToHex,
  zeroAddress,
} from 'viem';
import { arbitrum, mainnet } from 'viem/chains';
import { labelhash, namehash } from 'viem/ens';
import { serve } from '@hono/node-server';
import { createApp } from '../../gateway/app';
import { BATCH_GATEWAY, CODE_SIZE_LIMIT, type NamesTree, abis, dnsEncode, deployNamesTree, expectRevert, freePort, issueName } from '../e2e/setup';
import { ARB, ENS, RPC_L1, RPC_L2, forkDescribe, profiles, startForks, startNode } from './forks';

const LABEL = 'moistbandz';
const NAME = `${LABEL}.eth`; // a real ENSv2 name; its owner is read from the eth registry
/** A live Arbitrum One contract that isn't an ENSv2 registry (the official Durin factory). */
const NOT_A_REGISTRY: Address = '0xDddddDdDDD8Aa1f237b4fa0669cb46892346d22d';

const ethRegistryAbi = parseAbi([
  'function getTokenId(uint256) view returns (uint256)',
  'function ownerOf(uint256 id) view returns (address)',
  'function setResolver(uint256 anyId, address resolver)',
  'function getResolver(string label) view returns (address)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
const gatewayAbi = parseAbi(['function proveRequest(bytes context, (bytes ops) req) returns (bytes)']);
const verifierAbi = parseAbi(['function getLatestContext() view returns (bytes)']);
const urlWrite = (value: string) => [{ record: { kind: 1, coinType: 0n, key: 'url' }, value: stringToHex(value) }];

/** What a dapp does for the holder path: holderRequest -> gateway proveRequest(latest context). */
async function fetchHolderProof(client: any, resolver: Address, name: string): Promise<Hex> {
  const [v, req, urls] = (await client.readContract({
    address: resolver,
    abi: abis.resolver,
    functionName: 'holderRequest',
    args: [dnsEncode(name)],
  })) as [Address, { ops: Hex }, string[]];
  const context = await client.readContract({ address: v, abi: verifierAbi, functionName: 'getLatestContext' });
  const data = encodeFunctionData({ abi: gatewayAbi, functionName: 'proveRequest', args: [context, req] });
  const res = await fetch(urls[0], {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sender: resolver, data }),
  });
  if (!res.ok) throw new Error(`gateway ${res.status}`);
  return ((await res.json()) as { data: Hex }).data;
}

forkDescribe('mainnet fork + live Arbitrum One (real BoLD proofs)', () => {
  let l1: Awaited<ReturnType<typeof startNode>>;
  let resolver: Address;
  let verifier: Address;
  let owner: Address;
  let shutdownGateway: () => Promise<void> = async () => {};

  async function urText(name: string, key: string): Promise<string> {
    const [result] = (await l1.client.readContract({
      address: ENS.universalResolver,
      abi: abis.ur,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(name), encodeFunctionData({ abi: profiles, functionName: 'text', args: [namehash(name), key] }), [BATCH_GATEWAY]],
    })) as [Hex, Address];
    return decodeFunctionResult({ abi: profiles, functionName: 'text', data: result }) as string;
  }

  beforeAll(async () => {
    l1 = await startNode(RPC_L1!, mainnet, { codeSizeLimit: CODE_SIZE_LIMIT });

    // gateway: the deployed Hono app (gateway/app.ts), L1 = the fork, L2 = live Arbitrum One.
    // TEST_GATEWAY_URL=<origin> uses a hosted gateway instead (it reads real mainnet, which matches the
    // fork while the fork is fresh).
    const hosted = process.env.TEST_GATEWAY_URL?.replace(/\/+$/, '');
    const gwEnv: Record<string, string> = { RPC_URL_MAINNET: l1.rpcUrl, RPC_URL_ARB: RPC_L2! };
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
    const health = await (await fetch(`${origin}/`)).json();
    expect(Object.keys(health.chains)).toEqual(['arb']);

    // our ownerless ArbitrumVerifier (chains.json mainnet params) + resolver (Arbitrum only, chainKey 0)
    const libs = {
      GatewayVM: await l1.deploy('GatewayVM'),
      BoLDVerifierLib: await l1.deploy('BoLDVerifierLib'),
      NitroVerifierLib: await l1.deploy('NitroVerifierLib'),
    };
    const hooks = await l1.deploy('EthVerifierHooks');
    verifier = await l1.deploy(
      'ArbitrumVerifier',
      [[`${origin}/arb`], BigInt(ARB.window), hooks, ARB.rollupAddress, BigInt(ARB.minAge), true],
      libs,
    );
    resolver = await l1.deploy('UnruggableEnsResolver', [ENS.root, [{ chainId: BigInt(arbitrum.id), verifier }]]);

    // the real ENSv2 owner points the name at our resolver and configures it (wildcard)
    const tokenId = await l1.client.readContract({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'getTokenId', args: [BigInt(labelhash(LABEL))] });
    owner = getAddress(await l1.client.readContract({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'ownerOf', args: [tokenId] }));
    await l1.impersonate(owner);
    await l1.send({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'setResolver', args: [tokenId, resolver], account: owner });
    await setConfig(owner);
  }, 600_000);

  afterAll(async () => {
    await shutdownGateway().catch(() => {});
    await l1?.stop().catch(() => {});
  });

  function setConfig(account: Address) {
    return l1.send({
      address: resolver,
      abi: abis.resolver,
      functionName: 'setConfig',
      args: [dnsEncode(NAME), 0n, NOT_A_REGISTRY, zeroAddress, dnsEncode(NAME), true, zeroAddress],
      account,
    });
  }

  async function now(): Promise<bigint> {
    return (await l1.client.getBlock()).timestamp;
  }

  test('real ENSv2 name points at our resolver', async () => {
    expect(await l1.client.readContract({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'getResolver', args: [LABEL] })).toBe(getAddress(resolver));
    const [, , cfg, covers] = (await l1.client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'findConfig',
      args: [dnsEncode(`x.${NAME}`)],
    })) as [Hex, bigint, { rootRegistry: Address }, boolean];
    expect(covers).toBe(true);
    expect(isAddressEqual(cfg.rootRegistry, NOT_A_REGISTRY)).toBe(true);
  });

  test('non-owner cannot configure the real name', async () => {
    await expectRevert(setConfig(l1.deployer), 'Unauthorized');
  });

  test('resolves through UniversalResolverV2 with real Arbitrum One proofs', async () => {
    // wildcard: a subname walks the tree root on live Arbitrum One; the proven answer is empty
    expect(await urText(`anything.${NAME}`, 'url')).toBe('');
    expect(await urText(`a.b.${NAME}`, 'description')).toBe('');
  }, 300_000);

  test('the holder path verifies a real ownership proof (nobody holds an unregistered name)', async () => {
    const proof = await fetchHolderProof(l1.client, resolver, `anything.${NAME}`);
    await expectRevert(
      l1.client.simulateContract({
        address: resolver,
        abi: abis.resolver,
        functionName: 'setOverridesAsHolder',
        args: [dnsEncode(`anything.${NAME}`), urlWrite('nobody'), (await now()) + 3600n, proof],
        account: owner,
      }),
      'NotHolder',
      [zeroAddress],
    );
  }, 300_000);

  // Runs last: transfers the real name on the fork.
  test("after the ENSv2 name is sold, the old owner's config and ENSv2 overrides stop applying", async () => {
    const desc = { kind: 1, coinType: 0n, key: 'description' };
    await l1.send({
      address: resolver,
      abi: abis.resolver,
      functionName: 'setOverrides',
      args: [dnsEncode(`x.${NAME}`), [{ record: desc, value: stringToHex('owner-override') }], (await now()) + 3600n],
      account: owner,
    });
    expect(await urText(`x.${NAME}`, 'description')).toBe('owner-override');

    const buyer = '0x000000000000000000000000000000000000bEEF' as Address;
    const tokenId = await l1.client.readContract({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'getTokenId', args: [BigInt(labelhash(LABEL))] });
    await l1.send({
      address: ENS.ethRegistry,
      abi: ethRegistryAbi,
      functionName: 'safeTransferFrom',
      args: [owner, buyer, tokenId, 1n, '0x'],
      account: owner,
    });

    const [, , , covers] = (await l1.client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'findConfig',
      args: [dnsEncode(NAME)],
    })) as [Hex, bigint, unknown, boolean];
    expect(covers).toBe(false);
    const [, active] = (await l1.client.readContract({
      address: resolver,
      abi: abis.resolver,
      functionName: 'activeOverride',
      args: [dnsEncode(`x.${NAME}`), desc],
    })) as [unknown, boolean];
    expect(active).toBe(false);
  }, 300_000);
});

forkDescribe('mainnet fork + new L2 stack on an Arbitrum One fork', () => {
  let f: Awaited<ReturnType<typeof startForks>>;
  let owner: Address; // real ENSv2 owner of the name (impersonated)
  let bob: Address;
  let carol: Address;
  let tree: NamesTree;
  let bobResolver: Address;
  const BOB = `bob.${NAME}`;
  const CH: Hex = '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f';

  beforeAll(async () => {
    f = await startForks();
    [bob, carol] = [await f.freshAccount('bob'), await f.freshAccount('carol')];
    const appAdmin = await f.freshAccount('app');
    owner = await f.takeEthName(LABEL);
    tree = await deployNamesTree(f.l2.ops, f.factory, NAME, appAdmin);
    bobResolver = await issueName(f.l2.ops, tree, 'bob', bob);
    const node = namehash(BOB);
    await f.l2.send({ address: bobResolver, abi: abis.fpr, functionName: 'setText', args: [node, 'url', 'https://bob.example'], account: bob });
    await f.l2.send({ address: bobResolver, abi: abis.fpr, functionName: 'setAddr', args: [node, bob], account: bob });
    await f.l2.send({ address: bobResolver, abi: abis.fpr, functionName: 'setContenthash', args: [node, CH], account: bob });
    await f.l2.send({
      address: tree.controller,
      abi: abis.names,
      functionName: 'setApexRecords',
      args: [[encodeFunctionData({ abi: abis.fpr, functionName: 'setText', args: [namehash(NAME), 'url', 'https://apex.example'] })]],
      account: tree.admin,
    });
    await f.setConfig(owner, NAME, tree.registry, tree.apexResolver);
  }, 600_000);

  afterAll(async () => {
    await f?.shutdown();
  });

  test('records of a tree on the Arbitrum fork resolve through the real UniversalResolverV2', async () => {
    expect(await f.text(BOB, 'url')).toBe('https://bob.example');
    expect(await f.addr(BOB)).toBe(bob);
    expect(await f.contenthash(BOB)).toBe(CH);
    expect(await f.text(NAME, 'url')).toBe('https://apex.example');
    expect(await f.text(`nobody.${NAME}`, 'url')).toBe('');
  }, 300_000);

  test('holder path and recovery: lookups unchanged, old holder rejected, new holder overrides', async () => {
    const write = async (account: Address, value: string) => {
      await f.sync();
      const proof = await fetchHolderProof(f.l1.client, f.resolver, BOB);
      const expiresAt = (await f.l1.client.getBlock()).timestamp + 3600n;
      return f.l1.send({
        address: f.resolver,
        abi: abis.resolver,
        functionName: 'setOverridesAsHolder',
        args: [dnsEncode(BOB), urlWrite(value), expiresAt, proof],
        account,
      });
    };
    await write(bob, 'https://holder.example');
    expect(await f.text(BOB, 'url')).toBe('https://holder.example');

    await f.l2.send({ address: tree.controller, abi: abis.names, functionName: 'recoverName', args: ['bob', carol], account: tree.admin });
    expect(await f.contenthash(BOB)).toBe(CH);
    await expectRevert(write(bob, 'old-holder'), 'NotHolder', [carol]);
    await write(carol, 'https://carol.example');
    expect(await f.text(BOB, 'url')).toBe('https://carol.example');
  }, 300_000);
});

// Fork harness for the new L2 stack: L1 = an anvil fork of Ethereum mainnet (real ENSv2 registries, real
// UniversalResolverV2, real name owners impersonated), L2 = an anvil fork of Arbitrum One with our L2 stack
// (L2NamesFactory, NamesController / PackageController trees) deployed on it. Nothing is broadcast.
//
// Proofs: two forks share no proof anchor (anvil fork blocks carry a zero stateRoot, and Arbitrum One's
// rollup on L1 never committed the fork's state), so the L1 resolver reads L2 through Unruggable's
// UncheckedVerifier: the real Unruggable gateway (UncheckedRollup) serves L2-fork storage and the L1
// GatewayVM re-runs every request over it, without Merkle verification. Proof verification is covered
// by test/e2e (SelfVerifier, Merkle proofs against the block hash) and by the live-Arbitrum part of
// arbitrum-fork.test.ts (BoLD proofs through gateway/app.ts).
//
// Needs RPC_URL_MAINNET and RPC_URL_ARB (from the environment or the git-ignored .env). URLs are passed to
// anvil only, never printed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Instance } from 'prool';
import { describe } from 'vitest';
import {
  type Address,
  type Chain,
  type Hex,
  createTestClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseEther,
  publicActions,
  toHex,
  walletActions,
  zeroAddress,
} from 'viem';
import { arbitrum, mainnet } from 'viem/chains';
import { labelhash, namehash } from 'viem/ens';
import { JsonRpcProvider } from 'ethers';
import { serve } from '@namestone/ezccip/serve';
import { Gateway, UncheckedRollup } from '@unruggable/gateways';
import {
  BATCH_GATEWAY,
  CODE_SIZE_LIMIT,
  type L2Ops,
  abis,
  artifact,
  deployL2Factory,
  dnsEncode,
  freePort,
  link,
} from '../e2e/setup';

export const RPC_L1 = process.env.RPC_URL_MAINNET;
export const RPC_L2 = process.env.RPC_URL_ARB;
/** `describe`, or `describe.skip` with the reason in the title when the RPC URLs are missing. */
export function forkDescribe(title: string, fn: () => void) {
  if (RPC_L1 && RPC_L2) describe(title, fn);
  else describe.skip(`${title} — skipped: set RPC_URL_MAINNET and RPC_URL_ARB`, fn);
}

const chains = JSON.parse(readFileSync(join(import.meta.dirname, '../../contracts/script/chains.json'), 'utf8'));
/** ENSv2 mainnet (docs.ens.domains/learn/deployments). */
export const ENS = {
  root: chains.mainnet.rootRegistry as Address,
  ethRegistry: '0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2' as Address,
  universalResolver: '0x06fdd07f007adac667177b46ab2eb9a75132cfd5' as Address,
};
export const ARB = chains.mainnet.l2.find((x: { name: string }) => x.name === 'arb');

const ethRegistryAbi = parseAbi([
  'function getTokenId(uint256) view returns (uint256)',
  'function ownerOf(uint256 id) view returns (address)',
  'function setResolver(uint256 anyId, address resolver)',
  'function getResolver(string label) view returns (address)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
export const profiles = parseAbi([
  'function addr(bytes32) view returns (address)',
  'function text(bytes32, string) view returns (string)',
  'function contenthash(bytes32) view returns (bytes)',
]);

/** Window of the unchecked verifier, in seconds of L2 time behind L1 time. */
const UNCHECKED_WINDOW = 3600n;

export type Node = Awaited<ReturnType<typeof startNode>>;

/** An anvil fork with a funded deployer and throw-on-revert send/deploy. */
export async function startNode(forkUrl: string, chain: Chain, extra: Partial<Parameters<typeof Instance.anvil>[0]> = {}) {
  const port = await freePort();
  const anvil = Instance.anvil({ port, host: '127.0.0.1', forkUrl, binary: process.env.ANVIL_BIN ?? 'anvil', ...extra });
  await anvil.start();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = createTestClient({ mode: 'anvil', chain, transport: http(rpcUrl, { timeout: 120_000 }) })
    .extend(publicActions)
    .extend(walletActions);
  const [deployer] = await client.getAddresses();

  async function send(tx: any) {
    const { request } = await client.simulateContract(tx);
    const hash = await client.writeContract(request as any);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`tx reverted: ${hash}`);
    return receipt;
  }
  async function deploy(name: string, args: unknown[] = [], libs: Record<string, Address> = {}) {
    const a = artifact(name);
    const hash = await client.deployContract({ abi: a.abi, bytecode: link(a, libs), args, account: deployer } as any);
    const r = await client.waitForTransactionReceipt({ hash });
    if (!r.contractAddress) throw new Error(`deploy ${name} failed`);
    return r.contractAddress as Address;
  }
  async function impersonate(address: Address) {
    await client.impersonateAccount({ address });
    await client.setBalance({ address, value: parseEther('10') });
  }
  const ops: L2Ops = { client: client as any, send, deploy, deployer };
  return { anvil, rpcUrl, client, deployer, send, deploy, impersonate, ops, stop: () => anvil.stop() };
}

/**
 * L1 mainnet fork + L2 Arbitrum One fork, the unchecked gateway, and on L1 an UncheckedVerifier and our
 * UnruggableEnsResolver (chainKey 0 = Arbitrum One). On L2: the L2NamesFactory.
 */
export async function startForks() {
  // UnruggableEnsResolver is above EIP-170 (see CODE_SIZE_LIMIT in test/e2e/setup.ts)
  const l1 = await startNode(RPC_L1!, mainnet, { codeSizeLimit: CODE_SIZE_LIMIT });
  const l2 = await startNode(RPC_L2!, arbitrum, { hardfork: 'Cancun' }); // controllers use EIP-1153

  const provider = new JsonRpcProvider(l2.rpcUrl, arbitrum.id, { staticNetwork: true });
  const gateway = new Gateway(new UncheckedRollup(provider));
  gateway.disableCache();
  const ccip = await serve(gateway, { protocol: 'raw', log: false });

  const hooks = await l1.deploy('UncheckedVerifierHooks');
  const verifier = await l1.deploy('UncheckedVerifier', [[ccip.endpoint], UNCHECKED_WINDOW, hooks], {
    GatewayVM: await l1.deploy('GatewayVM'),
  });
  const resolver = await l1.deploy('UnruggableEnsResolver', [ENS.root, [{ chainId: BigInt(arbitrum.id), verifier }]]);
  const factory = await deployL2Factory(l2.ops);

  /**
   * The unchecked verifier takes L1 `block.timestamp` as the latest commit and refuses L2 commits newer
   * than it; the two forks keep their own clocks, so after L2 writes L1 is moved to at least L2's time.
   */
  async function sync() {
    const [a, b] = await Promise.all([l1.client.getBlock(), l2.client.getBlock()]);
    if (a.timestamp <= b.timestamp) await l1.client.setNextBlockTimestamp({ timestamp: b.timestamp + 1n });
    await l1.client.mine({ blocks: 1 });
  }

  /** Impersonates the real ENSv2 owner of `label.eth` and points the name at our resolver. */
  async function takeEthName(label: string): Promise<Address> {
    const tokenId = await l1.client.readContract({
      address: ENS.ethRegistry,
      abi: ethRegistryAbi,
      functionName: 'getTokenId',
      args: [BigInt(labelhash(label))],
    });
    const owner = getAddress(
      await l1.client.readContract({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'ownerOf', args: [tokenId] }),
    );
    await l1.impersonate(owner);
    await l1.send({ address: ENS.ethRegistry, abi: ethRegistryAbi, functionName: 'setResolver', args: [tokenId, resolver], account: owner });
    return owner;
  }

  async function setConfig(owner: Address, name: string, rootRegistry: Address, apexResolver: Address, wildcard = true) {
    await l1.send({
      address: resolver,
      abi: abis.resolver,
      functionName: 'setConfig',
      args: [dnsEncode(name), 0n, rootRegistry, apexResolver, dnsEncode(name), wildcard, zeroAddress],
      account: owner,
    });
  }

  /** The real UniversalResolverV2, CCIP-Read followed by viem (local batch gateway). */
  async function urResolve(name: string, data: Hex): Promise<Hex> {
    await sync();
    const [result] = (await l1.client.readContract({
      address: ENS.universalResolver,
      abi: abis.ur,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(name), data, [BATCH_GATEWAY]],
    })) as [Hex, Address];
    return result;
  }
  async function text(name: string, key: string): Promise<string> {
    const r = await urResolve(name, encodeFunctionData({ abi: profiles, functionName: 'text', args: [namehash(name), key] }));
    return decodeFunctionResult({ abi: profiles, functionName: 'text', data: r }) as string;
  }
  async function contenthash(name: string): Promise<Hex> {
    const r = await urResolve(name, encodeFunctionData({ abi: profiles, functionName: 'contenthash', args: [namehash(name)] }));
    return decodeFunctionResult({ abi: profiles, functionName: 'contenthash', data: r }) as Hex;
  }
  async function addr(name: string): Promise<Address> {
    const r = await urResolve(name, encodeFunctionData({ abi: profiles, functionName: 'addr', args: [namehash(name)] }));
    return decodeFunctionResult({ abi: profiles, functionName: 'addr', data: r }) as Address;
  }

  /**
   * A funded, impersonated account on both forks, with no code: anvil's default accounts carry code on
   * live chains (EIP-7702 delegations), and a token can't be minted to an account that rejects it.
   */
  async function freshAccount(label: string): Promise<Address> {
    const a = getAddress(`0x${keccak256(toHex(`fork-test:${label}`)).slice(-40)}`);
    await Promise.all([l1.impersonate(a), l2.impersonate(a)]);
    return a;
  }

  async function shutdown() {
    await ccip.shutdown().catch(() => {});
    provider.destroy();
    await Promise.all([l1.stop().catch(() => {}), l2.stop().catch(() => {})]);
  }

  return { l1, l2, resolver, verifier, factory, gatewayUrl: ccip.endpoint, sync, freshAccount, takeEthName, setConfig, urResolve, text, contenthash, addr, shutdown };
}

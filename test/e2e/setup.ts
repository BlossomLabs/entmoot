// End-to-end harness: one anvil node is both L1 and L2 (EthSelfRollup + SelfVerifier), with a
// real Unruggable gateway serving storage proofs over CCIP-Read.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import {
  type Abi,
  type Address,
  type Hex,
  BaseError,
  createTestClient,
  decodeErrorResult,
  http,
  publicActions,
  stringToBytes,
  toHex,
  walletActions,
  zeroAddress,
} from 'viem';
import { foundry } from 'viem/chains';
import { namehash } from 'viem/ens';
import { JsonRpcProvider } from 'ethers';
import { serve } from '@namestone/ezccip/serve';
import { EthSelfRollup, Gateway, LATEST_BLOCK_TAG } from '@unruggable/gateways';

const OUT = join(import.meta.dirname, '../../contracts/out');

/** SelfVerifier window in blocks (must stay well under the 256-block blockhash depth). */
export const WINDOW = 16n;
export const ALL_ROLES = BigInt('0x' + '1'.repeat(64));
/** Roles a registrant holds on its own ENSv2 token (ROLE_SET_RESOLVER/SUBREGISTRY + admins). */
export const OWNER_TOKEN_ROLES =
  (1n << 24n) | (1n << 152n) | (1n << 20n) | (1n << 148n);
const TTL = 365n * 24n * 3600n;
export const BATCH_GATEWAY = 'x-batch-gateway:true';

type Artifact = {
  abi: Abi;
  bytecode: { object: Hex; linkReferences: Record<string, Record<string, { start: number; length: number }[]>> };
};

export function artifact(name: string, file = name): Artifact {
  return JSON.parse(readFileSync(join(OUT, `${file}.sol`, `${name}.json`), 'utf8'));
}

export const abis = {
  resolver: artifact('UnruggableDurinResolver').abi,
  verifier: artifact('SelfVerifier').abi,
  permissioned: artifact('PermissionedRegistry').abi,
  l2Registry: artifact('L2Registry').abi,
  l2Factory: artifact('L2RegistryFactory').abi,
  ur: artifact('UniversalResolverV2').abi,
  pkgFactory: artifact('PackageRegistryFactory').abi,
  pkgRegistry: artifact('PackageRegistry').abi,
  pkgRepo: artifact('PackageRepo').abi,
  pkgResolver: artifact('UnruggablePackageResolver').abi,
};
/** Every error the suite may see, for decoding reverts. */
export const errorAbi: Abi = [
  ...abis.resolver,
  ...abis.verifier,
  ...abis.ur,
  ...abis.l2Registry,
].filter((x) => x.type === 'error');

/** DNS-encodes a dotted name. */
export function dnsEncode(name: string): Hex {
  const parts = name.split('.').filter(Boolean);
  const bytes: number[] = [];
  for (const p of parts) {
    const b = stringToBytes(p);
    bytes.push(b.length, ...b);
  }
  bytes.push(0);
  return toHex(new Uint8Array(bytes));
}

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

function link(a: Artifact, libs: Record<string, Address>): Hex {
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

export type Env = Awaited<ReturnType<typeof launch>>;

export async function launch() {
  const port = await freePort();
  const anvil = Instance.anvil({
    port,
    host: '127.0.0.1',
    binary: process.env.ANVIL_BIN ?? 'anvil',
  });
  await anvil.start();
  const rpcUrl = `http://127.0.0.1:${port}`;

  const client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpcUrl) })
    .extend(publicActions)
    .extend(walletActions);
  const [deployer, alice, bob, carol] = await client.getAddresses();

  // gateway: proves against the latest block of the same node, no caching
  const provider = new JsonRpcProvider(rpcUrl, foundry.id, { staticNetwork: true });
  const rollup = new EthSelfRollup(provider);
  rollup.latestBlockTag = LATEST_BLOCK_TAG;
  const gateway = new Gateway(rollup);
  gateway.disableCache();
  const ccip = await serve(gateway, { protocol: 'raw', log: false });
  const gatewayUrl = ccip.endpoint;

  async function send(tx: Parameters<typeof client.writeContract>[0]) {
    const { request } = await client.simulateContract(tx as any);
    const hash = await client.writeContract(request as any);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`tx reverted: ${hash}`);
    return receipt;
  }

  async function deploy(name: string, args: unknown[] = [], libs: Record<string, Address> = {}, file = name) {
    const a = artifact(name, file);
    const hash = await client.deployContract({
      abi: a.abi,
      bytecode: link(a, libs),
      args,
      account: deployer,
    } as any);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error(`deploy ${name} failed`);
    return receipt.contractAddress;
  }

  async function mine(blocks: bigint) {
    await client.mine({ blocks: Number(blocks) });
  }

  /**
   * SelfVerifier proves against `block.number - 1`, so an L2 write is provable only once another
   * block is on top of it (the self-rollup analogue of waiting for the L2 state to be committed).
   */
  async function commitL2() {
    await mine(1n);
  }

  async function now() {
    return (await client.getBlock()).timestamp;
  }

  // ---- verifier (L1 side of the self rollup)
  const gatewayVM = await deploy('GatewayVM');
  const hooks = await deploy('EthVerifierHooks');
  const verifier = await deploy('SelfVerifier', [[gatewayUrl], WINDOW, hooks], {
    GatewayVM: gatewayVM,
  });

  // ---- ENSv2 (L1): root -> eth -> example (alice)
  const labelStore = await deploy('LabelStore', [zeroAddress]);
  const root = await deploy('PermissionedRegistry', [labelStore, deployer, ALL_ROLES]);
  const ethRegistry = await deploy('PermissionedRegistry', [labelStore, deployer, ALL_ROLES]);
  await send({
    address: root,
    abi: abis.permissioned,
    functionName: 'register',
    args: ['eth', deployer, ethRegistry, zeroAddress, 0n, (await now()) + 100n * TTL],
    account: deployer,
  });

  const resolver = await deploy('UnruggableDurinResolver', [root, [{ chainId: BigInt(foundry.id), verifier }]]);

  /** Registers `label.eth` to `owner` with `resolver` and its own user registry. */
  async function registerEth(label: string, owner: Address, resolverAddr: Address = resolver) {
    const userRegistry = await deploy('PermissionedRegistry', [labelStore, owner, ALL_ROLES]);
    await send({
      address: ethRegistry,
      abi: abis.permissioned,
      functionName: 'register',
      args: [label, owner, userRegistry, resolverAddr, OWNER_TOKEN_ROLES, (await now()) + TTL],
      account: deployer,
    });
    return userRegistry;
  }
  await registerEth('example', alice);

  const ur = await deploy('UniversalResolverV2', [
    root,
    await deploy('GatewayProvider', [deployer, [BATCH_GATEWAY]]),
    zeroAddress,
  ]);

  // ---- Durin (L2): example.eth registry, alice admin + registrar, bob owns bob.example.eth
  const l2Factory = await deploy('L2RegistryFactory', [await deploy('L2Registry')]);

  /** Deploys a Durin L2Registry for `name` with `admin` as base-node owner and registrar. */
  async function deployL2Registry(name: string, admin: Address) {
    const { result } = await client.simulateContract({
      address: l2Factory,
      abi: abis.l2Factory,
      functionName: 'deployRegistry',
      args: [name],
      account: admin,
    });
    await send({ address: l2Factory, abi: abis.l2Factory, functionName: 'deployRegistry', args: [name], account: admin });
    const reg = result as Address;
    await send({ address: reg, abi: abis.l2Registry, functionName: 'addRegistrar', args: [admin], account: admin });
    return reg;
  }
  const l2Registry = await deployL2Registry('example.eth', alice);
  await send({
    address: l2Registry,
    abi: abis.l2Registry,
    functionName: 'createSubnode',
    args: [namehash('example.eth'), 'bob', bob, []],
    account: alice,
  });

  // ---- resolver config: example.eth (wildcard) -> L2 registry, chain default verifier
  await send({
    address: resolver,
    abi: abis.resolver,
    functionName: 'setConfig',
    args: [dnsEncode('example.eth'), 0n, l2Registry, true, zeroAddress],
    account: alice,
  });

  async function shutdown() {
    await ccip.shutdown().catch(() => {});
    provider.destroy();
    await anvil.stop().catch(() => {});
  }

  return {
    anvil,
    rpcUrl,
    client,
    accounts: { deployer, alice, bob, carol },
    resolver,
    verifier,
    l2Registry,
    l2Factory,
    ur,
    root,
    ethRegistry,
    gatewayUrl,
    send,
    deploy,
    mine,
    commitL2,
    now,
    registerEth,
    deployL2Registry,
    shutdown,
  };
}

/**
 * Decodes the custom error a call reverted with, unwrapping UniversalResolver `ResolverError`.
 * Returns `{ errorName, args }` or throws the original error if no revert data is found.
 */
export function decodeRevert(err: unknown): { errorName: string; args: readonly unknown[] } {
  let data: Hex | undefined;
  if (err instanceof BaseError) {
    err.walk((e: any) => {
      for (const v of [e?.raw, e?.data]) {
        if (!data && typeof v === 'string' && v.startsWith('0x') && v.length >= 10) data = v as Hex;
      }
      return false;
    });
  }
  if (!data) throw err;
  let decoded = decodeErrorResult({ abi: errorAbi, data });
  while (decoded.errorName === 'ResolverError') {
    decoded = decodeErrorResult({ abi: errorAbi, data: decoded.args![0] as Hex });
  }
  return { errorName: decoded.errorName, args: decoded.args ?? [] };
}

/** Awaits `p`, expecting a revert with custom error `name` (and `args` if given). */
export async function expectRevert(p: Promise<unknown>, name: string, args?: readonly unknown[]) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`expected revert ${name}, but call succeeded`);
  const got = decodeRevert(err);
  if (got.errorName !== name) {
    throw new Error(`expected revert ${name}, got ${got.errorName}(${got.args.join(', ')})`);
  }
  if (args) {
    const norm = (xs: readonly unknown[]) => JSON.stringify(xs, (_, v) => (typeof v === 'bigint' ? v.toString() : typeof v === 'string' ? v.toLowerCase() : v));
    if (norm(got.args) !== norm(args)) {
      throw new Error(`expected ${name}(${norm(args)}), got ${name}(${norm(got.args)})`);
    }
  }
}

// The package tree on a throwaway chain (anvil, or an anvil fork of Arbitrum One), deployed the way
// contracts/script/DeployL2Names.s.sol deploys it, and the `import --fork` dry run on top of it.
// Writes only to the local anvil; never to a live network.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Abi, type Account, type Address, type Client, type Hex, createPublicClient, createWalletClient, getAddress, http, keccak256, publicActions, slice, stringToBytes, toHex, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { redact } from '../gateway/app.ts';
import { readArbState } from './arb.ts';
import { verify } from './execute.ts';
import { planSync } from './plan.ts';
import { summarize, syncPass } from './sync.ts';
import type { Action, ApmPackage, Controllers, Skip } from './types.ts';

const ARTIFACTS = join(import.meta.dirname, '../contracts/out');
const artifact = (name: string): { abi: Abi; bytecode: { object: Hex } } => JSON.parse(readFileSync(join(ARTIFACTS, `${name}.sol`, `${name}.json`), 'utf8'));

const ROLE_REGISTRAR = 1n;
const ROLE_REGISTRAR_ADMIN = ROLE_REGISTRAR << 128n;
const NEVER_EXPIRES = 2n ** 64n - 1n;

/** DNS wire format of a dotted name. */
export function dnsEncode(name: string): Hex {
  const parts = name.split('.').filter(Boolean);
  const out: number[] = [];
  for (const p of parts) {
    const b = stringToBytes(p);
    out.push(b.length, ...b);
  }
  out.push(0);
  return toHex(new Uint8Array(out));
}

/**
 * Resolver implementation (namer = first namespace admin), LabelStore, L2NamesFactory, root registry R,
 * one PackageController per namespace registered under R (reserved, never expires, subregistry = the
 * controller's registry, resolver = its namespace resolver), then R's root roles renounced.
 */
export async function deployPackageStack(
  client: Client & { account?: Account },
  opts: { baseName: string; namespaceAdmins: Address[]; account?: Address | Account },
): Promise<{ factory: Address; root: Address; controllers: Controllers }> {
  const c = client.extend(publicActions) as any;
  const account = opts.account ?? client.account!;
  const from = typeof account === 'string' ? account : account.address;
  const mined = async (hash: Hex) => {
    const r = await c.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`tx reverted: ${hash}`);
    return r;
  };
  const deploy = async (name: string, args: unknown[]) => {
    const a = artifact(name);
    const r = await mined(await c.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account, chain: c.chain }));
    return getAddress(r.contractAddress) as Address;
  };
  const call = async (address: Address, name: string, functionName: string, args: unknown[]) => {
    const { result, request } = await c.simulateContract({ address, abi: artifact(name).abi, functionName, args, account });
    await mined(await c.writeContract(request));
    return result;
  };
  const impl = await deploy('FixedPermissionedResolver', [opts.namespaceAdmins[0]]);
  const labelStore = await deploy('LabelStore', [impl]);
  const factory = await deploy('L2NamesFactory', [labelStore, impl]);
  const root = (await call(factory, 'L2NamesFactory', 'newRegistry', [from, ROLE_REGISTRAR | ROLE_REGISTRAR_ADMIN])) as Address;
  const controllers = {} as Controllers;
  for (const ns of ['dnp', 'public'] as const) {
    const ctl = await deploy('PackageController', [factory, dnsEncode(`${ns}.${opts.baseName}`), opts.namespaceAdmins]);
    const read = (functionName: string) => c.readContract({ address: ctl, abi: artifact('PackageController').abi, functionName }) as Promise<Address>;
    await call(root, 'PermissionedRegistry', 'register', [ns, zeroAddress, await read('registry'), await read('namespaceResolver'), 0n, NEVER_EXPIRES]);
    controllers[ns] = ctl;
  }
  await call(root, 'PermissionedRegistry', 'revokeRootRoles', [ROLE_REGISTRAR | ROLE_REGISTRAR_ADMIN, from]);
  return { factory, root, controllers };
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });
}

// On the throwaway fork: anvil's first dev key is the mirror bot; MIRROR_ADMIN is a code-less stand-in
// (anvil's dev accounts carry code on live chains, and package tokens are minted to the admin as ERC-1155).
const BOT_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADMIN: Address = getAddress(slice(keccak256(stringToBytes('mirror fork: MIRROR_ADMIN stand-in')), 12));

export type ForkImport = {
  packages: ApmPackage[];
  actions: Action[];
  skips: Skip[];
  stats: Awaited<ReturnType<typeof syncPass>>['stats'];
  versionsWritten: number;
  mismatches: string[];
  /** What was compared byte for byte: packages and versions with a convertible contenthash. */
  verified: { packages: number; versions: number };
  /** A second plan after the import (empty = the next mirror pass has nothing to do). */
  replan: Action[];
  controllers: Controllers;
};

/**
 * `import --fork`: anvil fork of Arbitrum One, the package tree deployed (bot = namespace admin and
 * publisher, a separate account = MIRROR_ADMIN and package admin), APM imported through the controllers,
 * then verified byte for byte. `only` restricts APM to those package names (tests).
 */
export async function importOnFork(opts: { mainnet: Client; forkUrl: string; chunk: number; only?: string[]; log?: (m: string) => void; anvilBin?: string }): Promise<ForkImport> {
  const log = opts.log ?? (() => {});
  const port = await freePort();
  const anvil = Instance.anvil({ port, host: '127.0.0.1', forkUrl: opts.forkUrl, hardfork: 'Cancun', disableBlockGasLimit: true, binary: opts.anvilBin ?? 'anvil' });
  try {
    try {
      await anvil.start();
    } catch (e) {
      throw new Error(redact(String((e as Error).message), [opts.forkUrl]));
    }
    const url = `http://127.0.0.1:${port}`;
    const pub = createPublicClient({ chain: arbitrum, transport: http(url) });
    const bot = privateKeyToAccount(BOT_KEY);
    const code = await pub.getCode({ address: ADMIN });
    if (code && code !== '0x') throw new Error(`fork: MIRROR_ADMIN stand-in ${ADMIN} has code`);
    const wallet = createWalletClient({ account: bot, chain: arbitrum, transport: http(url) });
    const { controllers } = await deployPackageStack(wallet, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: [ADMIN, bot.address] });
    log('fork: package tree deployed; reading APM from mainnet');
    const r = await syncPass({ mainnet: opts.mainnet, arb: pub, wallet, controllers, admin: ADMIN, publisher: bot.address, chunk: opts.chunk, only: opts.only });
    const s = summarize(r.packages, r.actions, r.skips);
    log(`fork: executed ${r.txs.length} txs, ${s.versionsToWrite} versions; verifying`);
    const mismatches = await verify(r.packages, pub, controllers, r.skips);
    const whole = new Set(r.skips.filter((k) => k.version === undefined).map((k) => `${k.ns}/${k.name}`));
    const checked = r.packages.filter((p) => !whole.has(`${p.namespace}/${p.name}`) && p.versions.some((v) => v.contenthash));
    const replan = planSync(r.packages, await readArbState(pub, controllers, r.packages), opts.chunk).actions;
    return {
      packages: r.packages,
      actions: r.actions,
      skips: r.skips,
      stats: r.stats,
      versionsWritten: s.versionsToWrite,
      mismatches,
      verified: { packages: checked.length, versions: checked.reduce((n, p) => n + p.versions.filter((v) => v.contenthash).length, 0) },
      replan,
      controllers,
    };
  } finally {
    await anvil.stop().catch(() => {});
  }
}

// One mirror pass: APM (mainnet) -> the Arbitrum PackageControllers. Shared by cli.ts, fork.ts and main.ts.
import { type Address, type Client, type Hex, createPublicClient, createWalletClient, getAddress, http, isAddress } from 'viem';
import { readContract } from 'viem/actions';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum, mainnet } from 'viem/chains';
import { redact } from '../gateway/app.ts';
import { readApm } from './apm.ts';
import { CONTROLLER_ABI, multicall_, readArbState } from './arb.ts';
import { type TxStat, execute, verify } from './execute.ts';
import { planSync } from './plan.ts';
import type { Action, ApmPackage, Controllers, Skip } from './types.ts';

export type Env = (key: string) => string | undefined;
export const DEFAULT_CHUNK = 64;

export const secretsOf = (env: Env) => ['RPC_URL_MAINNET', 'RPC_URL_ARB', 'MIRROR_KEY'].map(env).filter((x): x is string => !!x);
export const need = (env: Env, k: string): string => {
  const v = env(k);
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
export const controllersFromEnv = (env: Env): Controllers => ({
  dnp: need(env, 'PACKAGE_CONTROLLER_DNP') as Address,
  public: need(env, 'PACKAGE_CONTROLLER_PUBLIC') as Address,
});

/**
 * MIRROR_ADMIN: the Blossom Safe that becomes the package admin (token owner) of every mirrored package.
 * Required, a valid address, and never the mirror key itself (the bot is only each package's publisher).
 */
export function mirrorAdmin(env: Env): Address {
  const v = need(env, 'MIRROR_ADMIN');
  if (!isAddress(v, { strict: false })) throw new Error('refused: MIRROR_ADMIN is not a valid address');
  const admin = getAddress(v);
  let key: Address;
  try {
    key = privateKeyToAccount(need(env, 'MIRROR_KEY') as Hex).address;
  } catch {
    throw new Error('refused: MIRROR_KEY is not a valid private key');
  }
  if (admin === key) throw new Error('refused: MIRROR_ADMIN must not be the MIRROR_KEY address (the bot must not admin packages)');
  return admin;
}

/** Shared guard for anything that broadcasts from the CLI (`sync`, `import --live`). */
export function assertLiveAllowed(env: Env, yes: boolean): void {
  const keys = ['MIRROR_KEY', 'MIRROR_ADMIN', 'PACKAGE_CONTROLLER_DNP', 'PACKAGE_CONTROLLER_PUBLIC'];
  const missing = keys.filter((k) => !env(k));
  if (!yes || missing.length) {
    throw new Error(`refused to broadcast: needs --yes and env ${keys.join(', ')}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
  }
  mirrorAdmin(env);
}

/**
 * On-chain pre-flight before any write, on both PackageControllers: `admin` (MIRROR_ADMIN) is a namespace
 * admin, and `publisher` (the key) can create packages (a namespace admin, or adding is open). Throws
 * listing every failed check.
 */
export async function preflight(client: Client, controllers: Controllers, admin: Address, publisher: Address): Promise<void> {
  const read = (ns: keyof Controllers, functionName: 'isNamespaceAdmin' | 'openAdding', args: readonly Address[] = []) =>
    readContract(client, { address: controllers[ns], abi: CONTROLLER_ABI, functionName, args } as any) as Promise<boolean>;
  const missing: string[] = [];
  for (const ns of ['dnp', 'public'] as const) {
    const where = `PACKAGE_CONTROLLER_${ns.toUpperCase()}`;
    const [adminOk, keyAdmin, open] = await Promise.all([read(ns, 'isNamespaceAdmin', [admin]), read(ns, 'isNamespaceAdmin', [publisher]), read(ns, 'openAdding')]);
    if (!adminOk) missing.push(`MIRROR_ADMIN ${admin} is not a namespace admin of ${where}`);
    if (!keyAdmin && !open) missing.push(`MIRROR_KEY ${publisher} cannot create packages on ${where} (not a namespace admin, adding not open)`);
  }
  if (missing.length) throw new Error(`refused to broadcast: pre-flight failed: ${missing.join('; ')}`);
}

/**
 * Pre-flight per package, after planning: every append/tag action targets a package the key publishes
 * (packages created in this pass get the key as publisher). Throws listing every package it can't write.
 */
export async function checkPublishers(client: Client, controllers: Controllers, actions: Action[], publisher: Address): Promise<void> {
  const created = new Set(actions.filter((a) => a.kind === 'create').map((a) => `${a.ns}/${a.name}`));
  const keys = [...new Set(actions.filter((a) => a.kind !== 'create').map((a) => `${a.ns}/${a.name}`))].filter((k) => !created.has(k));
  const ok = await multicall_(
    client,
    keys.map((k) => {
      const [ns, name] = k.split('/') as [keyof Controllers, string];
      return { address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'isPublisher', args: [name, publisher] } as const;
    }),
  );
  const missing = keys.filter((_, i) => !ok[i]);
  if (missing.length) throw new Error(`refused to broadcast: MIRROR_KEY ${publisher} is not a publisher of ${missing.join(', ')}`);
}

export const mainnetClient = (env: Env) => createPublicClient({ chain: mainnet, transport: http(need(env, 'RPC_URL_MAINNET')) });

export function summarize(apm: ApmPackage[], actions: Action[], skips: Skip[]) {
  return {
    packages: apm.length,
    versions: apm.reduce((n, p) => n + p.versions.length, 0),
    actions: {
      create: actions.filter((a) => a.kind === 'create').length,
      append: actions.filter((a) => a.kind === 'append').length,
      tag: actions.filter((a) => a.kind === 'tag').length,
    },
    versionsToWrite: actions.reduce((n, a) => n + ('versions' in a ? a.versions.length : 0), 0),
    skips,
  };
}

export function gasSummary(stats: TxStat[]) {
  const sum = (xs: TxStat[]) => xs.reduce((n, s) => n + s.gasUsed, 0n);
  const creates = stats.filter((s) => s.kind === 'create');
  const appends = stats.filter((s) => s.kind === 'append');
  const tags = stats.filter((s) => s.kind === 'tag');
  const nv = (xs: TxStat[]) => xs.reduce((n, s) => n + s.versions, 0);
  const div = (a: bigint, b: number) => (b ? (a / BigInt(b)).toString() : '0');
  return {
    txs: stats.length,
    totalGas: sum(stats).toString(),
    perCreateTx: div(sum(creates), creates.length),
    perCreatedVersion: div(sum(creates), nv(creates)),
    perAppendTx: div(sum(appends), appends.length),
    perAppendedVersion: div(sum(appends), nv(appends)),
    perTagTx: div(sum(tags), tags.length),
    perVersionOverall: div(sum([...creates, ...appends]), nv([...creates, ...appends])),
  };
}

/** Plans and executes one pass against `arb` (read) using `wallet` (write); returns what happened. */
export async function syncPass(opts: {
  mainnet: Client;
  arb: Client;
  wallet: Parameters<typeof execute>[0];
  controllers: Controllers;
  admin: Address;
  publisher: Address;
  chunk: number;
  /** Restrict APM to these package names (tests). */
  only?: string[];
}) {
  const { packages, skips: apmSkips } = await readApm(opts.mainnet as any, { only: opts.only });
  const arbState = await readArbState(opts.arb, opts.controllers, packages);
  const { actions, skips } = planSync(packages, arbState, opts.chunk, apmSkips);
  await checkPublishers(opts.arb, opts.controllers, actions, opts.publisher);
  const { txs, stats } = await execute(opts.wallet, opts.controllers, actions, { admin: opts.admin, publisher: opts.publisher });
  return { packages, actions, skips, txs, stats };
}

/**
 * One mirror pass (hosted and CLI), env-driven. `opts.chunk` (CLI --chunk) overrides env MIRROR_CHUNK,
 * the hosted default. Runs the on-chain pre-flight before writing. Errors are redacted before they leave.
 */
export async function sync(env: Env, log: (m: string) => void = console.log, opts: { chunk?: number } = {}) {
  const secrets = secretsOf(env);
  try {
    const admin = mirrorAdmin(env);
    const account = privateKeyToAccount(need(env, 'MIRROR_KEY') as Hex);
    const arbUrl = need(env, 'RPC_URL_ARB');
    const wallet = createWalletClient({ account, chain: arbitrum, transport: http(arbUrl) });
    const arb = createPublicClient({ chain: arbitrum, transport: http(arbUrl) });
    const controllers = controllersFromEnv(env);
    const chunk = opts.chunk ?? Number(env('MIRROR_CHUNK') ?? DEFAULT_CHUNK);
    if (!Number.isInteger(chunk) || chunk < 1) throw new Error('chunk must be a positive integer');
    await preflight(arb, controllers, admin, account.address);
    const r = await syncPass({ mainnet: mainnetClient(env), arb, wallet, controllers, admin, publisher: account.address, chunk });
    const s = summarize(r.packages, r.actions, r.skips);
    log(`sync: ${s.packages} packages, ${r.txs.length} txs, ${s.versionsToWrite} versions written, ${r.skips.length} skips`);
    return { ...r, chunk };
  } catch (e) {
    throw new Error(redact(String((e as Error)?.message ?? e), secrets));
  }
}

export { verify };

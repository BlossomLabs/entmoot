// One mirror pass: APM (mainnet) -> Arbitrum registries. Shared by cli.ts and main.ts.
import { type Address, type Client, type Hex, createPublicClient, createWalletClient, getAddress, http, isAddress, keccak256, parseAbi, stringToBytes } from 'viem';
import { readContract } from 'viem/actions';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum, mainnet } from 'viem/chains';
import { redact } from '../gateway/app.ts';
import { readApm } from './apm.ts';
import { readArbState, type Registries } from './arb.ts';
import { type TxStat, execute, verify } from './execute.ts';
import { planSync } from './plan.ts';
import type { Action, ApmPackage, Skip } from './types.ts';

export type Env = (key: string) => string | undefined;
export const DEFAULT_CHUNK = 64;

export const secretsOf = (env: Env) => ['RPC_URL_MAINNET', 'RPC_URL_ARB', 'MIRROR_KEY'].map(env).filter((x): x is string => !!x);
export const need = (env: Env, k: string): string => {
  const v = env(k);
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
export const registriesFromEnv = (env: Env): Registries => ({
  dnp: need(env, 'REGISTRY_DNP') as Address,
  public: need(env, 'REGISTRY_PUBLIC') as Address,
});

/**
 * MIRROR_ADMIN: the Blossom Safe that becomes DEFAULT_ADMIN_ROLE of every mirrored repo (spec §7.3).
 * Required, a valid address, and never the mirror key itself (the bot holds only ADD_PACKAGE/CREATE_VERSION).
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
  if (admin === key) throw new Error('refused: MIRROR_ADMIN must not be the MIRROR_KEY address (the bot must not admin repos)');
  return admin;
}

/** Shared guard for anything that broadcasts from the CLI (`sync`, `import --live`). */
export function assertLiveAllowed(env: Env, yes: boolean): void {
  const keys = ['MIRROR_KEY', 'MIRROR_ADMIN', 'REGISTRY_DNP', 'REGISTRY_PUBLIC'];
  const missing = keys.filter((k) => !env(k));
  if (!yes || missing.length) {
    throw new Error(`refused to broadcast: needs --yes and env ${keys.join(', ')}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
  }
  mirrorAdmin(env);
}

const ACL_ABI = parseAbi(['function hasRole(bytes32 role, address account) view returns (bool)']);
const DEFAULT_ADMIN_ROLE: Hex = `0x${'00'.repeat(32)}`;
const ADD_PACKAGE_ROLE = keccak256(stringToBytes('ADD_PACKAGE_ROLE'));

/**
 * On-chain pre-flight before any write: `admin` holds DEFAULT_ADMIN_ROLE and `publisher` (the key) holds
 * ADD_PACKAGE_ROLE on both registries. Throws listing every missing role.
 */
export async function preflight(client: Client, registries: Registries, admin: Address, publisher: Address): Promise<void> {
  const checks = (['dnp', 'public'] as const).flatMap((ns) => [
    { ns, role: 'DEFAULT_ADMIN_ROLE', id: DEFAULT_ADMIN_ROLE, who: 'MIRROR_ADMIN', account: admin },
    { ns, role: 'ADD_PACKAGE_ROLE', id: ADD_PACKAGE_ROLE, who: 'MIRROR_KEY', account: publisher },
  ]);
  const ok = await Promise.all(
    checks.map((c) => readContract(client, { address: registries[c.ns], abi: ACL_ABI, functionName: 'hasRole', args: [c.id, c.account] })),
  );
  const missing = checks.filter((_, i) => !ok[i]).map((c) => `${c.who} ${c.account} lacks ${c.role} on REGISTRY_${c.ns.toUpperCase()}`);
  if (missing.length) throw new Error(`refused to broadcast: pre-flight failed: ${missing.join('; ')}`);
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
  registries: Registries;
  admin: Address;
  publisher: Address;
  chunk: number;
}) {
  const { packages, skips: apmSkips } = await readApm(opts.mainnet as any);
  const arbState = await readArbState(opts.arb, opts.registries);
  const { actions, skips } = planSync(packages, arbState, opts.chunk, apmSkips);
  const { txs, stats } = await execute(opts.wallet, opts.registries, actions, { admin: opts.admin, publisher: opts.publisher });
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
    const registries = registriesFromEnv(env);
    const chunk = opts.chunk ?? Number(env('MIRROR_CHUNK') ?? DEFAULT_CHUNK);
    if (!Number.isInteger(chunk) || chunk < 1) throw new Error('chunk must be a positive integer');
    await preflight(arb, registries, admin, account.address);
    const r = await syncPass({ mainnet: mainnetClient(env), arb, wallet, registries, admin, publisher: account.address, chunk });
    const s = summarize(r.packages, r.actions, r.skips);
    log(`sync: ${s.packages} packages, ${r.txs.length} txs, ${s.versionsToWrite} versions written, ${r.skips.length} skips`);
    return { ...r, chunk };
  } catch (e) {
    throw new Error(redact(String((e as Error)?.message ?? e), secrets));
  }
}

export { verify };

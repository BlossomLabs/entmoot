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
import { type ReviewStore, type ReviewSummary, reviewPublished } from './review.ts';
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

export type CanCreate = Record<keyof Controllers, boolean>;
export const AWAITING_CREATION = 'awaiting creation by the namespace admin';
/** Printed after the bulk import and with every handover batch (ruling R18). */
export const KEY_REMOVAL_NOTE =
  'If a temporary namespace-admin key ran the bulk import, remove it now from the Safe with setNamespaceAdmin(<key>, false) on both controllers; the Safe stays namespace admin. The hosted bot refuses to run while its key is a namespace admin.';

/**
 * On-chain pre-flight before any write, on both PackageControllers. Always: `admin` (MIRROR_ADMIN) is a
 * namespace admin.
 * Hosted bot / `sync` (ruling R18): the key is a publisher only. Refuses to run if it is a namespace admin
 * (a namespace admin can recoverPackage any package); it may create packages only where adding is open.
 * `bulkImport` (the one-time `import --live` the user runs): the key may be a temporary namespace admin and
 * must be able to create packages (namespace admin, or adding open); remove it right after.
 * Returns where the key may create packages.
 */
export async function preflight(
  client: Client,
  controllers: Controllers,
  admin: Address,
  publisher: Address,
  opts: { bulkImport?: boolean } = {},
): Promise<{ canCreate: CanCreate }> {
  const read = (ns: keyof Controllers, functionName: 'isNamespaceAdmin' | 'openAdding', args: readonly Address[] = []) =>
    readContract(client, { address: controllers[ns], abi: CONTROLLER_ABI, functionName, args } as any) as Promise<boolean>;
  const missing: string[] = [];
  const keyAdminOf: string[] = [];
  const canCreate = { dnp: false, public: false } as CanCreate;
  for (const ns of ['dnp', 'public'] as const) {
    const where = `PACKAGE_CONTROLLER_${ns.toUpperCase()}`;
    const [adminOk, keyAdmin, open] = await Promise.all([read(ns, 'isNamespaceAdmin', [admin]), read(ns, 'isNamespaceAdmin', [publisher]), read(ns, 'openAdding')]);
    if (!adminOk) missing.push(`MIRROR_ADMIN ${admin} is not a namespace admin of ${where}`);
    if (keyAdmin) keyAdminOf.push(where);
    canCreate[ns] = opts.bulkImport ? keyAdmin || open : open;
    if (opts.bulkImport && !canCreate[ns]) missing.push(`MIRROR_KEY ${publisher} cannot create packages on ${where} (not a namespace admin, adding not open)`);
  }
  if (!opts.bulkImport && keyAdminOf.length) {
    throw new Error(
      `refused to run: MIRROR_KEY ${publisher} is a namespace admin of ${keyAdminOf.join(', ')}; the hosted bot must be a publisher only ` +
        `(a namespace admin can recover any package). Remove it with setNamespaceAdmin(${publisher}, false) from the Safe, which stays admin.`,
    );
  }
  if (missing.length) throw new Error(`refused to broadcast: pre-flight failed: ${missing.join('; ')}`);
  return { canCreate };
}

/**
 * Where the key may not create packages, a new APM package (a `create` action) and every later action on it
 * are skipped and logged as awaiting creation by the namespace admin; the next pass after the admin creates
 * it (with the key as publisher) mirrors its versions.
 */
export function deferCreates(actions: Action[], canCreate: CanCreate, log: (m: string) => void): { actions: Action[]; skips: Skip[] } {
  const waiting = new Set(actions.filter((a) => a.kind === 'create' && !canCreate[a.ns]).map((a) => `${a.ns}/${a.name}`));
  const skips: Skip[] = [];
  for (const k of waiting) {
    const [ns, name] = k.split('/') as [keyof Controllers, string];
    skips.push({ ns, name, reason: AWAITING_CREATION });
    log(`sync: ${k} ${AWAITING_CREATION}`);
  }
  return { actions: actions.filter((a) => !waiting.has(`${a.ns}/${a.name}`)), skips };
}

export const KEY_NOT_PUBLISHER = 'skipped: MIRROR_KEY is not a publisher of this package (KEY_NOT_PUBLISHER)';

/**
 * Per package, after planning: append/tag actions on an existing package the key doesn't publish are
 * skipped and logged (the package admin re-adds the key with addPublisher); every other package keeps
 * syncing. Packages created in this pass get the key as publisher.
 */
export async function skipUnpublished(
  client: Client,
  controllers: Controllers,
  actions: Action[],
  publisher: Address,
  log: (m: string) => void,
): Promise<{ actions: Action[]; skips: Skip[] }> {
  const created = new Set(actions.filter((a) => a.kind === 'create').map((a) => `${a.ns}/${a.name}`));
  const keys = [...new Set(actions.filter((a) => a.kind !== 'create').map((a) => `${a.ns}/${a.name}`))].filter((k) => !created.has(k));
  const ok = await multicall_(
    client,
    keys.map((k) => {
      const [ns, name] = k.split('/') as [keyof Controllers, string];
      return { address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'isPublisher', args: [name, publisher] } as const;
    }),
  );
  const blocked = new Set(keys.filter((_, i) => !ok[i]));
  const skips: Skip[] = [];
  for (const k of blocked) {
    const [ns, name] = k.split('/') as [keyof Controllers, string];
    skips.push({ ns, name, reason: KEY_NOT_PUBLISHER });
    log(`sync: ${k} ${KEY_NOT_PUBLISHER}`);
  }
  return { actions: actions.filter((a) => !blocked.has(`${a.ns}/${a.name}`)), skips };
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
  /** Where the key may create packages (from `preflight`); default: everywhere (bulk import, fork). */
  canCreate?: CanCreate;
  log?: (m: string) => void;
  /** APM source; default readApm(mainnet) (tests pass fixtures). */
  apm?: () => Promise<{ packages: ApmPackage[]; skips: Skip[] }>;
}) {
  const { packages, skips: apmSkips } = await (opts.apm ?? (() => readApm(opts.mainnet as any, { only: opts.only })))();
  const arbState = await readArbState(opts.arb, opts.controllers, packages);
  const planned = planSync(packages, arbState, opts.chunk, apmSkips);
  const log = opts.log ?? (() => {});
  const deferred = deferCreates(planned.actions, opts.canCreate ?? { dnp: true, public: true }, log);
  const allowed = await skipUnpublished(opts.arb, opts.controllers, deferred.actions, opts.publisher, log);
  const actions = allowed.actions;
  const skips = [...planned.skips, ...deferred.skips, ...allowed.skips];
  const { txs, stats } = await execute(opts.wallet, opts.controllers, actions, { admin: opts.admin, publisher: opts.publisher });
  return { packages, actions, skips, txs, stats };
}

/**
 * One mirror pass (hosted and CLI), env-driven. `opts.chunk` (CLI --chunk) overrides env MIRROR_CHUNK,
 * the hosted default. Runs the on-chain pre-flight before writing. Errors are redacted before they leave.
 * After a copy-bot pass (not the bulk import) the review hook may hire the reviewer for the versions just
 * published (mirror/review.ts); it never throws, so it cannot fail or block the pass.
 * `opts.reviewStore` is the hosted bot's review ledger (Deno KV); without it (the CLI) no review is requested (R21). `opts.apm` and `opts.fetch` replace the APM read and the reviewer HTTP client (tests).
 */
export async function sync(
  env: Env,
  log: (m: string) => void = console.log,
  opts: { chunk?: number; bulkImport?: boolean; apm?: () => Promise<{ packages: ApmPackage[]; skips: Skip[] }>; fetch?: typeof globalThis.fetch; reviewStore?: ReviewStore } = {},
) {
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
    const { canCreate } = await preflight(arb, controllers, admin, account.address, { bulkImport: opts.bulkImport });
    const r = await syncPass({ mainnet: mainnetClient(env), arb, wallet, controllers, admin, publisher: account.address, chunk, canCreate, log, apm: opts.apm });
    const s = summarize(r.packages, r.actions, r.skips);
    log(`sync: ${s.packages} packages, ${r.txs.length} txs, ${s.versionsToWrite} versions written, ${r.skips.length} skips`);
    let reviews: ReviewSummary | undefined;
    if (opts.bulkImport) {
      // the one-time import is not the copy bot
    } else if (opts.reviewStore) {
      reviews = await reviewPublished(env, { arb, account, actions: r.actions, log, fetch: opts.fetch, store: opts.reviewStore, secrets });
    } else if (env('REVIEW_ENDPOINT') || env('REVIEW_BUDGET_USDC_PER_DAY')) {
      log('review: not run: only the hosted bot requests reviews (one review-enabled runner per key, ruling R21); unset REVIEW_* for CLI sync');
    }
    return { ...r, chunk, reviews };
  } catch (e) {
    throw new Error(redact(String((e as Error)?.message ?? e), secrets));
  }
}

export { verify };

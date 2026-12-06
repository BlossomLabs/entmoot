// Usage (bun --env-file=.env mirror/cli.ts):
//   plan                         write mirror/out/report.json (what a sync would do)
//   import --fork [--chunk N]    anvil fork of Arbitrum, deploy the package tree (as DeployL2Names does),
//                                import all of APM through the PackageControllers, verify byte for byte
//   import --live --yes [--chunk N]   REFUSES unless MIRROR_KEY, MIRROR_ADMIN, PACKAGE_CONTROLLER_DNP,
//                                PACKAGE_CONTROLLER_PUBLIC are set (MIRROR_ADMIN a valid address != the key's),
//                                and, before writing, unless MIRROR_ADMIN is a namespace admin and the key can
//                                create packages on both controllers (packages it doesn't publish are skipped).
//                                One-time bulk import: the key may be a temporary namespace admin; remove it
//                                right after with setNamespaceAdmin(key, false) (the Safe stays admin)
//   sync --yes [--chunk N]       one mirror pass, as the hosted bot: same guard, but refuses to run if the key
//                                is a namespace admin (publisher only, ruling R18); new packages wait for the
//                                namespace admin unless adding is open
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http } from 'viem';
import { arbitrum } from 'viem/chains';
import { redact } from '../gateway/app.ts';
import { readApm } from './apm.ts';
import { readArbState } from './arb.ts';
import { verify } from './execute.ts';
import { importOnFork } from './fork.ts';
import { planSync } from './plan.ts';
import { DEFAULT_CHUNK, KEY_REMOVAL_NOTE, assertLiveAllowed, controllersFromEnv, type Env, gasSummary, mainnetClient, need, secretsOf, summarize, sync } from './sync.ts';

const env: Env = (k) => process.env[k];
const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
/** --chunk N if given (undefined otherwise: the live path then falls back to MIRROR_CHUNK). */
const chunkArg = (() => {
  const i = args.indexOf('--chunk');
  return i >= 0 ? Number(args[i + 1]) : undefined;
})();
const chunk = chunkArg ?? DEFAULT_CHUNK;
const OUT = join(import.meta.dirname, 'out');
const log = (m: string) => console.log(redact(m, secretsOf(env)));

const writeReport = (report: unknown) => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
  log(`wrote ${join('mirror', 'out', 'report.json')}`);
};

async function cmdPlan() {
  const apm = await readApm(mainnetClient(env));
  let arbState = new Map();
  if (env('PACKAGE_CONTROLLER_DNP') && env('PACKAGE_CONTROLLER_PUBLIC') && env('RPC_URL_ARB')) {
    arbState = await readArbState(createPublicClient({ chain: arbitrum, transport: http(env('RPC_URL_ARB')!) }), controllersFromEnv(env), apm.packages);
  } else log('plan: no PACKAGE_CONTROLLER_*/RPC_URL_ARB set, planning against empty Arbitrum state');
  const { actions, skips } = planSync(apm.packages, arbState, chunk, apm.skips);
  const s = summarize(apm.packages, actions, skips);
  log(`plan: ${s.packages} packages, ${s.versions} versions, actions ${JSON.stringify(s.actions)}, ${skips.length} skips`);
  writeReport({ mode: 'plan', chunk, ...s });
}

async function cmdFork() {
  const t0 = Date.now();
  const r = await importOnFork({ mainnet: mainnetClient(env), forkUrl: need(env, 'RPC_URL_ARB'), chunk, log, anvilBin: env('ANVIL_BIN') });
  const s = summarize(r.packages, r.actions, r.skips);
  const gas = gasSummary(r.stats);
  writeReport({ mode: 'import-fork', chunk, ...s, mismatches: { count: r.mismatches.length, items: r.mismatches.slice(0, 100) }, verified: r.verified, replan: r.replan.length, gas, seconds: Math.round((Date.now() - t0) / 1000) });
  log(`fork: ${s.packages} packages, ${s.versionsToWrite} versions, ${r.skips.length} skips, ${r.mismatches.length} mismatches, ${r.replan.length} actions left`);
  log(`fork: gas ${JSON.stringify(gas)}`);
  if (r.mismatches.length || r.replan.length) process.exitCode = 1;
}

async function cmdLive() {
  assertLiveAllowed(env, flag('--yes'));
  // the one-time bulk import may use a temporary namespace-admin key (ruling R18); the reminder to remove it
  // is printed whether the import succeeds or fails
  try {
    const r = await sync(env, log, { chunk: chunkArg, bulkImport: true });
    const arb = createPublicClient({ chain: arbitrum, transport: http(need(env, 'RPC_URL_ARB')) });
    const mismatches = await verify(r.packages, arb, controllersFromEnv(env), r.skips);
    writeReport({ mode: 'import-live', chunk: r.chunk, ...summarize(r.packages, r.actions, r.skips), mismatches: { count: mismatches.length, items: mismatches.slice(0, 100) }, gas: gasSummary(r.stats) });
    if (mismatches.length) process.exitCode = 1;
  } finally {
    log(KEY_REMOVAL_NOTE);
  }
}

async function main() {
  const [cmd, sub] = args;
  if (cmd === 'plan') return cmdPlan();
  if (cmd === 'sync') {
    assertLiveAllowed(env, flag('--yes'));
    return void (await sync(env, log, { chunk: chunkArg }));
  }
  if (cmd === 'import' && flag('--fork')) return cmdFork();
  if (cmd === 'import' && flag('--live')) return cmdLive();
  throw new Error(`usage: cli.ts plan | sync | import --fork | import --live --yes [--chunk N] (got: ${cmd ?? ''} ${sub ?? ''})`);
}

main().catch((e) => {
  console.error(redact(String(e?.message ?? e), secretsOf(env)));
  process.exitCode = 1;
});

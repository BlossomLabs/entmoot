// Usage (bun --env-file=.env mirror/cli.ts):
//   plan                         write mirror/out/report.json (what a sync would do)
//   import --fork [--chunk N]    anvil fork of Arbitrum, deploy registries, import all of APM, verify
//   import --live --yes [--chunk N]   REFUSES unless MIRROR_KEY, MIRROR_ADMIN, REGISTRY_DNP, REGISTRY_PUBLIC
//                                are set (MIRROR_ADMIN a valid address != the key's), and, before writing,
//                                unless MIRROR_ADMIN holds DEFAULT_ADMIN_ROLE and the key ADD_PACKAGE_ROLE
//                                on both registries
//   sync --yes [--chunk N]       one mirror pass (same guard as import --live)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { redact } from '../gateway/app.ts';
import { readApm } from './apm.ts';
import { readArbState, type Registries } from './arb.ts';
import { verify } from './execute.ts';
import { planSync } from './plan.ts';
import { DEFAULT_CHUNK, assertLiveAllowed, type Env, gasSummary, mainnetClient, need, registriesFromEnv, secretsOf, summarize, sync, syncPass } from './sync.ts';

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
const ARTIFACTS = join(import.meta.dirname, '../contracts/out');
const log = (m: string) => console.log(redact(m, secretsOf(env)));

const writeReport = (report: unknown) => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
  log(`wrote ${join('mirror', 'out', 'report.json')}`);
};

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });
}

async function cmdPlan() {
  const apm = await readApm(mainnetClient(env));
  let arbState = new Map();
  if (env('REGISTRY_DNP') && env('REGISTRY_PUBLIC') && env('RPC_URL_ARB')) {
    arbState = await readArbState(createPublicClient({ chain: arbitrum, transport: http(env('RPC_URL_ARB')!) }), registriesFromEnv(env));
  } else log('plan: no REGISTRY_*/RPC_URL_ARB set, planning against empty Arbitrum state');
  const { actions, skips } = planSync(apm.packages, arbState, chunk, apm.skips);
  const s = summarize(apm.packages, actions, skips);
  log(`plan: ${s.packages} packages, ${s.versions} versions, actions ${JSON.stringify(s.actions)}, ${skips.length} skips`);
  writeReport({ mode: 'plan', chunk, ...s });
}

async function cmdFork() {
  const t0 = Date.now();
  const forkUrl = need(env, 'RPC_URL_ARB');
  const secrets = secretsOf(env);
  const port = await freePort();
  const anvil = Instance.anvil({ port, host: '127.0.0.1', forkUrl, disableBlockGasLimit: true, binary: env('ANVIL_BIN') ?? 'anvil' });
  try {
    try {
      await anvil.start();
    } catch (e) {
      throw new Error(redact(String((e as Error).message), secrets));
    }
    const url = `http://127.0.0.1:${port}`;
    const pub = createPublicClient({ chain: arbitrum, transport: http(url) });
    // anvil's well-known first dev account: admin + publisher on the throwaway fork
    const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    const wallet = createWalletClient({ account, chain: arbitrum, transport: http(url) });
    const art = JSON.parse(readFileSync(join(ARTIFACTS, 'PackageRegistryFactory.sol', 'PackageRegistryFactory.json'), 'utf8'));
    const deployTx = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode.object as Hex });
    const factory = (await pub.waitForTransactionReceipt({ hash: deployTx })).contractAddress as Address;
    const deployReg = async (name: string) => {
      const a = [name, account.address, account.address] as const;
      const { result, request } = await pub.simulateContract({ address: factory, abi: art.abi, functionName: 'deployRegistry', args: a, account });
      await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request as any) });
      return result as Address;
    };
    const registries: Registries = { dnp: await deployReg('dnp.dappnode.eth'), public: await deployReg('public.dappnode.eth') };
    log('fork: factory + registries deployed; reading APM from mainnet');

    const r = await syncPass({ mainnet: mainnetClient(env), arb: pub, wallet, registries, admin: account.address, publisher: account.address, chunk });
    const s = summarize(r.packages, r.actions, r.skips);
    log(`fork: executed ${r.txs.length} txs, ${s.versionsToWrite} versions; verifying`);
    const mismatches = await verify(r.packages, pub, registries, r.skips);
    const gas = gasSummary(r.stats);
    writeReport({ mode: 'import-fork', chunk, ...s, mismatches: { count: mismatches.length, items: mismatches.slice(0, 100) }, gas, seconds: Math.round((Date.now() - t0) / 1000) });
    log(`fork: ${s.packages} packages, ${s.versionsToWrite} versions, ${r.skips.length} skips, ${mismatches.length} mismatches`);
    log(`fork: gas ${JSON.stringify(gas)}`);
    if (mismatches.length) process.exitCode = 1;
  } finally {
    await anvil.stop().catch(() => {});
  }
}

async function cmdLive() {
  assertLiveAllowed(env, flag('--yes'));
  const r = await sync(env, log, { chunk: chunkArg });
  const arb = createPublicClient({ chain: arbitrum, transport: http(need(env, 'RPC_URL_ARB')) });
  const mismatches = await verify(r.packages, arb, registriesFromEnv(env), r.skips);
  writeReport({ mode: 'import-live', chunk: r.chunk, ...summarize(r.packages, r.actions, r.skips), mismatches: { count: mismatches.length, items: mismatches.slice(0, 100) }, gas: gasSummary(r.stats) });
  if (mismatches.length) process.exitCode = 1;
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

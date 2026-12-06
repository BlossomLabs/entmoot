// Bug-hunter entrypoint (bun). Dry-run by default: prints what it would claim and sends nothing; a dry run reads the
// state file but never advances or writes it.
// `--live --yes` files claims. `--once` scans a single time and exits. Configuration is environment only:
// RPC_URL_ARB, REVIEW_REGISTRY, BOUNTY_POOL, REVIEW_FROM_BLOCK (deployment block), HUNTER_KEY_FILE (live only),
// IPFS_GATEWAY, POLL_SECONDS. The key is read from a file; keys and RPC URLs are never logged.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Address, type Client, type Hex, createPublicClient, http, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getBlockNumber } from 'viem/actions';
import { arbitrum } from 'viem/chains';
import { redact } from '../../gateway/app.ts';
import { checkSecrets } from '../reviewer/checks/secrets.ts';
import { checkVulns, defaultRun } from '../reviewer/checks/vulns.ts';
import { DEFAULT_GATEWAY, DEFAULT_MAX_BYTES, fetchRelease } from '../reviewer/ipfs.ts';
import { type Release, loadRelease } from '../reviewer/release.ts';
import { type ScanDeps, type ScanResult, type ScanState, newScanState, scanOnce } from './scan.ts';

type Env = Record<string, string | undefined>;

function hunterKey(path: string): Hex {
  if (statSync(path).mode & 0o077) throw new Error('HUNTER_KEY_FILE must not be readable by group or others (chmod 600)');
  const key = readFileSync(path, 'utf8').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('HUNTER_KEY_FILE must hold one 0x-prefixed private key');
  return key as Hex;
}

type Saved = { from: bigint; state: ScanState };

/** Cursor and per-release retry state survive restarts. */
function loadState(path: string): Saved | undefined {
  if (!existsSync(path)) return undefined;
  const j = JSON.parse(readFileSync(path, 'utf8'));
  return { from: BigInt(j.from), state: { attempts: new Map(j.attempts), terminal: new Map(j.terminal) } };
}

/** Atomic: write a temp file, then rename over the state file. */
function saveState(path: string, from: bigint, state: ScanState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ from: from.toString(), attempts: [...state.attempts], terminal: [...state.terminal] }));
  renameSync(tmp, path);
}

export type RunOverrides = Partial<Pick<ScanDeps, 'client' | 'loadRelease' | 'disposeRelease' | 'checkVulns' | 'checkSecrets' | 'outDir' | 'log'>>;

/** Runs the hunter; resolves with the block cursor after the last cycle when `--once` is given. */
export async function runHunter(argv: string[], env: Env, o: RunOverrides = {}): Promise<{ from: bigint; state: ScanState }> {
  const secrets = ['RPC_URL_ARB'].map((k) => env[k]).filter((x): x is string => !!x);
  const log = o.log ?? ((m: string) => console.error(redact(m, secrets)));
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const address = (k: string): Address => {
    const v = need(k);
    if (!isAddress(v)) throw new Error(`${k} must be an address`);
    return v;
  };
  const args = new Set(argv);
  const live = args.has('--live');
  if (live && !args.has('--yes')) throw new Error('--live files real claims; pass --yes to confirm');
  const once = args.has('--once');

  const client: Client = o.client ?? createPublicClient({ chain: arbitrum, transport: http(need('RPC_URL_ARB')) });
  const claimer = live ? privateKeyToAccount(hunterKey(need('HUNTER_KEY_FILE'))) : undefined;
  const gateway = env.IPFS_GATEWAY ?? DEFAULT_GATEWAY;
  const addresses = { registry: address('REVIEW_REGISTRY'), pool: address('BOUNTY_POOL'), fromBlock: BigInt(need('REVIEW_FROM_BLOCK')) };
  const outDir = o.outDir ?? join(import.meta.dirname, 'out');
  log(`hunter ${live ? 'LIVE' : 'dry-run'}${claimer ? ` as ${claimer.address}` : ''}; reports in ${outDir}`);

  const stateFile = env.HUNTER_STATE_FILE ?? join(import.meta.dirname, 'out', 'state.json');
  const saved = loadState(stateFile);
  const state = saved?.state ?? newScanState();
  const deps: ScanDeps = {
    state,
    client,
    addresses,
    loadRelease:
      o.loadRelease ??
      (async (contenthash: Hex) => {
        const dir = await mkdtemp(join(tmpdir(), 'hunter-release-'));
        try {
          await fetchRelease(contenthash, dir, { gateway, maxBytes: DEFAULT_MAX_BYTES });
          return await loadRelease(dir);
        } catch (e) {
          await rm(dir, { recursive: true, force: true });
          throw e;
        }
      }),
    disposeRelease: o.disposeRelease ?? (o.loadRelease ? undefined : (r: Release) => rm(r.dir, { recursive: true, force: true })),
    checkVulns: o.checkVulns ?? ((r, at) => checkVulns(r, at, { run: defaultRun, fetch })),
    checkSecrets: o.checkSecrets ?? ((r) => checkSecrets(r)),
    outDir,
    live,
    claimer,
    log,
  };

  let from = saved && saved.from > addresses.fromBlock ? saved.from : addresses.fromBlock;
  for (;;) {
    const head = await getBlockNumber(client, { cacheTime: 0 });
    try {
      const results = await scanOnce(deps, from);
      // Advance only when every release was handled, so failed scans are retried. Releases handled (including
      // clean ones) are not re-scanned afterwards, so advisories published later are not rechecked.
      // A dry run never moves or saves the cursor, so a later --live run still sees the releases it previewed.
      if (live && !results.some((r: ScanResult) => r.action === 'scan-failed')) from = head + 1n;
    } catch (e: any) {
      log(`scan error: ${redact(String(e?.message ?? e), secrets)}`);
    }
    if (live) saveState(stateFile, from, state);
    if (once) return { from, state };
    await new Promise((r) => setTimeout(r, Number(env.POLL_SECONDS ?? 300) * 1000));
  }
}

// bun sets import.meta.main; under vitest/node it is undefined, so importing this file has no side effects.
if ((import.meta as any).main) {
  runHunter(process.argv.slice(2), process.env).catch((e) => {
    console.error(redact(`hunter failed: ${String(e?.message ?? e)}`, [process.env.RPC_URL_ARB ?? '']));
    process.exit(1);
  });
}

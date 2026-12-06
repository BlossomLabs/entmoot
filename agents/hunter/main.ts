// Bug-hunter entrypoint (bun). Dry-run by default: prints what it would claim and sends nothing.
// `--live --yes` files claims. `--once` scans a single time and exits. Configuration is environment only:
// RPC_URL_ARB, REVIEW_REGISTRY, BOUNTY_POOL, REVIEW_FROM_BLOCK (deployment block), HUNTER_KEY_FILE (live only),
// IPFS_GATEWAY, POLL_SECONDS. The key is read from a file; keys and RPC URLs are never logged.
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, type Hex, createPublicClient, http, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { getBlockNumber } from 'viem/actions';
import { redact } from '../../gateway/app.ts';
import { checkSecrets } from '../reviewer/checks/secrets.ts';
import { checkVulns, defaultRun } from '../reviewer/checks/vulns.ts';
import { DEFAULT_GATEWAY, DEFAULT_MAX_BYTES, fetchRelease } from '../reviewer/ipfs.ts';
import { type Release, loadRelease } from '../reviewer/release.ts';
import { scanOnce } from './scan.ts';

const env = process.env;
const REPUTATION: Address = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63';
const secrets = ['RPC_URL_ARB'].map((k) => env[k]).filter((x): x is string => !!x);
const log = (m: string) => console.error(redact(m, secrets));

function need(k: string): string {
  const v = env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
}
function address(k: string): Address {
  const v = need(k);
  if (!isAddress(v)) throw new Error(`${k} must be an address`);
  return v;
}
function hunterKey(path: string): Hex {
  if (statSync(path).mode & 0o077) throw new Error('HUNTER_KEY_FILE must not be readable by group or others (chmod 600)');
  const key = readFileSync(path, 'utf8').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('HUNTER_KEY_FILE must hold one 0x-prefixed private key');
  return key as Hex;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const live = args.has('--live');
  if (live && !args.has('--yes')) throw new Error('--live files real claims; pass --yes to confirm');
  const once = args.has('--once');

  const client = createPublicClient({ chain: arbitrum, transport: http(need('RPC_URL_ARB')) });
  const claimer = live ? privateKeyToAccount(hunterKey(need('HUNTER_KEY_FILE'))) : undefined;
  const gateway = env.IPFS_GATEWAY ?? DEFAULT_GATEWAY;
  const addresses = { registry: address('REVIEW_REGISTRY'), pool: address('BOUNTY_POOL'), reputation: REPUTATION, fromBlock: BigInt(need('REVIEW_FROM_BLOCK')) };
  const outDir = join(import.meta.dirname, 'out');
  log(`hunter ${live ? 'LIVE' : 'dry-run'}${claimer ? ` as ${claimer.address}` : ''}; reports in ${outDir}`);

  const deps = {
    client,
    addresses,
    loadRelease: async (contenthash: Hex) => {
      const dir = await mkdtemp(join(tmpdir(), 'hunter-release-'));
      try {
        await fetchRelease(contenthash, dir, { gateway, maxBytes: DEFAULT_MAX_BYTES });
        return await loadRelease(dir);
      } catch (e) {
        await rm(dir, { recursive: true, force: true });
        throw e;
      }
    },
    disposeRelease: (r: Release) => rm(r.dir, { recursive: true, force: true }),
    checkVulns: (r: Release, at: Date) => checkVulns(r, at, { run: defaultRun, fetch }),
    checkSecrets: (r: Release) => checkSecrets(r),
    outDir,
    live,
    claimer,
    log,
  };

  let from = addresses.fromBlock;
  for (;;) {
    const head = await getBlockNumber(client);
    try {
      const results = await scanOnce(deps, from);
      // advance only when every release was handled, so failed scans are retried
      if (!results.some((r) => r.action === 'scan-failed')) from = head + 1n;
    } catch (e: any) {
      log(`scan error: ${String(e?.message ?? e)}`);
    }
    if (once) return;
    await new Promise((r) => setTimeout(r, Number(env.POLL_SECONDS ?? 300) * 1000));
  }
}

main().catch((e) => {
  log(`hunter failed: ${String(e?.message ?? e)}`);
  process.exit(1);
});

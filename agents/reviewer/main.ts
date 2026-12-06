// Reviewer service entrypoint (bun). Configuration is environment only; see agents/reviewer/README.md.
// `review --dry-run <contenthash>` runs one review and prints it instead of serving (dryrun.ts).
// Secrets are never logged: the agent key is read from AGENT_KEY_FILE, and every logged error is redacted.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { createFacilitatorConfig } from '@coinbase/x402';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { type Address, type Hex, createWalletClient, http, isAddress, parseAbi, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { redact } from '../../gateway/app.ts';
import { NETWORK, assertFacilitatorSupportsNetwork, createApp, entmootOrigin } from './app.ts';
import { defaultRun } from './checks/vulns.ts';
import { dryRunReview } from './dryrun.ts';
import { DEFAULT_GATEWAY, DEFAULT_MAX_BYTES } from './ipfs.ts';
import { DEFAULT_JOB_TIMEOUT_MS, DEFAULT_SECRETS_TIMEOUT_MS, JobStore, defaultChecks } from './jobs.ts';
import { anthropicReviewer } from './model.ts';
import { checkBaseNodes } from './resolve.ts';
import { pinnerFromEnv } from './pin.ts';

declare const Bun: any;
const env = process.env;

function need(k: string): string {
  const v = env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
}
function address(k: string, optional = false): Address | undefined {
  const v = env[k];
  if (!v && optional) return undefined;
  if (!v || !isAddress(v)) throw new Error(`${k} must be an address`);
  return v;
}

function positiveInt(k: string, fallback: number): number {
  const n = Number(env[k] ?? fallback);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${k} must be a positive integer`);
  return n;
}

/** Reads the agent key from a file that only its owner can read. */
function agentKey(path: string): Hex {
  const st = statSync(path);
  if (st.mode & 0o077) throw new Error('AGENT_KEY_FILE must not be readable by group or others (chmod 600)');
  const key = readFileSync(path, 'utf8').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('AGENT_KEY_FILE must hold one 0x-prefixed private key');
  return key as Hex;
}

/** 0.0005 ETH: many attest transactions on Arbitrum One. */
const DEFAULT_MIN_GAS_WEI = 500_000_000_000_000n;
const SECRET_KEYS = ['RPC_URL_ARB', 'ANTHROPIC_API_KEY', 'PINATA_JWT', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET'];
const secrets = SECRET_KEYS.map((k) => env[k]).filter((x): x is string => !!x);

async function main() {
  const corsOrigin = entmootOrigin(env.ENTMOOT_ORIGIN); // fails before any chain read on a malformed origin
  const rpc = need('RPC_URL_ARB');
  const account = privateKeyToAccount(agentKey(need('AGENT_KEY_FILE')));
  const agentId = BigInt(need('AGENT_ID'));
  const reviewRegistry = address('REVIEW_REGISTRY')!;
  const client = createWalletClient({ account, chain: arbitrum, transport: http(rpc) }).extend(publicActions);
  if ((await client.getChainId()) !== arbitrum.id) throw new Error('RPC_URL_ARB is not Arbitrum One');

  // Fail fast when the wallet cannot attest for AGENT_ID.
  const identity = await client.readContract({ address: reviewRegistry, abi: parseAbi(['function identity() view returns (address)']), functionName: 'identity' });
  const authorized = await client.readContract({
    address: identity,
    abi: parseAbi(['function isAuthorizedOrOwner(address spender, uint256 agentId) view returns (bool)']),
    functionName: 'isAuthorizedOrOwner',
    args: [account.address, agentId],
  });
  if (!authorized) throw new Error(`the agent wallet ${account.address} is not owner or operator of agent ${agentId}`);
  // Fail fast when a configured PackageController does not serve <ns>.dappnode.blossomlabs.eth: the request
  // path computes names' nodes locally from that suffix.
  const packageControllers = { dnp: address('PACKAGE_CONTROLLER_DNP', true), public: address('PACKAGE_CONTROLLER_PUBLIC', true) };
  await checkBaseNodes(client, packageControllers);
  const minGasBalanceWei = BigInt(env.MIN_GAS_WEI ?? DEFAULT_MIN_GAS_WEI);
  const balance = await client.getBalance({ address: account.address });
  if (balance < minGasBalanceWei) console.error(`warning: agent wallet balance ${balance} wei is below MIN_GAS_WEI; payments are refused until it is funded`);

  const cdp = createFacilitatorConfig(need('CDP_API_KEY_ID'), need('CDP_API_KEY_SECRET'));
  const facilitator = new HTTPFacilitatorClient({ ...cdp, ...(env.X402_FACILITATOR_URL ? { url: env.X402_FACILITATOR_URL } : {}) });
  const x402 = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
  await x402.initialize();
  assertFacilitatorSupportsNetwork(x402);

  const dataDir = env.DATA_DIR ?? '.';
  const { app } = createApp({
    client,
    account,
    agentId,
    reviewRegistry,
    packageControllers,
    priceUsdc: env.PRICE_USDC ?? '1',
    x402,
    store: new JobStore(join(dataDir, 'reviewer-jobs.json')),
    job: {
      ipfs: { gateway: env.IPFS_GATEWAY ?? DEFAULT_GATEWAY, maxBytes: positiveInt('MAX_RELEASE_BYTES', DEFAULT_MAX_BYTES) },
      checks: defaultChecks({ run: defaultRun, fetch }, { secretsTimeoutMs: positiveInt('REVIEW_SECRETS_TIMEOUT_MS', DEFAULT_SECRETS_TIMEOUT_MS) }),
      review: anthropicReviewer(new Anthropic({ apiKey: need('ANTHROPIC_API_KEY') })),
      pin: pinnerFromEnv(env),
      timeoutMs: positiveInt('REVIEW_JOB_TIMEOUT_MS', DEFAULT_JOB_TIMEOUT_MS),
    },
    secrets,
    maxConcurrentJobs: positiveInt('MAX_CONCURRENT_JOBS', 1),
    minGasBalanceWei,
    entmootOrigin: corsOrigin,
    log: (m) => console.error(redact(m, secrets)),
  });
  const port = positiveInt('PORT', 8080);
  Bun.serve({ port, fetch: app.fetch, idleTimeout: 60 });
  console.log(`reviewer agent ${agentId} (${account.address}) listening on :${port}`);
}

const argv = process.argv.slice(2);
if (argv[0] === 'review') {
  // `review --dry-run <contenthash>`: no server, no key, no payment, no attestation (agents/reviewer/README.md)
  dryRunReview(argv, env).catch((e) => {
    console.error(`dry run failed: ${redact(String(e?.message ?? e), secrets)}`);
    process.exit(1);
  });
} else {
  main().catch((e) => {
    console.error(`reviewer failed to start: ${redact(String(e?.message ?? e), secrets)}`);
    process.exit(1);
  });
}

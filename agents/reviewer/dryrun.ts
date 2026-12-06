// `review --dry-run <contenthash>`: runs a review exactly like a paid job (fetch and verify, every check, the model
// review when ANTHROPIC_API_KEY is set) and prints the report. It pins nothing, attests nothing and takes no payment,
// so it needs no agent key, CDP keys or RPC. Used to try the verdict policy (ruling R22) on real mirrored releases
// before the copy bot's budget (REVIEW_BUDGET_USDC_PER_DAY) is turned on.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import type { Hex } from 'viem';
import type { Report } from './checks/report.ts';
import { defaultRun } from './checks/vulns.ts';
import { DEFAULT_GATEWAY, DEFAULT_MAX_BYTES, releaseCid } from './ipfs.ts';
import { type Checks, DEFAULT_JOB_TIMEOUT_MS, DEFAULT_SECRETS_TIMEOUT_MS, defaultChecks, reviewRelease } from './jobs.ts';
import { type ReviewModel, anthropicReviewer } from './model.ts';

type Env = Record<string, string | undefined>;
export type DryRunOverrides = { checks?: Checks; review?: ReviewModel; print?: (text: string) => void };

const USAGE = 'usage: review --dry-run <contenthash>';

function positiveInt(env: Env, k: string, fallback: number): number {
  const n = Number(env[k] ?? fallback);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${k} must be a positive integer`);
  return n;
}

/** Skips the model review when no API key is configured, and says so in the report. */
const skippedModel: ReviewModel = async () => ({ summary: 'Model review skipped (dry run without ANTHROPIC_API_KEY).', findings: [] });

/** Runs `review --dry-run <contenthash>` and prints the Markdown report; resolves with the report. */
export async function dryRunReview(argv: string[], env: Env, o: DryRunOverrides = {}): Promise<Report> {
  const [cmd, flag, contenthash, ...rest] = argv;
  if (cmd !== 'review' || flag !== '--dry-run' || rest.length) throw new Error(`${USAGE} (only --dry-run is supported from the command line)`);
  if (!contenthash || !/^0x[0-9a-fA-F]+$/.test(contenthash) || !releaseCid(contenthash as Hex)) throw new Error(`${USAGE}: the contenthash must be a raw ENSIP-7 IPFS contenthash of a dag-pb directory (0xe301…)`);
  const print = o.print ?? ((t: string) => console.log(t));
  const checks = o.checks ?? defaultChecks({ run: defaultRun, fetch }, { secretsTimeoutMs: positiveInt(env, 'REVIEW_SECRETS_TIMEOUT_MS', DEFAULT_SECRETS_TIMEOUT_MS) });
  const review = o.review ?? (env.ANTHROPIC_API_KEY ? anthropicReviewer(new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })) : skippedModel);
  const work = mkdtempSync(join(tmpdir(), 'review-dryrun-'));
  try {
    const { report } = await reviewRelease(
      { contenthash: contenthash.toLowerCase() as Hex },
      {
        ipfs: { gateway: env.IPFS_GATEWAY ?? DEFAULT_GATEWAY, maxBytes: positiveInt(env, 'MAX_RELEASE_BYTES', DEFAULT_MAX_BYTES) },
        checks,
        review,
        pin: async () => {
          throw new Error('a dry run never pins');
        },
        timeoutMs: positiveInt(env, 'REVIEW_JOB_TIMEOUT_MS', DEFAULT_JOB_TIMEOUT_MS),
      },
      { secrets: [env.ANTHROPIC_API_KEY ?? ''].filter(Boolean), work },
    );
    print(report.markdown);
    print(`\nverdict: ${report.verdict} (dry run: not pinned, not attested, nothing paid)`);
    return report;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

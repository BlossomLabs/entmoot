// Verified Ethereum reads: a viem transport backed by the Colibri light client.
//
// Every answer either comes back proven by Colibri or the request fails with UnverifiedError.
// There is no fallback RPC:
// - `proofStrategy: VerifiedOnly`. Colibri's default strategy silently falls back to an unverified RPC.
// - Methods Colibri cannot prove are refused before they are sent.
// - Block tags such as "latest" are pinned to a Colibri-verified block number. The public prover's
//   "latest" proofs lack the block context the client needs to check freshness, so they fail verification.
// - Reverts are verified results. Colibri reports them as EIP-1193 code 3 with the revert data, and they
//   are passed through so viem can run CCIP-Read on an OffchainLookup revert. The callback eth_call
//   comes back through this transport and is verified like any other call.
import Colibri, { MethodType, Strategy } from '@corpus-core/colibri-stateless';
import { BaseError, createPublicClient, custom, type Hex, type PublicClient, type Transport } from 'viem';
import { mainnet } from 'viem/chains';
import { bakedCheckpoint } from './checkpoint.ts';

export class UnverifiedError extends BaseError {
  override name = 'UnverifiedError';
  constructor(method: string, cause?: unknown) {
    super(`Colibri could not verify ${method}`, {
      cause: cause instanceof Error ? cause : undefined,
      details: cause instanceof Error ? cause.message : undefined,
    });
  }
}

/** Methods whose block tag is rewritten, with the index of the block parameter. */
const BLOCK_PARAM: Record<string, number> = { eth_call: 1, eth_getStorageAt: 2, eth_getBalance: 1 };
/** Tags that mean "the head"; `finalized`, `earliest` and explicit numbers are left alone. */
const HEAD_TAGS = new Set<unknown>([undefined, 'latest', 'pending', 'safe']);
/** One slot: a verified head is reused for this long. */
const HEAD_TTL_MS = 12_000;

function isRevert(e: unknown): boolean {
  const { code, data } = (e ?? {}) as { code?: unknown; data?: unknown };
  return code === 3 && typeof data === 'string' && data.startsWith('0x');
}

export function colibriTransport(opts: { checkpoint: Hex; prover?: string }): Transport {
  const client = new Colibri({
    chainId: mainnet.id,
    proofStrategy: Strategy.VerifiedOnly,
    trusted_checkpoint: opts.checkpoint,
    ...(opts.prover ? { prover: [opts.prover] } : {}),
  });

  const send = async (method: string, params: unknown[]): Promise<unknown> => {
    let support: MethodType;
    try {
      support = await client.getMethodSupport(method, params);
    } catch (e) {
      throw new UnverifiedError(method, e);
    }
    if (support !== MethodType.PROOFABLE && support !== MethodType.LOCAL) throw new UnverifiedError(method);
    try {
      return await client.request({ method, params });
    } catch (e) {
      if (isRevert(e)) throw e;
      throw new UnverifiedError(method, e);
    }
  };

  let head: { number: Promise<unknown>; at: number } | undefined;
  const verifiedHead = (): Promise<unknown> => {
    if (!head || Date.now() - head.at > HEAD_TTL_MS) {
      const number = send('eth_blockNumber', []);
      head = { number, at: Date.now() };
      // a failed lookup is not cached
      number.catch(() => {
        if (head?.number === number) head = undefined;
      });
    }
    return head.number;
  };

  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    const args = Array.isArray(params) ? [...params] : params === undefined ? [] : [params];
    const at = BLOCK_PARAM[method];
    if (at !== undefined && HEAD_TAGS.has(args[at])) args[at] = await verifiedHead();
    return send(method, args);
  };

  // No retries: a failed verification is an answer, not a transient error.
  return custom({ request }, { key: 'colibri', name: 'Colibri', retryCount: 0 });
}

let shared: PublicClient | undefined;

/** Mainnet client for verified reads, anchored at the checkpoint baked into this build. CCIP-Read is on (viem's default). */
export function l1Client(): PublicClient {
  shared ??= createPublicClient({
    chain: mainnet,
    transport: colibriTransport({ checkpoint: bakedCheckpoint().root }),
  }) as PublicClient;
  return shared;
}

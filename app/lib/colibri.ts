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
// - Saved light-client state is namespaced by the checkpoint (see colibri-state.ts). If the first verified
//   request fails, that namespace is cleared and the request retried once from the checkpoint alone.
import Colibri, { MethodType, Strategy } from '@corpus-core/colibri-stateless';
import { BaseError, createPublicClient, custom, type Hex, type PublicClient, type Transport } from 'viem';
import { mainnet } from 'viem/chains';
import { bakedCheckpoint, isCheckpointRoot } from './checkpoint.ts';
import { defaultStateStore, stateNamespace, type StateNamespace, type StateStore } from './colibri-state.ts';

export class UnverifiedError extends BaseError {
  override name = 'UnverifiedError';
  constructor(method: string, cause?: unknown) {
    super(`Colibri could not verify ${method}`, {
      cause: cause instanceof Error ? cause : undefined,
      details: cause instanceof Error ? cause.message : undefined,
    });
  }
}

/** Methods with a block parameter pinned to the verified head, with that parameter's index. */
const BLOCK_PARAM: Record<string, number> = {
  eth_call: 1,
  eth_getStorageAt: 2,
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getTransactionCount: 1,
  eth_getProof: 2,
  eth_getBlockByNumber: 0,
  eth_getBlockHeader: 0,
};
/** Methods taking a log filter whose fromBlock/toBlock are pinned. */
const FILTER_METHODS = new Set(['eth_getLogs', 'eth_newFilter']);
/** Tags pinned to the verified head (a missing block parameter means "latest"). */
const PINNED_TAGS = new Set<unknown>([undefined, 'latest', 'pending', 'safe']);
/** Head tags anywhere else, and `finalized` everywhere, are refused rather than sent unpinned. */
const HEAD_TAGS = new Set<unknown>(['latest', 'pending', 'safe', 'finalized']);
/** One slot: a verified head is reused for this long. */
const HEAD_TTL_MS = 12_000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isRevert(e: unknown): boolean {
  const { code, data } = (e ?? {}) as { code?: unknown; data?: unknown };
  return code === 3 && typeof data === 'string' && data.startsWith('0x');
}

// Colibri's storage is process-wide: remember whose namespace is registered.
let registered: StateNamespace | undefined;

export function colibriTransport(opts: { checkpoint: Hex; prover?: string; store?: StateStore }): Transport {
  // Without a trust anchor Colibri would pick its own (the prover operator's): refuse instead.
  if (!isCheckpointRoot(opts.checkpoint)) throw new Error('colibriTransport: checkpoint must be a 32-byte non-zero beacon block root');
  const client = new Colibri({
    chainId: mainnet.id,
    proofStrategy: Strategy.VerifiedOnly,
    trusted_checkpoint: opts.checkpoint,
    ...(opts.prover ? { prover: [opts.prover] } : {}),
  });

  const store = opts.store ?? defaultStateStore();
  let opened: Promise<StateNamespace> | undefined;
  const useState = async (): Promise<StateNamespace> => {
    opened ??= store.open(stateNamespace(opts.checkpoint));
    const state = await opened;
    if (registered !== state) {
      await Colibri.register_storage(state);
      registered = state;
    }
    return state;
  };

  // Until one verified answer has come back, a failure may be stale saved state: clear it and retry once.
  let initialised = false;
  let retried = false;
  const send = async (method: string, params: unknown[]): Promise<unknown> => {
    let state: StateNamespace;
    let support: MethodType;
    try {
      state = await useState();
      support = await client.getMethodSupport(method, params);
    } catch (e) {
      throw new UnverifiedError(method, e);
    }
    if (support !== MethodType.PROOFABLE && support !== MethodType.LOCAL) throw new UnverifiedError(method);
    try {
      const result = await client.request({ method, params });
      initialised = true;
      return result;
    } catch (e) {
      if (isRevert(e)) {
        initialised = true;
        throw e;
      }
      if (initialised || retried) throw new UnverifiedError(method, e);
      retried = true;
      try {
        await state.clear();
        await Colibri.reset_caches();
      } catch {
        throw new UnverifiedError(method, e);
      }
      return send(method, params);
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
    const filter = FILTER_METHODS.has(method) && isObject(args[0]) ? { ...args[0] } : undefined;
    const pinFilter = filter !== undefined && filter.blockHash === undefined;
    // A head tag that will not be pinned is refused before anything is sent.
    const unpinned = [
      ...args.filter((a, i) => !(i === at && PINNED_TAGS.has(a))),
      ...(filter ? [filter.fromBlock, filter.toBlock].filter((b) => !(pinFilter && PINNED_TAGS.has(b))) : []),
    ];
    if (unpinned.some((a) => HEAD_TAGS.has(a))) throw new UnverifiedError(method);

    if (at !== undefined && PINNED_TAGS.has(args[at])) args[at] = await verifiedHead();
    if (filter) {
      if (pinFilter) for (const key of ['fromBlock', 'toBlock']) if (PINNED_TAGS.has(filter[key])) filter[key] = await verifiedHead();
      args[0] = filter;
    }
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

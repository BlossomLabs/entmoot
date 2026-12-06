import { JsonRpcProvider } from 'ethers';

/** Safe to return to clients; the provider's original error may contain credentials. */
export class ProofStateUnavailableError extends Error {
  override name = 'ProofStateUnavailableError';
  constructor(cause: unknown) {
    super('RPC historical proof state is unavailable', { cause });
  }
}

function missingProofState(error: unknown): boolean {
  // ethers wraps JSON-RPC errors under `error`. Match only the upstream message,
  // never calldata or a URL embedded in ethers' formatted message.
  const rpc = (error as { error?: { code?: unknown; message?: unknown } })?.error;
  return rpc?.code === -32000 && typeof rpc.message === 'string'
    && /missing trie node|historical state .* (?:is )?not available/i.test(rpc.message);
}

/**
 * A load-balanced RPC may send historical proofs to a pruned replica. Retry that
 * specific failure three times, keeping the address, slots and block identical.
 * Proof verification still happens on Ethereum; no latest-state substitution.
 */
export class ProofRpcProvider extends JsonRpcProvider {
  override async send(method: string, params: Array<any> | Record<string, any>): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await super.send(method, params);
      } catch (error) {
        if (method !== 'eth_getProof' || !missingProofState(error)) throw error;
        if (attempt === 3) throw new ProofStateUnavailableError(error);
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
  }
}

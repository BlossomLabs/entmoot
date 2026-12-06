// Builds the stock Unruggable rollup for one of our chains, with the same parameters as the ownerless
// verifier deployed from contracts/script/chains.json (OP: empty gameTypes = the respected game type, or
// one that was respected when the game was created, per OPFaultGameFinder; min age = verifier's).
import { BoLDRollup, CHAINS, OPFaultRollup, type Chain, type Rollup } from '@unruggable/gateways';
import { ProofRpcProvider } from './provider.ts';
import chains from '../contracts/script/chains.json' with { type: 'json' };

export type L2Entry = {
  name: string;
  gatewayEnv: string;
  chainId: number;
  kind: string;
  rollupAddress: string;
  minAge: number;
  window: number;
  enabled: boolean;
};
type L1 = 'mainnet' | 'sepolia';

/** Gateway route name -> L1 and the env vars holding its RPC URLs (both must serve eth_getProof). */
export const TARGETS: Record<string, { l1: L1; l1Chain: Chain; l1Env: string; l2Env: string }> = {
  arb: { l1: 'mainnet', l1Chain: CHAINS.MAINNET, l1Env: 'RPC_URL_MAINNET', l2Env: 'RPC_URL_ARB' },
  'arb-sepolia': { l1: 'sepolia', l1Chain: CHAINS.SEPOLIA, l1Env: 'RPC_URL_SEPOLIA', l2Env: 'RPC_URL_ARB_SEPOLIA' },
  op: { l1: 'mainnet', l1Chain: CHAINS.MAINNET, l1Env: 'RPC_URL_MAINNET', l2Env: 'RPC_URL_OP' },
  'op-sepolia': { l1: 'sepolia', l1Chain: CHAINS.SEPOLIA, l1Env: 'RPC_URL_SEPOLIA', l2Env: 'RPC_URL_OP_SEPOLIA' },
};

export function entryFor(name: string): L2Entry | undefined {
  const t = TARGETS[name];
  if (!t) return undefined;
  return (chains as Record<L1, { l2: L2Entry[] }>)[t.l1].l2.find((x) => x.name === name);
}

export type Env = (key: string) => string | undefined;

/** Rollup for `name`, or throws if unknown, misconfigured, or out of sync with chains.json. */
export async function buildRollup(name: string, env: Env): Promise<{ rollup: Rollup; entry: L2Entry; destroy: () => void }> {
  const target = TARGETS[name];
  const entry = entryFor(name);
  if (!target || !entry) throw new Error(`unknown chain ${name}`);
  const need = (k: string) => {
    const v = env(k);
    if (!v) throw new Error(`env ${k} is unset`);
    return v;
  };
  const l2Chain = BigInt(entry.chainId);
  const provider1 = new ProofRpcProvider(need(target.l1Env), Number(target.l1Chain), { staticNetwork: true });
  const provider2 = new ProofRpcProvider(need(target.l2Env), Number(l2Chain), { staticNetwork: true });
  const providers = { provider1, provider2 };
  const destroy = () => {
    provider1.destroy();
    provider2.destroy();
  };

  let rollup: Rollup;
  if (entry.kind === 'op-fault') {
    const config = target.l1 === 'mainnet' ? OPFaultRollup.mainnetConfig : OPFaultRollup.sepoliaConfig;
    if (config.chain2 !== l2Chain) throw new Error('OP config chain mismatch');
    const r = new OPFaultRollup(providers, config, entry.minAge); // minAgeSec, matches the verifier
    r.gameTypes = []; // matches allowedGameTypes = []
    r.allowedProposers = []; // matches allowedProposers = []
    const asr = await r.AnchorStateRegistry.getAddress();
    if (asr.toLowerCase() !== entry.rollupAddress.toLowerCase()) {
      throw new Error(`gateway ASR ${asr} != chains.json ${entry.rollupAddress}`);
    }
    rollup = r;
  } else if (entry.kind === 'arb-bold') {
    const config = target.l1 === 'mainnet' ? BoLDRollup.arb1MainnetConfig : BoLDRollup.arb1SepoliaConfig;
    if (config.chain2 !== l2Chain) throw new Error('Arbitrum config chain mismatch');
    const r = new BoLDRollup(providers, config, entry.minAge); // minAgeBlocks, matches the verifier
    const addr = await r.Rollup.getAddress();
    if (addr.toLowerCase() !== entry.rollupAddress.toLowerCase()) {
      throw new Error(`gateway Rollup ${addr} != chains.json ${entry.rollupAddress}`);
    }
    rollup = r;
  } else {
    destroy();
    throw new Error(`unsupported kind ${entry.kind}`);
  }
  return { rollup, entry, destroy };
}

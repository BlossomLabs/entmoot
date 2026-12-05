// Runs the stock Unruggable gateway for one of our four rollups, with the same parameters as the
// ownerless verifiers deployed from contracts/script/chains.json. Equivalent to unruggable-gateways'
// `bun run serve <chain> <port>` (OP: no --gameTypes, i.e. empty = the respected game type, or a game type
// that was respected when the game was created, per OPFaultGameFinder; min age = verifier's).
//
//   bun gateway/serve.ts <op|arb|op-sepolia|arb-sepolia> [port]
//
// Env: RPC_URL_<L1> and RPC_URL_<L2> (e.g. RPC_URL_SEPOLIA, RPC_URL_OP_SEPOLIA); both must serve eth_getProof.
//      PORT (default 8000), SIGNING_KEY is unused (raw protocol, no signatures).
import { readFileSync } from 'node:fs';
import { JsonRpcProvider } from 'ethers';
import { serve } from '@namestone/ezccip/serve';
import {
  BoLDRollup,
  CHAINS,
  Gateway,
  OPFaultRollup,
  type Chain,
  type Rollup,
} from '@unruggable/gateways';

type L2Entry = { name: string; chainId: number; kind: string; minAge: number; rollupAddress: string };
const chains: Record<string, { l2: L2Entry[] }> = JSON.parse(
  readFileSync(new URL('../contracts/script/chains.json', import.meta.url), 'utf8')
);

const TARGETS: Record<string, { l1: 'mainnet' | 'sepolia'; l1Chain: Chain; l1Env: string; l2Env: string }> = {
  op: { l1: 'mainnet', l1Chain: CHAINS.MAINNET, l1Env: 'RPC_URL_MAINNET', l2Env: 'RPC_URL_OP' },
  arb: { l1: 'mainnet', l1Chain: CHAINS.MAINNET, l1Env: 'RPC_URL_MAINNET', l2Env: 'RPC_URL_ARB' },
  'op-sepolia': { l1: 'sepolia', l1Chain: CHAINS.SEPOLIA, l1Env: 'RPC_URL_SEPOLIA', l2Env: 'RPC_URL_OP_SEPOLIA' },
  'arb-sepolia': { l1: 'sepolia', l1Chain: CHAINS.SEPOLIA, l1Env: 'RPC_URL_SEPOLIA', l2Env: 'RPC_URL_ARB_SEPOLIA' },
};

function need(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`env ${key} is unset`);
  return v;
}

const name = process.argv[2];
const target = TARGETS[name];
if (!target) {
  throw new Error(`usage: bun gateway/serve.ts <${Object.keys(TARGETS).join('|')}> [port]`);
}
const port = parseInt(process.argv[3] || process.env.PORT || '') || 8000;
const entry = chains[target.l1].l2.find((x) => x.name === name);
if (!entry) throw new Error(`${name} missing from contracts/script/chains.json`);
if (!(entry as L2Entry & { enabled?: boolean }).enabled) {
  console.warn(`warning: ${name} is not enabled in chains.json; no deployed verifier will accept its proofs`);
}

const l2Chain = BigInt(entry.chainId);
const provider1 = new JsonRpcProvider(need(target.l1Env), Number(target.l1Chain), { staticNetwork: true });
const provider2 = new JsonRpcProvider(need(target.l2Env), Number(l2Chain), { staticNetwork: true });
const providers = { provider1, provider2 };

let rollup: Rollup;
if (entry.kind === 'op-fault') {
  const config = (target.l1 === 'mainnet' ? OPFaultRollup.mainnetConfig : OPFaultRollup.sepoliaConfig);
  if (config.chain2 !== l2Chain) throw new Error('OP config chain mismatch');
  const r = new OPFaultRollup(providers, config, entry.minAge); // minAgeSec, matches the verifier
  r.gameTypes = []; // empty = respected (or respected-when-created) game type; matches allowedGameTypes = []
  r.allowedProposers = []; // matches allowedProposers = []
  rollup = r;
} else if (entry.kind === 'arb-bold') {
  const config = (target.l1 === 'mainnet' ? BoLDRollup.arb1MainnetConfig : BoLDRollup.arb1SepoliaConfig);
  if (config.chain2 !== l2Chain) throw new Error('Arbitrum config chain mismatch');
  rollup = new BoLDRollup(providers, config, entry.minAge); // minAgeBlocks, matches the verifier
} else {
  throw new Error(`unsupported kind ${entry.kind}`);
}
if (entry.kind === 'op-fault' && (rollup as OPFaultRollup).AnchorStateRegistry) {
  const asr = await (rollup as OPFaultRollup).AnchorStateRegistry.getAddress();
  if (asr.toLowerCase() !== entry.rollupAddress.toLowerCase()) {
    throw new Error(`gateway ASR ${asr} != chains.json ${entry.rollupAddress}`);
  }
} else if (entry.kind === 'arb-bold') {
  const addr = await (rollup as BoLDRollup).Rollup.getAddress();
  if (addr.toLowerCase() !== entry.rollupAddress.toLowerCase()) {
    throw new Error(`gateway Rollup ${addr} != chains.json ${entry.rollupAddress}`);
  }
}

const gateway = new Gateway(rollup);
if (rollup.unfinalized) gateway.commitDepth = 10; // same as unruggable's serve.ts

const ccip = await serve(gateway, { protocol: 'raw', port });
console.log(`gateway ${name} (L1 ${target.l1}, minAge ${entry.minAge}) listening on ${ccip.endpoint}`);

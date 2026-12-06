// Contract addresses for the app, read at build time from contracts/deployments/*.json.
//
// Profiles (VITE_DEPLOYMENT):
// - local:   contracts/deployments/local.json holds every field (a fork).
// - mainnet: contracts/deployments/mainnet.app.json holds the L1 fields, contracts/deployments/arbitrum.json the L2
//   fields. mainnet.app.json is the app's tracked subset of the Ethereum deploy record (mainnet.json, written by the
//   deploy script and kept by the operator): chainId, name, ensResolver, universalResolver, gatewayUrl.
// Each file is a flat JSON object; an optional chainId must match the profile's chain. A file that does not exist yet (no live deployment) does not break the
// build; asking for its profile throws an error that names the profile and the file.
import { getAddress, isAddress, type Address } from 'viem';

export type Profile = 'local' | 'mainnet';

export type Deployment = {
  l1: { universalResolver: Address; ensResolver: Address };
  l2: {
    dnpController: Address;
    publicController: Address;
    reviewRegistry: Address;
    bountyPool: Address;
    reputation: Address;
    identity: Address;
    usdc: Address;
    fromBlock: bigint;
  };
  names: { dnp: 'dnp.dappnode.blossomlabs.eth'; public: 'public.dappnode.blossomlabs.eth' };
};

/** Parsed deployment files keyed by base name (`local`, `mainnet.app`, `arbitrum`). */
export type DeploymentFiles = Partial<Record<string, unknown>>;

const PROFILES: Record<Profile, { l1: string; l2: string; l1ChainId?: number }> = {
  local: { l1: 'local', l2: 'local' },
  mainnet: { l1: 'mainnet.app', l2: 'arbitrum', l1ChainId: 1 },
};

const L2_ADDRESSES = [
  'dnpController',
  'publicController',
  'reviewRegistry',
  'bountyPool',
  'reputation',
  'identity',
  'usdc',
] as const;

const NAMES: Deployment['names'] = { dnp: 'dnp.dappnode.blossomlabs.eth', public: 'public.dappnode.blossomlabs.eth' };

export function loadDeployment(profile: Profile, files: DeploymentFiles): Deployment {
  const sources = PROFILES[profile];
  if (!sources) throw new Error(`Unknown deployment profile "${profile}" (expected one of: ${Object.keys(PROFILES).join(', ')})`);

  const file = (name: string): Record<string, unknown> => {
    const f = files[name];
    if (f === undefined)
      throw new Error(`Deployment profile "${profile}" needs contracts/deployments/${name}.json, which does not exist yet`);
    if (typeof f !== 'object' || f === null) throw new Error(`contracts/deployments/${name}.json is not a JSON object`);
    return f as Record<string, unknown>;
  };
  const address = (name: string, key: string): Address => {
    const v = file(name)[key];
    if (typeof v !== 'string' || !isAddress(v, { strict: false }))
      throw new Error(`contracts/deployments/${name}.json: "${key}" is missing or not an address (profile "${profile}")`);
    return getAddress(v);
  };

  const l1f = sources.l1;
  const l2f = sources.l2;
  const chainId = file(l1f).chainId;
  if (sources.l1ChainId !== undefined && chainId !== undefined && chainId !== sources.l1ChainId)
    throw new Error(`contracts/deployments/${l1f}.json: recorded for chainId ${String(chainId)}, expected ${sources.l1ChainId} (profile "${profile}")`);
  const fromBlock = file(l2f).fromBlock;
  if (!(typeof fromBlock === 'number' && Number.isSafeInteger(fromBlock) && fromBlock >= 0) && !(typeof fromBlock === 'string' && /^\d+$/.test(fromBlock)))
    throw new Error(`contracts/deployments/${l2f}.json: "fromBlock" is missing or not a block number (profile "${profile}")`);

  return {
    l1: {
      universalResolver: address(l1f, 'universalResolver'),
      ensResolver: address(l1f, 'ensResolver'),
    },
    l2: {
      ...(Object.fromEntries(L2_ADDRESSES.map((k) => [k, address(l2f, k)])) as Record<(typeof L2_ADDRESSES)[number], Address>),
      fromBlock: BigInt(fromBlock),
    },
    names: NAMES,
  };
}

/** The deployment selected by `VITE_DEPLOYMENT` (default `mainnet`). */
export function deployment(): Deployment {
  // Globbed so files that do not exist yet do not break the build. Only these files: the folder also
  // holds dry runs and per-script outputs that do not belong in the bundle. Inside the function so this
  // module still loads outside Vite (callers there use loadDeployment).
  const globbed = import.meta.glob<unknown>(
    ['../../contracts/deployments/local.json', '../../contracts/deployments/mainnet.app.json', '../../contracts/deployments/arbitrum.json'],
    { eager: true, import: 'default' },
  );
  const files: DeploymentFiles = Object.fromEntries(
    Object.entries(globbed).map(([path, json]) => [path.slice(path.lastIndexOf('/') + 1, -'.json'.length), json]),
  );
  return loadDeployment((import.meta.env.VITE_DEPLOYMENT ?? 'mainnet') as Profile, files);
}

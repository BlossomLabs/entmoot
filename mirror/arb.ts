import { type Address, type Client, type Hex, keccak256, parseAbi, stringToBytes } from 'viem';
import { getBlockNumber, getCode, multicall, readContract } from 'viem/actions';
import type { ArbState, Namespace } from './types.ts';

export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

export const REGISTRY_ABI = parseAbi([
  'function getPackageCount() view returns (uint256)',
  'function packages(uint256 idx) view returns (uint64 flags, address repo, string name)',
  'function repoByLabel(bytes32 label) view returns (address)',
  'function newPackageWithVersions(string name, address admin, address publisher, uint64 flags, (string version, bytes contenthash)[] versions, string latest) returns (address)',
]);
export const REPO_ABI = parseAbi([
  'function getVersionsCount() view returns (uint256)',
  'function getVersion(uint256 index) view returns (string version, bytes contenthash)',
  'function getTag(string tag) view returns (string version, bytes contenthash)',
  'function newVersions((string version, bytes contenthash)[] versions)',
  'function setTag(string tag, string version)',
]);

export type Registries = Record<Namespace, Address>;
export type RepoState = { name: string; repo: Address; versions: Map<string, Hex>; latest: string };

const hasMulticall = new WeakMap<Client, Promise<boolean>>();
const probe = (client: Client) => {
  if (!hasMulticall.has(client)) hasMulticall.set(client, getCode(client, { address: MULTICALL3 }).then((c) => !!c && c !== '0x'));
  return hasMulticall.get(client)!;
};

/** Multicall3 when deployed (Arbitrum), plain parallel eth_calls otherwise (bare anvil). */
async function multicall_(client: Client, contracts: readonly any[]): Promise<any[]> {
  if (await probe(client)) {
    return multicall(client, { multicallAddress: MULTICALL3, allowFailure: false, batchSize: 16_384, contracts } as any) as Promise<any[]>;
  }
  const out: any[] = [];
  for (let i = 0; i < contracts.length; i += 50) {
    out.push(...(await Promise.all(contracts.slice(i, i + 50).map((c) => readContract(client, c as any)))));
  }
  return out;
}

/** Every package of one registry with its full version -> contenthash map and `latest` tag. */
export async function readRegistry(client: Client, registry: Address): Promise<RepoState[]> {
  const count = Number(await readContract(client, { address: registry, abi: REGISTRY_ABI, functionName: 'getPackageCount' }));
  if (count === 0) return [];
  const idxs = Array.from({ length: count }, (_, i) => BigInt(i + 1));
  const pkgs = await multicall_(client, idxs.map((i) => ({ address: registry, abi: REGISTRY_ABI, functionName: 'packages', args: [i] }) as const));
  const out: RepoState[] = [];
  // bounded number of packages per multicall batch keeps request sizes sane
  for (let s = 0; s < pkgs.length; s += 25) {
    const slice = pkgs.slice(s, s + 25);
    const counts = await multicall_(client, slice.map(([, repo]) => ({ address: repo, abi: REPO_ABI, functionName: 'getVersionsCount' }) as const));
    const tags = await multicall_(client, slice.map(([, repo]) => ({ address: repo, abi: REPO_ABI, functionName: 'getTag', args: ['latest'] }) as const));
    for (let k = 0; k < slice.length; k++) {
      const [, repo, name] = slice[k];
      const n = Number(counts[k]);
      const vs = n
        ? await multicall_(client, Array.from({ length: n }, (_, i) => ({ address: repo, abi: REPO_ABI, functionName: 'getVersion', args: [BigInt(i)] }) as const))
        : [];
      out.push({ name, repo, versions: new Map(vs.map(([v, h]) => [v, h as Hex])), latest: tags[k][0] });
    }
  }
  return out;
}

export async function readArbState(client: Client, registries: Registries): Promise<ArbState> {
  await getBlockNumber(client); // fail fast on a dead transport
  const state: ArbState = new Map();
  for (const ns of ['dnp', 'public'] as const) {
    for (const p of await readRegistry(client, registries[ns])) {
      state.set(`${ns}/${p.name}`, { versions: new Set(p.versions.keys()), latest: p.latest });
    }
  }
  return state;
}

export const labelOf = (name: string): Hex => keccak256(stringToBytes(name));

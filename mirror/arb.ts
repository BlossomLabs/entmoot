import { type Address, type Client, type Hex, concat, keccak256, parseAbi, stringToBytes } from 'viem';
import { getBlockNumber, getCode, multicall, readContract } from 'viem/actions';
import type { ArbState, Controllers, Namespace } from './types.ts';

export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

/** contracts/src/l2/PackageController.sol (one per namespace: `dnp`, `public`). */
export const CONTROLLER_ABI = parseAbi([
  'function baseNode() view returns (bytes32)',
  'function registry() view returns (address)',
  'function openAdding() view returns (bool)',
  'function isNamespaceAdmin(address account) view returns (bool)',
  'function namespaceAdminCount() view returns (uint256)',
  'function packageOf(string pkg) view returns (address versions, address resolver, address admin, bool recoverable)',
  'function isPublisher(string pkg, address account) view returns (bool)',
  'function versionCount(string pkg) view returns (uint256)',
  'function versionAt(string pkg, uint256 index) view returns (string version, bytes contenthash)',
  'function createPackage(string name, address admin, address[] publishers)',
  'function publish(string pkg, string version, bytes contenthash)',
  'function publishBatch(string pkg, (string version, bytes contenthash)[] versions)',
  'function setTag(string pkg, string tag, string version)',
  'function addPublisher(string pkg, address publisher)',
  'function removePublisher(string pkg, address publisher)',
  'function setNamespaceAdmin(address account, bool enabled)',
  'event PackageCreated(string name, address admin, address versions, address resolver)',
  'event PublisherSet(string pkg, address publisher, bool enabled)',
  'event NamespaceAdminSet(address account, bool enabled)',
]);
/** The package resolver (`Pres`, a FixedPermissionedResolver clone): records keyed by namehash. */
export const RESOLVER_ABI = parseAbi([
  'function contenthash(bytes32 node) view returns (bytes)',
  'function text(bytes32 node, string key) view returns (string)',
]);

/** Package name, version and tag records live at namehash(label(s) . namespace base name). */
export const childNode = (parent: Hex, label: string): Hex => keccak256(concat([parent, keccak256(stringToBytes(label))]));
/** PackageLabels.versionLabel: "v" + version with '.' -> '-' (validity is checked on-chain). */
export const versionLabel = (version: string) => `v${version.replaceAll('.', '-')}`;

export type PackageState = { name: string; resolver: Address; admin: Address; versions: Map<string, Hex>; latest: string };

const hasMulticall = new WeakMap<Client, Promise<boolean>>();
const probe = (client: Client) => {
  if (!hasMulticall.has(client)) hasMulticall.set(client, getCode(client, { address: MULTICALL3 }).then((c) => !!c && c !== '0x'));
  return hasMulticall.get(client)!;
};

/** Multicall3 when deployed (Arbitrum), plain parallel eth_calls otherwise (bare anvil). */
export async function multicall_(client: Client, contracts: readonly any[]): Promise<any[]> {
  if (contracts.length === 0) return [];
  if (await probe(client)) {
    return multicall(client, { multicallAddress: MULTICALL3, allowFailure: false, batchSize: 16_384, contracts } as any) as Promise<any[]>;
  }
  const out: any[] = [];
  for (let i = 0; i < contracts.length; i += 50) {
    out.push(...(await Promise.all(contracts.slice(i, i + 50).map((c) => readContract(client, c as any)))));
  }
  return out;
}

const ZERO = /^0x0{40}$/i;

export const baseNodeOf = (client: Client, controller: Address): Promise<Hex> =>
  readContract(client, { address: controller, abi: CONTROLLER_ABI, functionName: 'baseNode' });

/**
 * `names` of one PackageController with their full version -> contenthash lists (`versionAt`, in publish
 * order) and `latest` (the `version` text of the `latest` tag). Unknown names are absent from the result.
 */
export async function readPackages(client: Client, controller: Address, names: string[]): Promise<Map<string, PackageState>> {
  const out = new Map<string, PackageState>();
  if (names.length === 0) return out;
  const base = await baseNodeOf(client, controller);
  // bounded number of packages per multicall batch keeps request sizes sane
  for (let s = 0; s < names.length; s += 25) {
    const slice = names.slice(s, s + 25);
    const pkgs = await multicall_(client, slice.map((n) => ({ address: controller, abi: CONTROLLER_ABI, functionName: 'packageOf', args: [n] }) as const));
    const known = slice.map((name, k) => ({ name, resolver: pkgs[k][1] as Address, admin: pkgs[k][2] as Address })).filter((p) => !ZERO.test(p.resolver));
    const counts = await multicall_(client, known.map((p) => ({ address: controller, abi: CONTROLLER_ABI, functionName: 'versionCount', args: [p.name] }) as const));
    const latest = await multicall_(
      client,
      known.map((p) => ({ address: p.resolver, abi: RESOLVER_ABI, functionName: 'text', args: [childNode(childNode(base, p.name), 'latest'), 'version'] }) as const),
    );
    for (let k = 0; k < known.length; k++) {
      const p = known[k];
      const n = Number(counts[k]);
      const vs = await multicall_(
        client,
        Array.from({ length: n }, (_, i) => ({ address: controller, abi: CONTROLLER_ABI, functionName: 'versionAt', args: [p.name, BigInt(i)] }) as const),
      );
      out.set(p.name, { ...p, versions: new Map(vs.map(([v, h]) => [v, h as Hex])), latest: latest[k] });
    }
  }
  return out;
}

/** Arbitrum state of the given APM packages (packages the controllers don't know are absent). */
export async function readArbState(client: Client, controllers: Controllers, packages: { namespace: Namespace; name: string }[]): Promise<ArbState> {
  await getBlockNumber(client); // fail fast on a dead transport
  const state: ArbState = new Map();
  for (const ns of ['dnp', 'public'] as const) {
    const names = [...new Set(packages.filter((p) => p.namespace === ns).map((p) => p.name))];
    for (const p of (await readPackages(client, controllers[ns], names)).values()) {
      state.set(`${ns}/${p.name}`, { versions: new Set(p.versions.keys()), latest: p.latest });
    }
  }
  return state;
}

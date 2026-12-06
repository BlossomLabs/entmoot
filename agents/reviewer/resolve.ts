// Resolves a DAppNode version name to its contenthash by reading the package contracts on Arbitrum One.
// v1 reads Arbitrum directly (the spec's Colibri path arrives with the CLI in the web app plan).
import { type Address, BaseError, type Client, ContractFunctionRevertedError, type Hex, keccak256, parseAbi, toBytes } from 'viem';
import { readContract } from 'viem/actions';

export const NAME_SUFFIX = '.dappnode.blossomlabs.eth';
export const NAMESPACES = ['dnp', 'public'] as const;
export type Namespace = (typeof NAMESPACES)[number];
export type PackageRegistries = Partial<Record<Namespace, Address>>;

/**
 * What a review is about. Request time resolves only the contenthash (a few reads, unpaid); the version string and
 * the previous version are looked up in the job, after payment, with `releaseHistory(repo)`.
 */
export type Subject = {
  contenthash: Hex;
  name?: string;
  /** PackageRepo the name resolved through. */
  repo?: Address;
  version?: string;
  previous?: { version: string; contenthash: Hex };
};

export class NotFound extends Error {}

const REGISTRY_ABI = parseAbi(['function repoByLabel(bytes32 label) view returns (address)']);
const REPO_ABI = parseAbi([
  'function getByVersion(string version) view returns (bytes)',
  'function getTag(string tag) view returns (string version, bytes contenthash)',
  'function getVersionsCount() view returns (uint256)',
  'function getVersion(uint256 index) view returns (string version, bytes contenthash)',
]);

const SLUG = /^[a-z0-9-]{1,63}$/;
const ZERO = /^0x0{40}$/i;
/** How far back from the newest version the previous version is looked for. */
const MAX_HISTORY = 256;

/** `<version label | tag>.<package>.<dnp|public>.dappnode.blossomlabs.eth` (case-insensitive). */
export function parseName(name: string): { label: string; pkg: string; namespace: Namespace } | undefined {
  const n = name.trim().toLowerCase();
  if (!n.endsWith(NAME_SUFFIX)) return undefined;
  const parts = n.slice(0, -NAME_SUFFIX.length).split('.');
  if (parts.length !== 3) return undefined;
  const [label, pkg, namespace] = parts;
  if (!SLUG.test(label) || !SLUG.test(pkg) || !(NAMESPACES as readonly string[]).includes(namespace)) return undefined;
  return { label, pkg, namespace: namespace as Namespace };
}

/** Raw ENSIP-7 IPFS contenthash (`0xe301…`), lower-cased; undefined for anything else (Swarm included). */
export function parseContenthash(v: unknown): Hex | undefined {
  if (typeof v !== 'string' || !/^0xe301[0-9a-fA-F]{8,252}$/.test(v) || v.length % 2) return undefined;
  return v.toLowerCase() as Hex;
}

const isVersionLabel = (label: string) => /^v[0-9]/.test(label);
/** A revert means "no such version"; anything else (RPC down) must not read as a 404. */
const revertAs =
  <T>(v: T) =>
  (e: unknown): T => {
    if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return v;
    throw e;
  };

/**
 * Resolves a version name (or a tag such as `latest.`) through PackageRegistry.repoByLabel and
 * PackageRepo.getByVersion / getTag. Throws NotFound for an unknown namespace, package, version or tag.
 */
export async function resolveName(c: Client, registries: PackageRegistries, name: string): Promise<Subject> {
  const parsed = parseName(name);
  if (!parsed) throw new NotFound('not a version name under dnp|public.dappnode.blossomlabs.eth');
  const registry = registries[parsed.namespace];
  if (!registry) throw new NotFound(`namespace ${parsed.namespace} is not served`);
  const repo = await readContract(c, { address: registry, abi: REGISTRY_ABI, functionName: 'repoByLabel', args: [keccak256(toBytes(parsed.pkg))] });
  if (ZERO.test(repo)) throw new NotFound(`unknown package ${parsed.pkg}`);

  let version: string;
  let contenthash: Hex;
  if (isVersionLabel(parsed.label)) {
    // getByVersion hashes versionLabel(version) = "v" + version with '.' -> '-', so the label minus its "v" resolves it.
    version = parsed.label.slice(1);
    contenthash = await readContract(c, { address: repo, abi: REPO_ABI, functionName: 'getByVersion', args: [version] }).catch(revertAs<Hex>('0x'));
  } else {
    [version, contenthash] = await readContract(c, { address: repo, abi: REPO_ABI, functionName: 'getTag', args: [parsed.label] }).catch(revertAs<readonly [string, Hex]>(['', '0x']));
  }
  if (!contenthash || contenthash === '0x') throw new NotFound(`unknown version ${parsed.label} of ${parsed.pkg}`);
  return {
    contenthash: contenthash.toLowerCase() as Hex,
    name: `${parsed.label}.${parsed.pkg}.${parsed.namespace}${NAME_SUFFIX}`,
    repo,
    version: version || undefined,
  };
}

/** Up to 258 reads, so only called from a paid job. The published version string of `contenthash` and the version right before it, scanning back from the newest. */
export async function releaseHistory(c: Client, repo: Address, contenthash: Hex): Promise<{ version?: string; previous?: Subject['previous'] }> {
  const count = await readContract(c, { address: repo, abi: REPO_ABI, functionName: 'getVersionsCount' });
  const stop = count > BigInt(MAX_HISTORY) ? count - BigInt(MAX_HISTORY) : 0n;
  for (let i = count - 1n; i >= stop && i >= 0n; i--) {
    const [version, ch] = await readContract(c, { address: repo, abi: REPO_ABI, functionName: 'getVersion', args: [i] });
    if (ch.toLowerCase() !== contenthash.toLowerCase()) continue;
    if (i === 0n) return { version };
    const [pv, prev] = await readContract(c, { address: repo, abi: REPO_ABI, functionName: 'getVersion', args: [i - 1n] });
    return { version, previous: { version: pv, contenthash: prev.toLowerCase() as Hex } };
  }
  return {};
}

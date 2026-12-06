// Resolves a DAppNode version name to its contenthash by reading the package tree on Arbitrum One:
// PackageController.packageOf (namespace registry -> the package's resolver) and the resolver's contenthash.
// v1 reads Arbitrum directly (the spec's Colibri path arrives with the CLI in the web app plan).
import { type Address, BaseError, type Client, ContractFunctionRevertedError, type Hex, parseAbi } from 'viem';
import { readContract } from 'viem/actions';
import { namehash } from 'viem/ens';

export const NAME_SUFFIX = '.dappnode.blossomlabs.eth';
export const NAMESPACES = ['dnp', 'public'] as const;
export type Namespace = (typeof NAMESPACES)[number];
/** PackageController per namespace (base name `<namespace>.dappnode.blossomlabs.eth`). */
export type PackageControllers = Partial<Record<Namespace, Address>>;

/**
 * What a review is about. Request time resolves only the contenthash (two reads, unpaid); the version string and
 * the previous version are looked up in the job, after payment, with `releaseHistory(pkg)`.
 */
export type Subject = {
  contenthash: Hex;
  name?: string;
  /** The package the name resolved through. */
  pkg?: { controller: Address; name: string };
  version?: string;
  previous?: { version: string; contenthash: Hex };
};

export class NotFound extends Error {}

const CONTROLLER_ABI = parseAbi([
  'function baseNode() view returns (bytes32)',
  'function packageOf(string pkg) view returns (address versions, address resolver, address admin, bool recoverable)',
  'function versionCount(string pkg) view returns (uint256)',
  'function versionAt(string pkg, uint256 index) view returns (string version, bytes contenthash)',
]);
const RESOLVER_ABI = parseAbi(['function contenthash(bytes32 node) view returns (bytes)']);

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

/** A revert means "nothing there"; anything else (RPC down) must not read as a 404. */
const revertAs =
  <T>(v: T) =>
  (e: unknown): T => {
    if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return v;
    throw e;
  };

/**
 * Startup check (once, never on the request path): every configured controller's `baseNode()` is
 * namehash(`<ns>.dappnode.blossomlabs.eth`), the suffix resolveName computes nodes from. Throws naming the
 * mismatching env variable.
 */
export async function checkBaseNodes(c: Client, controllers: PackageControllers): Promise<void> {
  for (const ns of NAMESPACES) {
    const controller = controllers[ns];
    if (!controller) continue;
    const expected = `${ns}${NAME_SUFFIX}`;
    const got = await readContract(c, { address: controller, abi: CONTROLLER_ABI, functionName: 'baseNode' });
    if (got.toLowerCase() !== namehash(expected)) {
      throw new Error(`PACKAGE_CONTROLLER_${ns.toUpperCase()} ${controller} is not ${expected} (baseNode ${got})`);
    }
  }
}

/**
 * Resolves a version name (`v3-0-29.`) or a tag (`latest.`) in two reads: the namespace's PackageController
 * `packageOf` (the package's resolver, zero for an unknown package), then that resolver's contenthash at
 * the name's node (set only by the controller: at publish for versions, by setTag for tags). Throws
 * NotFound for an unknown namespace, package, version or tag.
 */
export async function resolveName(c: Client, controllers: PackageControllers, name: string): Promise<Subject> {
  const parsed = parseName(name);
  if (!parsed) throw new NotFound('not a version name under dnp|public.dappnode.blossomlabs.eth');
  const controller = controllers[parsed.namespace];
  if (!controller) throw new NotFound(`namespace ${parsed.namespace} is not served`);
  const [, resolver] = await readContract(c, { address: controller, abi: CONTROLLER_ABI, functionName: 'packageOf', args: [parsed.pkg] });
  if (ZERO.test(resolver)) throw new NotFound(`unknown package ${parsed.pkg}`);
  const full = `${parsed.label}.${parsed.pkg}.${parsed.namespace}${NAME_SUFFIX}`;
  const contenthash = await readContract(c, { address: resolver, abi: RESOLVER_ABI, functionName: 'contenthash', args: [namehash(full)] }).catch(revertAs<Hex>('0x'));
  if (!contenthash || contenthash === '0x') throw new NotFound(`unknown version ${parsed.label} of ${parsed.pkg}`);
  return { contenthash: contenthash.toLowerCase() as Hex, name: full, pkg: { controller, name: parsed.pkg } };
}

/** Up to 258 reads, so only called from a paid job. The published version string of `contenthash` and the version right before it, scanning back from the newest. */
export async function releaseHistory(c: Client, pkg: { controller: Address; name: string }, contenthash: Hex, signal?: AbortSignal): Promise<{ version?: string; previous?: Subject['previous'] }> {
  const at = (i: bigint) => (signal?.throwIfAborted(), readContract(c, { address: pkg.controller, abi: CONTROLLER_ABI, functionName: 'versionAt', args: [pkg.name, i] }));
  const count = await readContract(c, { address: pkg.controller, abi: CONTROLLER_ABI, functionName: 'versionCount', args: [pkg.name] });
  const stop = count > BigInt(MAX_HISTORY) ? count - BigInt(MAX_HISTORY) : 0n;
  for (let i = count - 1n; i >= stop && i >= 0n; i--) {
    const [version, ch] = await at(i);
    if (ch.toLowerCase() !== contenthash.toLowerCase()) continue;
    if (i === 0n) return { version };
    const [pv, prev] = await at(i - 1n);
    return { version, previous: { version: pv, contenthash: prev.toLowerCase() as Hex } };
  }
  return {};
}

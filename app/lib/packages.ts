// Verified release lookups: a package version's (or tag's) contenthash and text records, read through the
// Universal Resolver on the Colibri-backed L1 client. One verified eth_call per record:
//   colibri: Colibri proved the L1 call (an UnverifiedError anywhere in the chain means it did not);
//   proof:   our resolver accepted the Arbitrum storage proof (the call came back through the gateway
//            without a revert); a revert or a bad answer is a proof failure;
//   ipfs:    set by the caller once release files are fetched and CID-checked (app/lib/release.ts).
// A failed step leaves every later step pending, and nothing is marked ok on an error.
import { CID } from 'multiformats/cid';
import {
  type Address,
  type Hex,
  type PublicClient,
  BaseError,
  bytesToHex,
  decodeFunctionResult,
  encodeFunctionData,
  hexToBytes,
  parseAbi,
  stringToBytes,
  zeroAddress,
} from 'viem';
import { getEnsText } from 'viem/actions';
import { namehash } from 'viem/ens';
import { l1Client } from './colibri.ts';
import { type Deployment, deployment } from './deployments.ts';

export type Namespace = keyof Deployment['names'];
export const ROOT_NAME = 'dappnode.blossomlabs.eth';

export type VerifyStep = { id: 'colibri' | 'proof' | 'ipfs'; status: 'pending' | 'ok' | 'failed'; detail?: string };

export type Release = { contenthash: Hex; cid: string; texts: Record<string, string>; steps: VerifyStep[] };

/** Text records read for a release. */
export const RELEASE_TEXT_KEYS = ['version', 'security', 'description', 'url'] as const;

/** Viem's marker for its built-in batch gateway: CCIP-Read requests are made by this client, not a third party. */
const LOCAL_BATCH_GATEWAY = 'x-batch-gateway:true';
const NAMESPACES: readonly string[] = ['dnp', 'public'];

const urAbi = parseAbi(['function resolveWithGateways(bytes name, bytes data, string[] gateways) view returns (bytes, address)']);
const profileAbi = parseAbi(['function contenthash(bytes32) view returns (bytes)']);

export class InvalidNameError extends Error {
  override name = 'InvalidNameError';
}

/** A lookup that failed; `steps` says where. */
export class ReleaseError extends Error {
  override name = 'ReleaseError';
  readonly steps: VerifyStep[];
  constructor(message: string, steps: VerifyStep[], cause?: unknown) {
    super(message, { cause });
    this.steps = steps;
  }
}

// ---- label rules: contracts/src/l2/PackageLabels.sol, ported exactly

const isDigit = (c: string) => c >= '0' && c <= '9';
const isSlug = (s: string) => /^[a-z0-9-]*$/.test(s);
/** ENSIP-15 rejects labels with '-' at both index 2 and 3 (e.g. "xn--"). */
const hyphensAt2And3 = (s: string) => s.length > 3 && s[2] === '-' && s[3] === '-';

/** `[0-9a-z.-]{1,60}` starting with a digit → "v" + version with '.' → '-'. */
export function versionLabel(version: string): string {
  if (version.length === 0 || version.length > 60 || !isDigit(version[0]) || !/^[0-9a-z.-]+$/.test(version))
    throw new InvalidNameError(`invalid version "${version}"`);
  const label = 'v' + version.replaceAll('.', '-');
  if (hyphensAt2And3(label)) throw new InvalidNameError(`invalid version "${version}"`);
  return label;
}

/** `[a-z0-9-]{1,32}`, not "v" + digit (reserved for versions), no "--" at index 2-3. */
export function checkTag(tag: string): void {
  if (tag.length === 0 || tag.length > 32 || !isSlug(tag) || hyphensAt2And3(tag) || (tag.length > 1 && tag[0] === 'v' && isDigit(tag[1])))
    throw new InvalidNameError(`invalid tag "${tag}"`);
}

/** `[a-z0-9-]{1,63}`, no "--" at index 2-3. */
export function checkPackageName(name: string): void {
  if (name.length === 0 || name.length > 63 || !isSlug(name) || hyphensAt2And3(name)) throw new InvalidNameError(`invalid package name "${name}"`);
}

/**
 * The ENS name of a release: `v<version with . → ->.<pkg>.<ns>.dappnode.blossomlabs.eth` for a version (it starts
 * with a digit), `<tag>.<pkg>.…` for a tag, and the bare package name (which carries `latest`) without either.
 * Throws InvalidNameError for anything the PackageController would reject.
 */
export function versionName(ns: Namespace, name: string, versionOrTag?: string): string {
  if (!NAMESPACES.includes(ns)) throw new InvalidNameError(`unknown namespace "${ns}"`);
  checkPackageName(name);
  const pkg = `${name}.${ns}.${ROOT_NAME}`;
  if (versionOrTag === undefined) return pkg;
  if (versionOrTag.length > 0 && isDigit(versionOrTag[0])) return `${versionLabel(versionOrTag)}.${pkg}`;
  checkTag(versionOrTag);
  return `${versionOrTag}.${pkg}`;
}

function dnsEncode(name: string): Hex {
  const out: number[] = [];
  for (const label of name.split('.')) {
    const b = stringToBytes(label);
    out.push(b.length, ...b);
  }
  out.push(0);
  return bytesToHex(new Uint8Array(out));
}

/** True when Colibri refused to vouch for some request behind `e` (also inside a CCIP-Read callback). */
function isUnverified(e: unknown): boolean {
  const seen = new Set<unknown>();
  for (let x: unknown = e; x && typeof x === 'object' && !seen.has(x); x = (x as { cause?: unknown }).cause) {
    seen.add(x);
    if ((x as { name?: unknown }).name === 'UnverifiedError') return true;
  }
  return false;
}

const message = (e: unknown) => (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e));

/** CID of an IPFS contenthash that names a UnixFS directory (dag-pb), as a CIDv1 string. */
function releaseCid(contenthash: Hex): string {
  const b = hexToBytes(contenthash);
  if (b[0] !== 0xe3 || b[1] !== 0x01) throw new Error('the contenthash is not an IPFS contenthash');
  let cid: CID;
  try {
    cid = CID.decode(b.subarray(2));
  } catch {
    throw new Error('the contenthash does not hold a valid CID');
  }
  if (cid.code !== 0x70) throw new Error('the contenthash does not name a UnixFS directory');
  return cid.toV1().toString();
}

export type ResolveOptions = {
  /** Default: the Colibri client (`l1Client()`). Anything else must give the same guarantees. */
  client?: PublicClient;
  /** Default: the deployment's Universal Resolver. */
  universalResolver?: Address;
};

/**
 * Resolves a release (`versionOrTag` as in `versionName`) through the Universal Resolver on the verified L1
 * client. Rejects with ReleaseError (carrying the steps) on a failed check, an empty contenthash (no such
 * release: proven absent) or a contenthash that is not an IPFS directory.
 */
export async function resolveRelease(ns: Namespace, name: string, versionOrTag?: string, opts: ResolveOptions = {}): Promise<Release> {
  const ensName = versionName(ns, name, versionOrTag);
  const client = opts.client ?? l1Client();
  const universalResolverAddress = opts.universalResolver ?? deployment().l1.universalResolver;

  const steps: VerifyStep[] = [
    { id: 'colibri', status: 'pending' },
    { id: 'proof', status: 'pending' },
    { id: 'ipfs', status: 'pending' },
  ];
  const set = (id: VerifyStep['id'], status: VerifyStep['status'], detail?: string) => {
    const s = steps.find((x) => x.id === id)!;
    s.status = status;
    if (detail !== undefined) s.detail = detail;
  };
  const snapshot = () => steps.map((s) => ({ ...s }));

  const readContenthash = async (): Promise<Hex> => {
    const [result, resolver] = (await client.readContract({
      address: universalResolverAddress,
      abi: urAbi,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(ensName), encodeFunctionData({ abi: profileAbi, functionName: 'contenthash', args: [namehash(ensName)] }), [LOCAL_BATCH_GATEWAY]],
    })) as readonly [Hex, Address];
    if (resolver === zeroAddress) throw new Error('no resolver answered');
    return decodeFunctionResult({ abi: profileAbi, functionName: 'contenthash', data: result }) as Hex;
  };
  // strict: a resolver error throws instead of reading as "no record"
  const readText = (key: string) =>
    getEnsText(client, { name: ensName, key, universalResolverAddress, strict: true, gatewayUrls: [LOCAL_BATCH_GATEWAY] });

  // all settled: one unverified call fails the colibri step even if another call failed differently first
  const [ch, ...values] = await Promise.allSettled([readContenthash(), ...RELEASE_TEXT_KEYS.map(readText)]);
  const errors = [ch, ...values].flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  if (errors.length > 0) {
    const e = errors.find(isUnverified) ?? errors[0];
    if (isUnverified(e)) set('colibri', 'failed', message(e));
    else {
      set('colibri', 'ok');
      set('proof', 'failed', message(e));
    }
    throw new ReleaseError(`could not resolve ${ensName}: ${message(e)}`, snapshot(), e);
  }
  set('colibri', 'ok');
  set('proof', 'ok');
  const contenthash = (ch as PromiseFulfilledResult<Hex>).value;
  const texts: Record<string, string> = {};
  RELEASE_TEXT_KEYS.forEach((k, i) => {
    const v = (values[i] as PromiseFulfilledResult<string | null>).value;
    if (typeof v === 'string' && v.length > 0) texts[k] = v;
  });

  if (contenthash === '0x') throw new ReleaseError(`no release at ${ensName}`, snapshot());
  let cid: string;
  try {
    cid = releaseCid(contenthash);
  } catch (e) {
    set('ipfs', 'failed', message(e));
    throw new ReleaseError(`${ensName}: ${message(e)}`, snapshot(), e);
  }
  return { contenthash, cid, texts, steps: snapshot() };
}

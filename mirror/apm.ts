import { type Address, BaseError, HttpRequestError, type PublicClient, hexToBytes, parseAbi, parseAbiItem } from 'viem';
import { contentURIToContenthash } from './contenthash.ts';
import type { ApmPackage, ApmVersion, Namespace, Skip } from './types.ts';

export const REGISTRIES: Record<Namespace, Address> = {
  dnp: '0x266BFdb2124A68beB6769dC887BD655f78778923',
  public: '0x9F85AE5aeFE4a3eFF39d9A44212aae21Dd15079A',
};
const SKIP_NAMES = new Set(['apm-registry', 'apm-enssub', 'apm-repo']);
const NEW_REPO = parseAbiItem('event NewRepo(bytes32 id, string name, address repo)');
const REPO_ABI = parseAbi([
  'function getVersionsCount() view returns (uint256)',
  'function getByVersionId(uint256 id) view returns (uint16[3] semanticVersion, address contractAddress, bytes contentURI)',
  'function getLatest() view returns (uint16[3] semanticVersion, address contractAddress, bytes contentURI)',
]);

const semver = (v: readonly number[]) => `${v[0]}.${v[1]}.${v[2]}`;
const decodeURI = (hex: `0x${string}`) => new TextDecoder().decode(hexToBytes(hex));

/** Never include viem's full message: it contains the RPC URL (with API key). */
const safeMsg = (e: unknown) => (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.name : 'unknown error').replace(/https?:\/\/\S+/g, '<url>');

/** Packages plus names that could not be read (reported as skips, never silently dropped). */
export async function readApm(client: PublicClient, opts: { only?: string[] } = {}): Promise<{ packages: ApmPackage[]; skips: Skip[] }> {
  try {
    return await readApmInner(client, opts);
  } catch (e) {
    throw new Error(`readApm failed: ${safeMsg(e)}`);
  }
}

async function readApmInner(client: PublicClient, opts: { only?: string[] }): Promise<{ packages: ApmPackage[]; skips: Skip[] }> {
  const out: ApmPackage[] = [];
  const skips: Skip[] = [];
  for (const ns of ['dnp', 'public'] as const) {
    const logs = await client.getLogs({ address: REGISTRIES[ns], event: NEW_REPO, fromBlock: 0n, toBlock: 'latest' });
    const names = [...new Set(logs.map((l) => l.args.name!))].filter(
      (n) => !SKIP_NAMES.has(n) && (!opts.only || opts.only.includes(n)),
    );
    for (const name of names) {
      let repo: Address | null;
      try {
        repo = await client.getEnsAddress({ name: `${name}.${ns}.dappnode.eth` });
      } catch (e) {
        if (e instanceof BaseError && e.walk((x) => x instanceof HttpRequestError)) throw e; // transport failure, not a bad name
        skips.push({ ns, name, reason: `ENS resolution failed: ${safeMsg(e)}` });
        continue;
      }
      if (!repo || /^0x0+$/.test(repo)) {
        skips.push({ ns, name, reason: 'ENS name resolves to no repo' });
        continue;
      }
      const count = Number(await client.readContract({ address: repo, abi: REPO_ABI, functionName: 'getVersionsCount' }));
      const ids = Array.from({ length: count }, (_, i) => i + 1);
      const res = await client.multicall({
        allowFailure: false,
        contracts: ids.map((id) => ({ address: repo, abi: REPO_ABI, functionName: 'getByVersionId', args: [BigInt(id)] }) as const),
      });
      const versions: ApmVersion[] = res.map(([sv, , uri], i) => {
        const rawURI = decodeURI(uri);
        return { version: semver(sv), contenthash: contentURIToContenthash(rawURI), rawURI, apmId: ids[i] };
      });
      // a repo with no versions has no latest (getLatest reverts)
      const latest = count
        ? semver((await client.readContract({ address: repo, abi: REPO_ABI, functionName: 'getLatest' }))[0])
        : '';
      out.push({ namespace: ns, name, repo, versions, latest });
    }
  }
  return { packages: out, skips };
}

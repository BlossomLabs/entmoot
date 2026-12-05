import { type Account, type Address, type Client, type Hex, publicActions } from 'viem';
import { type Registries, REGISTRY_ABI, REPO_ABI, labelOf, readRegistry } from './arb.ts';
import type { Action, ApmPackage, Skip } from './types.ts';

export type TxStat = { kind: Action['kind']; ns: string; name: string; versions: number; gasUsed: bigint; tx: Hex };

/** Runs actions sequentially; each tx is mined (receipt checked) before the next is sent. */
export async function execute(
  wallet: Client & { account?: Account },
  registries: Registries,
  actions: Action[],
  opts: { admin: Address; publisher: Address },
): Promise<{ txs: Hex[]; stats: TxStat[] }> {
  const c = wallet.extend(publicActions) as any;
  const txs: Hex[] = [];
  const stats: TxStat[] = [];
  const repoOf = async (ns: 'dnp' | 'public', name: string): Promise<Address> => {
    const repo = (await c.readContract({ address: registries[ns], abi: REGISTRY_ABI, functionName: 'repoByLabel', args: [labelOf(name)] })) as Address;
    if (/^0x0+$/.test(repo)) throw new Error(`no repo for ${ns}/${name}`);
    return repo;
  };
  const send = async (a: Action, req: Record<string, unknown>, versions: number) => {
    const { request } = await c.simulateContract({ account: wallet.account, ...req });
    const hash: Hex = await c.writeContract(request);
    const r = await c.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`tx reverted: ${a.kind} ${a.ns}/${a.name}`);
    txs.push(hash);
    stats.push({ kind: a.kind, ns: a.ns, name: a.name, versions, gasUsed: r.gasUsed, tx: hash });
  };
  for (const a of actions) {
    if (a.kind === 'create') {
      await send(a, {
        address: registries[a.ns], abi: REGISTRY_ABI, functionName: 'newPackageWithVersions',
        args: [a.name, opts.admin, opts.publisher, 0n, a.versions, a.latest],
      }, a.versions.length);
    } else if (a.kind === 'append') {
      await send(a, { address: await repoOf(a.ns, a.name), abi: REPO_ABI, functionName: 'newVersions', args: [a.versions] }, a.versions.length);
    } else {
      await send(a, { address: await repoOf(a.ns, a.name), abi: REPO_ABI, functionName: 'setTag', args: ['latest', a.latest] }, 0);
    }
  }
  return { txs, stats };
}

/**
 * Byte-for-byte compare of every APM-derived contenthash and `latest` against Arbitrum.
 * Whole-package skips (no `version`) and unconvertible versions are not expected on Arbitrum.
 */
export async function verify(apm: ApmPackage[], arbClient: Client, registries: Registries, skips: Skip[] = []): Promise<string[]> {
  const bad: string[] = [];
  const skipped = new Set(skips.filter((s) => s.version === undefined).map((s) => `${s.ns}/${s.name}`));
  const chain = { dnp: await readRegistry(arbClient, registries.dnp), public: await readRegistry(arbClient, registries.public) };
  const byKey = new Map<string, Awaited<ReturnType<typeof readRegistry>>[number]>();
  for (const ns of ['dnp', 'public'] as const) for (const p of chain[ns]) byKey.set(`${ns}/${p.name}`, p);
  for (const p of apm) {
    const key = `${p.namespace}/${p.name}`;
    if (skipped.has(key)) continue;
    const expected = p.versions.filter((v) => v.contenthash);
    if (expected.length === 0) continue;
    const arb = byKey.get(key);
    if (!arb) {
      bad.push(`${key}: missing on Arbitrum`);
      continue;
    }
    for (const v of expected) {
      const got = arb.versions.get(v.version);
      if (got === undefined) bad.push(`${key}@${v.version}: missing on Arbitrum`);
      else if (got.toLowerCase() !== v.contenthash!.toLowerCase()) bad.push(`${key}@${v.version}: contenthash ${got} != ${v.contenthash}`);
    }
    if (expected.some((v) => v.version === p.latest) && arb.latest !== p.latest) {
      bad.push(`${key}: latest ${arb.latest || '(unset)'} != ${p.latest}`);
    }
  }
  return bad;
}

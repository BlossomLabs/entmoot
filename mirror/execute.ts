import { type Account, type Address, type Client, type Hex, publicActions } from 'viem';
import { CONTROLLER_ABI, RESOLVER_ABI, baseNodeOf, childNode, multicall_, versionLabel } from './arb.ts';
import type { Action, ApmPackage, Controllers, Skip } from './types.ts';

/** One entry per action; `gasUsed` sums the action's transactions, `tx` is its last one. */
export type TxStat = { kind: Action['kind']; ns: string; name: string; versions: number; gasUsed: bigint; tx: Hex };

/**
 * Runs actions sequentially on the PackageControllers; each tx is mined (receipt checked) before the next
 * is sent. create = createPackage(name, admin, [publisher]) + publishBatch (+ setTag `latest` when the
 * batch holds it); append = publishBatch; tag = setTag `latest`.
 */
export async function execute(
  wallet: Client & { account?: Account },
  controllers: Controllers,
  actions: Action[],
  opts: { admin: Address; publisher: Address },
): Promise<{ txs: Hex[]; stats: TxStat[] }> {
  const c = wallet.extend(publicActions) as any;
  const txs: Hex[] = [];
  const stats: TxStat[] = [];
  const send = async (a: Action, functionName: string, args: readonly unknown[]) => {
    const { request } = await c.simulateContract({ account: wallet.account, address: controllers[a.ns], abi: CONTROLLER_ABI, functionName, args });
    const hash: Hex = await c.writeContract(request);
    const r = await c.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`tx reverted: ${a.kind} ${a.ns}/${a.name} (${functionName})`);
    txs.push(hash);
    return { gasUsed: r.gasUsed as bigint, tx: hash };
  };
  for (const a of actions) {
    const sent: { gasUsed: bigint; tx: Hex }[] = [];
    if (a.kind === 'create') {
      sent.push(await send(a, 'createPackage', [a.name, opts.admin, [opts.publisher]]));
      sent.push(await send(a, 'publishBatch', [a.name, a.versions]));
      if (a.latest) sent.push(await send(a, 'setTag', [a.name, 'latest', a.latest]));
    } else if (a.kind === 'append') {
      sent.push(await send(a, 'publishBatch', [a.name, a.versions]));
    } else {
      sent.push(await send(a, 'setTag', [a.name, 'latest', a.latest]));
    }
    stats.push({
      kind: a.kind,
      ns: a.ns,
      name: a.name,
      versions: 'versions' in a ? a.versions.length : 0,
      gasUsed: sent.reduce((n, s) => n + s.gasUsed, 0n),
      tx: sent.at(-1)!.tx,
    });
  }
  return { txs, stats };
}

/**
 * Byte-for-byte compare of every APM-derived contenthash and `latest` against Arbitrum, read where L1
 * resolution reads them: the package's resolver (from the controller's `packageOf`) at each version name,
 * and for `latest` the tag's `version` text plus the package name's own contenthash.
 * Whole-package skips (no `version`) and unconvertible versions are not expected on Arbitrum.
 */
export async function verify(apm: ApmPackage[], arbClient: Client, controllers: Controllers, skips: Skip[] = []): Promise<string[]> {
  const bad: string[] = [];
  const skipped = new Set(skips.filter((s) => s.version === undefined).map((s) => `${s.ns}/${s.name}`));
  const todo = apm.filter((p) => !skipped.has(`${p.namespace}/${p.name}`) && p.versions.some((v) => v.contenthash));
  const base = { dnp: await baseNodeOf(arbClient, controllers.dnp), public: await baseNodeOf(arbClient, controllers.public) };
  for (let s = 0; s < todo.length; s += 25) {
    const slice = todo.slice(s, s + 25);
    const pkgs = await multicall_(
      arbClient,
      slice.map((p) => ({ address: controllers[p.namespace], abi: CONTROLLER_ABI, functionName: 'packageOf', args: [p.name] }) as const),
    );
    for (let k = 0; k < slice.length; k++) {
      const p = slice[k];
      const key = `${p.namespace}/${p.name}`;
      const resolver = pkgs[k][1] as Address;
      if (/^0x0{40}$/i.test(resolver)) {
        bad.push(`${key}: missing on Arbitrum`);
        continue;
      }
      const pkgNode = childNode(base[p.namespace], p.name);
      const expected = p.versions.filter((v) => v.contenthash);
      const got = await multicall_(
        arbClient,
        expected.map((v) => ({ address: resolver, abi: RESOLVER_ABI, functionName: 'contenthash', args: [childNode(pkgNode, versionLabel(v.version))] }) as const),
      );
      expected.forEach((v, i) => {
        const h = (got[i] as Hex).toLowerCase();
        if (h === '0x') bad.push(`${key}@${v.version}: missing on Arbitrum`);
        else if (h !== v.contenthash!.toLowerCase()) bad.push(`${key}@${v.version}: contenthash ${h} != ${v.contenthash}`);
      });
      const latest = expected.find((v) => v.version === p.latest);
      if (!latest) continue;
      const [tagged, pkgHash] = await multicall_(arbClient, [
        { address: resolver, abi: RESOLVER_ABI, functionName: 'text', args: [childNode(pkgNode, 'latest'), 'version'] },
        { address: resolver, abi: RESOLVER_ABI, functionName: 'contenthash', args: [pkgNode] },
      ]);
      if (tagged !== p.latest) bad.push(`${key}: latest ${tagged || '(unset)'} != ${p.latest}`);
      else if ((pkgHash as Hex).toLowerCase() !== latest.contenthash!.toLowerCase()) bad.push(`${key}: package contenthash ${pkgHash} != latest ${latest.contenthash}`);
    }
  }
  return bad;
}

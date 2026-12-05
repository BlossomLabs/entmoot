import type { Action, ApmPackage, ArbState, Skip, VersionInput } from './types.ts';

const NAME_RE = /^[a-z0-9-]{1,63}$/;
/** Same rule as PackageNames.checkPackageName: ENSIP-15 also rejects '-' at both index 2 and 3. */
const validName = (n: string) => NAME_RE.test(n) && n.slice(2, 4) !== '--';

/** `extraSkips` (e.g. from readApm) are passed through to the returned skips. */
export function planSync(apm: ApmPackage[], arb: ArbState, chunk: number, extraSkips: Skip[] = []): { actions: Action[]; skips: Skip[] } {
  if (!Number.isInteger(chunk) || chunk < 1) throw new Error('chunk must be a positive integer');
  const actions: Action[] = [];
  const skips: Skip[] = [...extraSkips];
  for (const p of apm) {
    const ns = p.namespace;
    const name = p.name;
    if (!validName(name)) {
      skips.push({ ns, name, reason: 'invalid package name' });
      continue;
    }
    const existing = arb.get(`${ns}/${name}`);
    const seen = new Set(existing?.versions ?? []);
    const todo: VersionInput[] = [];
    for (const v of p.versions) {
      if (seen.has(v.version)) continue;
      if (!v.contenthash) {
        skips.push({ ns, name, version: v.version, reason: `unconvertible contentURI` });
        continue;
      }
      seen.add(v.version);
      todo.push({ version: v.version, contenthash: v.contenthash });
    }
    // latest can only point at a version that will exist on Arbitrum
    const latest = seen.has(p.latest) ? p.latest : undefined;
    if (!existing) {
      if (todo.length === 0) {
        skips.push({ ns, name, reason: 'no convertible versions' });
        continue;
      }
      const first = todo.splice(0, chunk);
      // PackageRepo.initialize requires latest to be in the create batch; otherwise '' + a trailing tag
      const inBatch = latest !== undefined && first.some((v) => v.version === latest);
      actions.push({ kind: 'create', ns, name, versions: first, latest: inBatch ? latest! : '' });
    }
    if (p.latest && latest === undefined) skips.push({ ns, name, version: p.latest, reason: 'latest not moved: version unconvertible' });
    for (let i = 0; i < todo.length; i += chunk) {
      actions.push({ kind: 'append', ns, name, versions: todo.slice(i, i + chunk) });
    }
    let current = existing?.latest ?? '';
    for (const a of actions) if (a.kind === 'create' && a.ns === ns && a.name === name) current = a.latest;
    if (latest && latest !== current) actions.push({ kind: 'tag', ns, name, latest });
  }
  return { actions, skips };
}

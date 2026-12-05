import { describe, expect, test } from 'vitest';
import { planSync } from '../../mirror/plan';
import type { ApmPackage, ArbState } from '../../mirror/types';

const REPO = '0x0000000000000000000000000000000000000001' as const;
const ch = (i: number) => `0xe301${i.toString(16).padStart(4, '0')}` as const;
const mk = (name: string, n: number, over: Partial<ApmPackage> = {}): ApmPackage => ({
  namespace: 'dnp',
  name,
  repo: REPO,
  versions: Array.from({ length: n }, (_, i) => ({ version: `1.0.${i}`, contenthash: ch(i), rawURI: `/ipfs/x${i}`, apmId: i + 1 })),
  latest: `1.0.${n - 1}`,
  ...over,
});

describe('planSync', () => {
  test('new package with 150 versions chunk 64', () => {
    const { actions, skips } = planSync([mk('big', 150)], new Map(), 64);
    expect(skips).toEqual([]);
    expect(actions.map((a) => [a.kind, 'versions' in a ? a.versions.length : 0])).toEqual([['create', 64], ['append', 64], ['append', 22], ['tag', 0]]);
    const all = actions.flatMap((a) => ('versions' in a ? a.versions.map((v) => v.version) : []));
    expect(all).toEqual(Array.from({ length: 150 }, (_, i) => `1.0.${i}`));
    expect(actions[0]).toMatchObject({ kind: 'create', ns: 'dnp', name: 'big', latest: '' });
    expect(actions[3]).toEqual({ kind: 'tag', ns: 'dnp', name: 'big', latest: '1.0.149' });
  });
  test('existing package missing 2 versions', () => {
    const arb: ArbState = new Map([['dnp/p', { versions: new Set(['1.0.0', '1.0.1']), latest: '1.0.1' }]]);
    const { actions } = planSync([mk('p', 4)], arb, 64);
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatchObject({ kind: 'append', name: 'p' });
    expect((actions[0] as any).versions.map((v: any) => v.version)).toEqual(['1.0.2', '1.0.3']);
    expect(actions[1]).toMatchObject({ kind: 'tag', latest: '1.0.3' });
  });
  test('only latest differs gives one tag', () => {
    const arb: ArbState = new Map([['dnp/p', { versions: new Set(['1.0.0', '1.0.1', '1.0.2']), latest: '1.0.1' }]]);
    const { actions } = planSync([mk('p', 3)], arb, 64);
    expect(actions).toEqual([{ kind: 'tag', ns: 'dnp', name: 'p', latest: '1.0.2' }]);
  });
  test('invalid name skipped', () => {
    const { actions, skips } = planSync([mk('Bad_Name', 2)], new Map(), 64);
    expect(actions).toEqual([]);
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatchObject({ ns: 'dnp', name: 'Bad_Name' });
  });
  test('bad URI skipped with version', () => {
    const p = mk('p', 3);
    p.versions[1].contenthash = null;
    const { actions, skips } = planSync([p], new Map(), 64);
    expect(skips).toMatchObject([{ name: 'p', version: '1.0.1' }]);
    expect((actions[0] as any).versions.map((v: any) => v.version)).toEqual(['1.0.0', '1.0.2']);
  });
  test('latest pointing at an unconvertible version is reported, not tagged', () => {
    const p = mk('p', 3);
    p.versions[2].contenthash = null; // latest = 1.0.2
    const { actions, skips } = planSync([p], new Map(), 64);
    expect(actions).toEqual([{ kind: 'create', ns: 'dnp', name: 'p', versions: [p.versions[0], p.versions[1]].map((v) => ({ version: v.version, contenthash: v.contenthash })), latest: '' }]);
    expect(skips).toEqual([
      { ns: 'dnp', name: 'p', version: '1.0.2', reason: 'unconvertible contentURI' },
      { ns: 'dnp', name: 'p', version: '1.0.2', reason: 'latest not moved: version unconvertible' },
    ]);
    // existing package: latest stays where it is, the skip is reported
    const arb: ArbState = new Map([['dnp/p', { versions: new Set(['1.0.0', '1.0.1']), latest: '1.0.1' }]]);
    const again = planSync([p], arb, 64);
    expect(again.actions).toEqual([]);
    expect(again.skips.map((s) => s.reason)).toEqual(['unconvertible contentURI', 'latest not moved: version unconvertible']);
  });
  test('ENSIP-15: names with "--" at index 2-3 are skipped', () => {
    const { actions, skips } = planSync([mk('xn--a', 1), mk('a--b', 1)], new Map(), 64);
    expect(skips).toEqual([{ ns: 'dnp', name: 'xn--a', reason: 'invalid package name' }]);
    expect(actions).toMatchObject([{ kind: 'create', name: 'a--b' }]);
  });
  test('create keeps latest when it is in the batch', () => {
    const { actions } = planSync([mk('s', 3)], new Map(), 64);
    expect(actions).toMatchObject([{ kind: 'create', latest: '1.0.2' }]);
    expect(actions).toHaveLength(1);
  });
  test('extra skips pass through', () => {
    const extra = [{ ns: 'dnp' as const, name: 'x', reason: 'r' }];
    expect(planSync([], new Map(), 64, extra).skips).toEqual(extra);
  });
  test('idempotent', () => {
    const apm = [mk('big', 150), mk('b', 3, { namespace: 'public' })];
    const { actions } = planSync(apm, new Map(), 64);
    const state: ArbState = new Map();
    for (const a of actions) {
      const k = `${a.ns}/${a.name}`;
      const s = state.get(k) ?? { versions: new Set<string>(), latest: '' };
      if (a.kind === 'create' && a.latest && !a.versions.some((v) => v.version === a.latest)) throw new Error('create latest not in batch');
      if (a.kind === 'tag' && !s.versions.has(a.latest)) throw new Error('tag unknown version');
      if ('versions' in a) a.versions.forEach((v) => s.versions.add(v.version));
      if ('latest' in a) s.latest = a.latest;
      state.set(k, s);
    }
    expect(planSync(apm, state, 64)).toEqual({ actions: [], skips: [] });
  });
});

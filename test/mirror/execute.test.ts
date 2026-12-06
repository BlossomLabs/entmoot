// Offline: local anvil only (no network). Needs `forge build --root contracts` artifacts.
// The mirror writes through the PackageControllers of an L2 package tree deployed like
// contracts/script/DeployL2Names.s.sol (mirror/fork.ts).
import { createServer } from 'node:net';
import { Instance } from 'prool';
import { type Address, type Hex, createTestClient, createWalletClient, getAddress, http, parseAbi, parseEther, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { CONTROLLER_ABI, readArbState } from '../../mirror/arb';
import { execute, verify } from '../../mirror/execute';
import { deployPackageStack } from '../../mirror/fork';
import { planSync } from '../../mirror/plan';
import { KEY_NOT_PUBLISHER, preflight, skipUnpublished, syncPass } from '../../mirror/sync';
import type { Action, ApmPackage, Controllers } from '../../mirror/types';

const ch = (i: number) => `0xe301${i.toString(16).padStart(8, '0')}` as Hex;
const mk = (ns: 'dnp' | 'public', name: string, n: number, latest?: string): ApmPackage => ({
  namespace: ns,
  name,
  repo: '0x0000000000000000000000000000000000000001',
  versions: Array.from({ length: n }, (_, i) => ({ version: `1.0.${i}`, contenthash: ch(i + 1), rawURI: `/ipfs/x${i}`, apmId: i + 1 })),
  latest: latest ?? `1.0.${n - 1}`,
});
const fixture = [mk('dnp', 'big', 70), mk('dnp', 'small', 2), mk('public', 'big', 1)];
/** MIRROR_ADMIN: the package admin (a Safe in production), never the bot. */
const SAFE: Address = '0x00000000000000000000000000000000000b1055';

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let wallet: any;
let controllers: Controllers;
let bot: Address;

beforeAll(async () => {
  const port = await new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
  anvil = Instance.anvil({ port, host: '127.0.0.1', hardfork: 'Cancun', binary: process.env.ANVIL_BIN ?? 'anvil' });
  await anvil.start();
  const url = `http://127.0.0.1:${port}`;
  client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(url) })
    .extend(publicActions)
    .extend(walletActions);
  [bot] = await client.getAddresses();
  wallet = createWalletClient({ account: bot, chain: foundry, transport: http(url) });
  await client.impersonateAccount({ address: SAFE });
  await client.setBalance({ address: SAFE, value: parseEther('10') });
  // the bot creates packages as a namespace admin; the Safe is the other namespace admin
  ({ controllers } = await deployPackageStack(wallet, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: [SAFE, bot] }));
}, 60_000);
afterAll(() => anvil?.stop());

const v = (p: ApmPackage, a: number, b: number) => p.versions.slice(a, b).map(({ version, contenthash }) => ({ version, contenthash: contenthash! }));

describe('execute / readArbState / verify', () => {
  test('hand-made plan lands, replan is a no-op, tampering is detected', async () => {
    const [big, small, pubBig] = fixture;
    const actions: Action[] = [
      { kind: 'create', ns: 'dnp', name: 'big', versions: v(big, 0, 64), latest: '' },
      { kind: 'append', ns: 'dnp', name: 'big', versions: v(big, 64, 70) },
      { kind: 'tag', ns: 'dnp', name: 'big', latest: '1.0.69' },
      { kind: 'create', ns: 'dnp', name: 'small', versions: v(small, 0, 2), latest: '1.0.1' },
      { kind: 'create', ns: 'public', name: 'big', versions: v(pubBig, 0, 1), latest: '1.0.0' },
    ];
    const res = await execute(wallet, controllers, actions, { admin: SAFE, publisher: bot });
    // create = createPackage + publishBatch (+ setTag when latest is in the batch)
    expect(res.txs).toHaveLength(2 + 1 + 1 + 3 + 3);
    expect(res.stats.map((s) => [s.kind, s.versions])).toEqual([['create', 64], ['append', 6], ['tag', 0], ['create', 2], ['create', 1]]);

    const arb = await readArbState(client, controllers, fixture);
    expect(arb.get('dnp/big')!.versions.size).toBe(70);
    expect(arb.get('dnp/big')!.latest).toBe('1.0.69');
    expect(arb.get('dnp/small')!.latest).toBe('1.0.1');
    expect(arb.get('public/big')!.latest).toBe('1.0.0');

    expect(planSync(fixture, arb, 64).actions).toEqual([]);
    expect(await verify(fixture, client, controllers)).toEqual([]);

    const tampered = structuredClone(fixture);
    tampered[0].versions[5].contenthash = ch(999);
    const bad = await verify(tampered, client, controllers);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain('dnp/big');
    expect(bad[0]).toContain('1.0.5');

    const moved = structuredClone(fixture);
    moved[1].latest = '1.0.0';
    expect(await verify(moved, client, controllers)).toEqual(['dnp/small: latest 1.0.1 != 1.0.0']);
    expect(await verify([mk('dnp', 'nosuch', 1)], client, controllers)).toEqual(['dnp/nosuch: missing on Arbitrum']);
  }, 120_000);

  test('MIRROR_ADMIN owns every created package; the bot is only its publisher', async () => {
    for (const [ns, name] of [['dnp', 'big'], ['dnp', 'small'], ['public', 'big']] as const) {
      const [, , admin, recoverable] = await client.readContract({ address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'packageOf', args: [name] });
      expect(getAddress(admin)).toBe(getAddress(SAFE));
      expect(recoverable).toBe(true);
      expect(await client.readContract({ address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'isPublisher', args: [name, bot] })).toBe(true);
    }
  });

  test('plan for a fresh package with a mid-way latest executes and verifies', async () => {
    const p = mk('dnp', 'later', 100, '1.0.80');
    const arb = await readArbState(client, controllers, [p]);
    expect(arb.has('dnp/later')).toBe(false);
    const { actions } = planSync([p], arb, 64);
    await execute(wallet, controllers, actions, { admin: SAFE, publisher: bot });
    expect(await verify([p], client, controllers)).toEqual([]);
  }, 120_000);

  test('a package the key does not publish is skipped and logged; other packages keep syncing', async () => {
    const small = mk('dnp', 'small', 4);
    const later = mk('dnp', 'later', 102, '1.0.101');
    const { actions } = planSync([small, later], await readArbState(client, controllers, [small, later]), 64);
    expect(actions.map((a) => `${a.kind} ${a.name}`)).toEqual(['append small', 'tag small', 'append later', 'tag later']);
    const kept = await skipUnpublished(client, controllers, actions, bot, () => {});
    expect(kept.actions).toEqual(actions);
    expect(kept.skips).toEqual([]);
    const abi = parseAbi(['function removePublisher(string pkg, address publisher)']);
    const hash = await client.writeContract({ address: controllers.dnp, abi, functionName: 'removePublisher', args: ['small', bot], account: SAFE });
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe('success');
    const logs: string[] = [];
    const r = await skipUnpublished(client, controllers, actions, bot, (m) => logs.push(m));
    expect(r.actions.map((a) => `${a.kind} ${a.name}`)).toEqual(['append later', 'tag later']);
    expect(r.skips).toEqual([{ ns: 'dnp', name: 'small', reason: KEY_NOT_PUBLISHER }]);
    expect(logs).toEqual([`sync: dnp/small ${KEY_NOT_PUBLISHER}`]);
    // the pass goes on for the other package
    await execute(wallet, controllers, r.actions, { admin: SAFE, publisher: bot });
    expect(await verify([later], client, controllers)).toEqual([]);
  }, 120_000);

  test('R18 steady state: publisher-only bot, the Safe creates a package with [key], the next pass appends and tags', async () => {
    // a fresh tree where only the Safe is namespace admin
    const { controllers: ctls } = await deployPackageStack(wallet, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: [SAFE] });
    const p = mk('dnp', 'fresh', 3);
    const apm = async () => ({ packages: [p], skips: [] });
    const { canCreate } = await preflight(client, ctls, SAFE, bot);
    expect(canCreate).toEqual({ dnp: false, public: false });
    // before the Safe creates it: awaiting creation, nothing written
    const logs: string[] = [];
    const first = await syncPass({ mainnet: client, arb: client, wallet, controllers: ctls, admin: SAFE, publisher: bot, chunk: 64, canCreate, log: (m) => logs.push(m), apm });
    expect(first.txs).toEqual([]);
    expect(first.skips).toEqual([{ ns: 'dnp', name: 'fresh', reason: 'awaiting creation by the namespace admin' }]);
    // the Safe creates it with the key as publisher
    const hash = await client.writeContract({ address: ctls.dnp, abi: CONTROLLER_ABI, functionName: 'createPackage', args: ['fresh', SAFE, [bot]], account: SAFE });
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe('success');
    await expect(preflight(client, ctls, SAFE, bot)).resolves.toEqual({ canCreate: { dnp: false, public: false } });
    const second = await syncPass({ mainnet: client, arb: client, wallet, controllers: ctls, admin: SAFE, publisher: bot, chunk: 64, canCreate, apm });
    expect(second.actions.map((a) => a.kind)).toEqual(['append', 'tag']);
    expect(second.skips).toEqual([]);
    expect(await verify([p], client, ctls)).toEqual([]);
    const [, , admin] = await client.readContract({ address: ctls.dnp, abi: CONTROLLER_ABI, functionName: 'packageOf', args: ['fresh'] });
    expect(getAddress(admin)).toBe(getAddress(SAFE));
    expect(await client.readContract({ address: ctls.dnp, abi: CONTROLLER_ABI, functionName: 'isNamespaceAdmin', args: [bot] })).toBe(false);
  }, 120_000);
});

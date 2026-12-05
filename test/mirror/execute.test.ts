// Offline: local anvil only (no network). Needs `forge build --root contracts` artifacts.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Address, type Hex, createTestClient, createWalletClient, http, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readArbState } from '../../mirror/arb';
import { execute, verify } from '../../mirror/execute';
import { planSync } from '../../mirror/plan';
import type { Action, ApmPackage } from '../../mirror/types';

const OUT = join(import.meta.dirname, '../../contracts/out');
const art = (name: string) => JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8'));
const ch = (i: number) => `0xe301${i.toString(16).padStart(8, "0")}` as Hex;
const mk = (ns: 'dnp' | 'public', name: string, n: number, latest?: string): ApmPackage => ({
  namespace: ns,
  name,
  repo: '0x0000000000000000000000000000000000000001',
  versions: Array.from({ length: n }, (_, i) => ({ version: `1.0.${i}`, contenthash: ch(i + 1), rawURI: `/ipfs/x${i}`, apmId: i + 1 })),
  latest: latest ?? `1.0.${n - 1}`,
});
const fixture = [mk('dnp', 'big', 70), mk('dnp', 'small', 2), mk('public', 'big', 1)];

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let wallet: any;
let registries: { dnp: Address; public: Address };
let admin: Address;

beforeAll(async () => {
  const port = await new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
  anvil = Instance.anvil({ port, host: '127.0.0.1', binary: process.env.ANVIL_BIN ?? 'anvil' });
  await anvil.start();
  client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(`http://127.0.0.1:${port}`) })
    .extend(publicActions)
    .extend(walletActions);
  [admin] = await client.getAddresses();
  wallet = createWalletClient({ account: admin, chain: foundry, transport: http(`http://127.0.0.1:${port}`) });
  const f = art('PackageRegistryFactory');
  const h = await client.deployContract({ abi: f.abi, bytecode: f.bytecode.object, account: admin });
  const factory = (await client.waitForTransactionReceipt({ hash: h })).contractAddress as Address;
  const deployReg = async (name: string) => {
    const args = [name, admin, admin] as const;
    const { result, request } = await client.simulateContract({ address: factory, abi: f.abi, functionName: 'deployRegistry', args, account: admin });
    await client.waitForTransactionReceipt({ hash: await client.writeContract(request) });
    return result as Address;
  };
  registries = { dnp: await deployReg('dnp'), public: await deployReg('public') };
}, 60_000);
afterAll(() => anvil?.stop());

describe('execute / readArbState / verify', () => {
  test('hand-made plan lands, replan is a no-op, tampering is detected', async () => {
    const v = (p: ApmPackage, a: number, b: number) => p.versions.slice(a, b).map(({ version, contenthash }) => ({ version, contenthash: contenthash! }));
    const [big, small, pubBig] = fixture;
    const actions: Action[] = [
      { kind: 'create', ns: 'dnp', name: 'big', versions: v(big, 0, 64), latest: '' },
      { kind: 'append', ns: 'dnp', name: 'big', versions: v(big, 64, 70) },
      { kind: 'tag', ns: 'dnp', name: 'big', latest: '1.0.69' },
      { kind: 'create', ns: 'dnp', name: 'small', versions: v(small, 0, 2), latest: '1.0.1' },
      { kind: 'create', ns: 'public', name: 'big', versions: v(pubBig, 0, 1), latest: '1.0.0' },
    ];
    const res = await execute(wallet, registries, actions, { admin, publisher: admin });
    expect(res.txs).toHaveLength(5);
    expect(res.stats.map((s) => s.kind)).toEqual(['create', 'append', 'tag', 'create', 'create']);

    const arb = await readArbState(client, registries);
    expect(arb.get('dnp/big')!.versions.size).toBe(70);
    expect(arb.get('dnp/big')!.latest).toBe('1.0.69');
    expect(arb.get('public/big')!.latest).toBe('1.0.0');

    expect(planSync(fixture, arb, 64).actions).toEqual([]);
    expect(await verify(fixture, client, registries)).toEqual([]);

    const tampered = structuredClone(fixture);
    tampered[0].versions[5].contenthash = ch(999);
    const bad = await verify(tampered, client, registries);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain('dnp/big');
    expect(bad[0]).toContain('1.0.5');
  }, 120_000);

  test('plan for a fresh package with a mid-way latest executes and verifies', async () => {
    const p = mk('dnp', 'later', 100, '1.0.80');
    const arb = await readArbState(client, registries);
    const { actions } = planSync([p], arb, 64);
    await execute(wallet, registries, actions, { admin, publisher: admin });
    expect(await verify([p], client, registries)).toEqual([]);
  }, 120_000);
});

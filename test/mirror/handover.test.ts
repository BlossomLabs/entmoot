// Offline: local anvil only. Needs `forge build --root contracts` artifacts.
// Handover of the package tree: namespace admins, package tokens (package admins) and publishers move
// from Blossom to DAppNode through one Safe batch per run.
import { createServer } from 'node:net';
import { Instance } from 'prool';
import { type Address, type Hex, createTestClient, decodeFunctionData, getAddress, http, parseEther, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { CONTROLLER_ABI } from '../../mirror/arb';
import { deployPackageStack } from '../../mirror/fork';
import { HANDOVER_ABI, auditHandover, buildHandover, remainingMembers, safeBatch } from '../../mirror/handover';
import type { Controllers } from '../../mirror/types';

const BLOSSOM: Address = '0x00000000000000000000000000000000000b1055';
const OTHER_BOT: Address = '0x00000000000000000000000000000000000b0777';
const BLOSSOM2: Address = '0x00000000000000000000000000000000000b1056';
const NEW_ADMIN: Address = '0x000000000000000000000000000000000000da01';
const NEW_PUB: Address = '0x000000000000000000000000000000000000da02';
const ch = (i: number) => `0xe301${i.toString(16).padStart(8, '0')}` as Hex;

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let controllers: Controllers;

const send = async (address: Address, functionName: string, args: unknown[], account: Address) => {
  const hash = await client.writeContract({ address, abi: CONTROLLER_ABI, functionName, args, account });
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
};
/** A package admined by `admin` with `publishers`, one version, `latest` set. */
const createPkg = async (c: Address, name: string, admin: Address, publishers: Address[], n: number) => {
  await send(c, 'createPackage', [name, admin, publishers], BLOSSOM);
  await send(c, 'publish', [name, '1.0.0', ch(n)], admin);
  await send(c, 'setTag', [name, 'latest', '1.0.0'], admin);
};
const stack = async (admins: Address[]) => {
  const [deployer] = await client.getAddresses();
  return (await deployPackageStack(client, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: admins, account: deployer })).controllers;
};
const apply = async (txs: { to: Address; data: Hex }[]) => {
  for (const t of txs) {
    const hash = await client.sendTransaction({ account: BLOSSOM, to: t.to, data: t.data, value: 0n, gas: 3_000_000n });
    const r = await client.waitForTransactionReceipt({ hash });
    expect(r.status, `${t.to} ${t.data.slice(0, 10)}`).toBe('success');
  }
};

beforeAll(async () => {
  const port = await new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
  anvil = Instance.anvil({ port, host: '127.0.0.1', hardfork: 'Cancun', binary: process.env.ANVIL_BIN ?? 'anvil' });
  await anvil.start();
  client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(`http://127.0.0.1:${port}`) })
    .extend(publicActions)
    .extend(walletActions);
  for (const a of [BLOSSOM, OTHER_BOT, BLOSSOM2]) {
    await client.impersonateAccount({ address: a });
    await client.setBalance({ address: a, value: parseEther('10') });
  }
  // the mirror bot (OTHER_BOT) is a namespace admin and a publisher, as during the mirror period
  controllers = await stack([BLOSSOM, OTHER_BOT]);
  await createPkg(controllers.dnp, 'prysm', BLOSSOM, [BLOSSOM], 1);
  await createPkg(controllers.dnp, 'geth', BLOSSOM, [BLOSSOM, OTHER_BOT], 2);
  await createPkg(controllers.public, 'prysm', BLOSSOM, [OTHER_BOT], 3);
}, 60_000);
afterAll(() => anvil?.stop());

const decode = (txs: { to: Address; data: Hex }[]) =>
  txs.map((t) => {
    const d = decodeFunctionData({ abi: HANDOVER_ABI, data: t.data });
    return { to: getAddress(t.to), fn: d.functionName, args: d.args as readonly unknown[] };
  });

describe('handover', () => {
  test('before: --check lists Blossom; batch applies via impersonation; after: empty', async () => {
    const to = { admin: NEW_ADMIN, publisher: NEW_PUB };
    const before = await remainingMembers(client, controllers, to);
    expect(before.some((m) => m.member === getAddress(BLOSSOM) && m.role === 'namespaceAdmin')).toBe(true);
    expect(before.some((m) => m.member === getAddress(OTHER_BOT) && m.role === 'namespaceAdmin')).toBe(true);
    expect(before.some((m) => m.member === getAddress(BLOSSOM) && m.role === 'packageAdmin' && m.pkg === 'prysm')).toBe(true);
    expect(before.some((m) => m.member === getAddress(OTHER_BOT) && m.role === 'publisher' && m.pkg === 'geth')).toBe(true);

    const txs = await buildHandover(client, controllers, BLOSSOM, to);
    const batch = safeBatch(txs);
    expect(batch.version).toBe('1.0');
    expect(batch.chainId).toBe('42161');
    expect(batch.transactions.every((t) => t.value === '0' && /^0x[0-9a-f]+$/i.test(t.data) && /^0x[0-9a-fA-F]{40}$/.test(t.to))).toBe(true);

    await apply(batch.transactions);
    expect(await auditHandover(client, controllers, to)).toEqual({ remaining: [], missing: [] });
    // published versions untouched; the new admin owns the packages and the new publisher publishes
    for (const [ns, name] of [['dnp', 'prysm'], ['dnp', 'geth'], ['public', 'prysm']] as const) {
      const [, , admin] = await client.readContract({ address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'packageOf', args: [name] });
      expect(getAddress(admin)).toBe(getAddress(NEW_ADMIN));
      expect(await client.readContract({ address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'versionCount', args: [name] })).toBe(1n);
      expect(await client.readContract({ address: controllers[ns], abi: CONTROLLER_ABI, functionName: 'isPublisher', args: [name, NEW_PUB] })).toBe(true);
    }
  }, 120_000);

  test('order per controller: add new admin first, package moves next, other admins removed, --from last', async () => {
    const regs = await stack([BLOSSOM, BLOSSOM2]);
    await createPkg(regs.dnp, 'geth', BLOSSOM, [BLOSSOM, OTHER_BOT], 9);
    const to = { admin: NEW_ADMIN, publisher: NEW_PUB };
    const calls = decode(await buildHandover(client, regs, BLOSSOM, to));
    for (const c of [regs.dnp, regs.public]) {
      const mine = calls.filter((x) => x.to === getAddress(c));
      expect(mine[0]).toMatchObject({ fn: 'setNamespaceAdmin', args: [getAddress(NEW_ADMIN), true] });
      expect(mine.at(-2)).toMatchObject({ fn: 'setNamespaceAdmin', args: [getAddress(BLOSSOM2), false] });
      expect(mine.at(-1)).toMatchObject({ fn: 'setNamespaceAdmin', args: [getAddress(BLOSSOM), false] });
    }
    // package changes (publishers, then the token transfer) sit between the admin add and the removals
    const pkgCalls = calls.filter((x) => x.fn !== 'setNamespaceAdmin').map((x) => x.fn);
    expect(pkgCalls).toEqual(['addPublisher', 'removePublisher', 'removePublisher', 'safeTransferFrom']);
    await apply(await buildHandover(client, regs, BLOSSOM, to));
    expect(await auditHandover(client, regs, to)).toEqual({ remaining: [], missing: [] });
  }, 120_000);

  test('--check audit: missing new holders are reported until the handover is applied', async () => {
    const { remaining, missing } = await auditHandover(client, controllers, { admin: NEW_ADMIN, publisher: NEW_PUB });
    expect(remaining).toEqual([]);
    expect(missing).toEqual([]);
    const other = await auditHandover(client, controllers, { admin: OTHER_BOT, publisher: NEW_PUB });
    expect(other.missing.length).toBeGreaterThan(0);
    expect(other.missing.every((m) => m.holder === getAddress(OTHER_BOT))).toBe(true);
  });

  test('a second plan is idempotent (nothing left to grant or remove)', async () => {
    expect(await buildHandover(client, controllers, BLOSSOM, { admin: NEW_ADMIN, publisher: NEW_PUB })).toEqual([]);
  });
});

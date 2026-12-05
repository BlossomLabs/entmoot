// Offline: local anvil only. Needs `forge build --root contracts` artifacts.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Address, type Hex, createTestClient, getAddress, http, parseEther, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { buildHandover, remainingMembers, safeBatch } from '../../mirror/handover';

const OUT = join(import.meta.dirname, '../../contracts/out');
const art = (name: string) => JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8'));
const BLOSSOM: Address = '0x00000000000000000000000000000000000b1055';
const OTHER_BOT: Address = '0x00000000000000000000000000000000000b0777';
const NEW_ADMIN: Address = '0x000000000000000000000000000000000000da01';
const NEW_PUB: Address = '0x000000000000000000000000000000000000da02';
const ch = (i: number) => `0xe301${i.toString(16).padStart(8, '0')}` as Hex;

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let registries: { dnp: Address; public: Address };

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
  const [deployer] = await client.getAddresses();
  for (const a of [BLOSSOM, OTHER_BOT]) {
    await client.impersonateAccount({ address: a });
    await client.setBalance({ address: a, value: parseEther('10') });
  }
  const f = art('PackageRegistryFactory');
  const factory = (await client.waitForTransactionReceipt({ hash: await client.deployContract({ abi: f.abi, bytecode: f.bytecode.object, account: deployer }) })).contractAddress as Address;
  const reg = async (name: string) => {
    const { result, request } = await client.simulateContract({ address: factory, abi: f.abi, functionName: 'deployRegistry', args: [name, BLOSSOM, BLOSSOM], account: deployer });
    await client.waitForTransactionReceipt({ hash: await client.writeContract(request) });
    return result as Address;
  };
  registries = { dnp: await reg('dnp'), public: await reg('public') };
  const R = art('PackageRegistry');
  let n = 0;
  for (const [reg_, name, admin, publisher] of [[registries.dnp, 'prysm', BLOSSOM, BLOSSOM], [registries.dnp, 'geth', BLOSSOM, BLOSSOM], [registries.public, 'prysm', BLOSSOM, OTHER_BOT]] as const) {
    const hash = await client.writeContract({
      address: reg_, abi: R.abi, functionName: 'newPackageWithVersions',
      args: [name, admin, publisher, 0n, [{ version: '1.0.0', contenthash: ch(++n) }], '1.0.0'], account: BLOSSOM,
    });
    await client.waitForTransactionReceipt({ hash });
  }
}, 60_000);
afterAll(() => anvil?.stop());

describe('handover', () => {
  test('before: --check lists Blossom; batch applies via impersonation; after: empty', async () => {
    const to = { admin: NEW_ADMIN, publisher: NEW_PUB };
    const before = await remainingMembers(client, registries, to);
    expect(before.length).toBeGreaterThan(0);
    expect(before.some((m) => m.member === getAddress(BLOSSOM) && m.kind === 'registry')).toBe(true);
    expect(before.some((m) => m.member === getAddress(OTHER_BOT) && m.kind === 'repo')).toBe(true);

    const txs = await buildHandover(client, registries, BLOSSOM, to);
    const batch = safeBatch(txs);
    expect(batch.version).toBe('1.0');
    expect(batch.chainId).toBe('42161');
    expect(batch.transactions.every((t) => t.value === '0' && /^0x[0-9a-f]+$/i.test(t.data) && /^0x[0-9a-fA-F]{40}$/.test(t.to))).toBe(true);

    // OTHER_BOT is a repo publisher: the batch revokes it; Blossom (admin everywhere) renounces its own roles.
    for (const t of batch.transactions) {
      const hash = await client.sendTransaction({ account: BLOSSOM, to: t.to, data: t.data, value: 0n, gas: 3_000_000n });
      const r = await client.waitForTransactionReceipt({ hash });
      expect(r.status, `${t.to} ${t.data.slice(0, 10)}`).toBe('success');
    }
    expect(await remainingMembers(client, registries, to)).toEqual([]);
  }, 120_000);

  test('a second plan is idempotent (nothing left to grant or remove)', async () => {
    expect(await buildHandover(client, registries, BLOSSOM, { admin: NEW_ADMIN, publisher: NEW_PUB })).toEqual([]);
  });
});

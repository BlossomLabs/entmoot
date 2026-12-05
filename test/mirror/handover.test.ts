// Offline: local anvil only. Needs `forge build --root contracts` artifacts.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Instance } from 'prool';
import { type Address, type Hex, createTestClient, decodeFunctionData, getAddress, http, parseAbi, parseEther, publicActions, walletActions } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { auditHandover, buildHandover, remainingMembers, safeBatch } from '../../mirror/handover';

const OUT = join(import.meta.dirname, '../../contracts/out');
const art = (name: string) => JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8'));
const BLOSSOM: Address = '0x00000000000000000000000000000000000b1055';
const OTHER_BOT: Address = '0x00000000000000000000000000000000000b0777';
const BLOSSOM2: Address = '0x00000000000000000000000000000000000b1056';
const NEW_ADMIN: Address = '0x000000000000000000000000000000000000da01';
const NEW_PUB: Address = '0x000000000000000000000000000000000000da02';
const ch = (i: number) => `0xe301${i.toString(16).padStart(8, '0')}` as Hex;

let anvil: ReturnType<typeof Instance.anvil>;
let client: any;
let registries: { dnp: Address; public: Address };
let factory: Address;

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
  for (const a of [BLOSSOM, OTHER_BOT, BLOSSOM2]) {
    await client.impersonateAccount({ address: a });
    await client.setBalance({ address: a, value: parseEther('10') });
  }
  const f = art('PackageRegistryFactory');
  factory = (await client.waitForTransactionReceipt({ hash: await client.deployContract({ abi: f.abi, bytecode: f.bytecode.object, account: deployer }) })).contractAddress as Address;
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

  test('two Blossom admins, --from enumerated first: others revoked before --from renounces', async () => {
    const f = art('PackageRegistryFactory');
    const R = art('PackageRegistry');
    const ACL = parseAbi([
      'function grantRole(bytes32 role, address account)',
      'function revokeRole(bytes32 role, address account)',
      'function renounceRole(bytes32 role, address callerConfirmation)',
      'function getRoleMember(bytes32 role, uint256 index) view returns (address)',
    ]);
    const ADMIN_ROLE: Hex = `0x${'00'.repeat(32)}`;
    const [deployer] = await client.getAddresses();
    const reg = async (name: string) => {
      const { result, request } = await client.simulateContract({ address: factory, abi: f.abi, functionName: 'deployRegistry', args: [name, BLOSSOM, BLOSSOM], account: deployer });
      await client.waitForTransactionReceipt({ hash: await client.writeContract(request) });
      return result as Address;
    };
    const regs = { dnp: await reg('dnp2'), public: await reg('public2') };
    const { result: repo, request } = await client.simulateContract({
      address: regs.dnp, abi: R.abi, functionName: 'newPackageWithVersions',
      args: ['geth', BLOSSOM, BLOSSOM, 0n, [{ version: '1.0.0', contenthash: ch(99) }], '1.0.0'], account: BLOSSOM,
    });
    await client.waitForTransactionReceipt({ hash: await client.writeContract(request) });
    for (const c of [regs.dnp, regs.public, repo as Address]) {
      await client.waitForTransactionReceipt({ hash: await client.writeContract({ address: c, abi: ACL, functionName: 'grantRole', args: [ADMIN_ROLE, BLOSSOM2], account: BLOSSOM }) });
      // --from (BLOSSOM) is enumerated before the second Blossom admin
      expect(await client.readContract({ address: c, abi: ACL, functionName: 'getRoleMember', args: [ADMIN_ROLE, 0n] })).toBe(getAddress(BLOSSOM));
      expect(await client.readContract({ address: c, abi: ACL, functionName: 'getRoleMember', args: [ADMIN_ROLE, 1n] })).toBe(getAddress(BLOSSOM2));
    }
    const to = { admin: NEW_ADMIN, publisher: NEW_PUB };
    const txs = await buildHandover(client, regs, BLOSSOM, to);

    // per contract: grants, then revokes, then renounces; DEFAULT_ADMIN last within revokes and renounces
    const byContract = new Map<string, { fn: string; role: Hex }[]>();
    for (const t of txs) {
      const d = decodeFunctionData({ abi: ACL, data: t.data });
      byContract.set(t.to, [...(byContract.get(t.to) ?? []), { fn: d.functionName, role: d.args![0] as Hex }]);
    }
    const rank = { grantRole: 0, revokeRole: 1, renounceRole: 2 } as Record<string, number>;
    for (const calls of byContract.values()) {
      const ranks = calls.map((c) => rank[c.fn]);
      expect(ranks).toEqual([...ranks].sort());
      for (const fn of ['revokeRole', 'renounceRole']) {
        const group = calls.filter((c) => c.fn === fn);
        const firstAdmin = group.findIndex((c) => c.role === ADMIN_ROLE);
        if (firstAdmin >= 0) expect(group.slice(firstAdmin).every((c) => c.role === ADMIN_ROLE)).toBe(true);
      }
      expect(calls.at(-1)).toEqual({ fn: 'renounceRole', role: ADMIN_ROLE });
    }

    for (const t of txs) {
      const r = await client.waitForTransactionReceipt({ hash: await client.sendTransaction({ account: BLOSSOM, to: t.to, data: t.data, value: 0n, gas: 3_000_000n }) });
      expect(r.status, `${t.to} ${t.data.slice(0, 10)}`).toBe('success');
    }
    expect(await auditHandover(client, regs, to)).toEqual({ remaining: [], missing: [] });
  }, 120_000);

  test('--check audit: missing new holders are reported until the handover is applied', async () => {
    const { remaining, missing } = await auditHandover(client, registries, { admin: NEW_ADMIN, publisher: NEW_PUB });
    expect(remaining).toEqual([]);
    expect(missing).toEqual([]);
    // a different would-be admin is missing everywhere it should hold DEFAULT_ADMIN / SET_* roles
    const other = await auditHandover(client, registries, { admin: OTHER_BOT, publisher: NEW_PUB });
    expect(other.missing.length).toBeGreaterThan(0);
    expect(other.missing.every((m) => m.holder === getAddress(OTHER_BOT))).toBe(true);
  });

  test('a second plan is idempotent (nothing left to grant or remove)', async () => {
    expect(await buildHandover(client, registries, BLOSSOM, { admin: NEW_ADMIN, publisher: NEW_PUB })).toEqual([]);
  });
});

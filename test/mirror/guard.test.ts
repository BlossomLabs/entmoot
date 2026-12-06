import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { type Address, createPublicClient, custom, decodeFunctionData, encodeAbiParameters, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { describe, expect, test } from 'vitest';
import { assertLiveAllowed, deferCreates, preflight, sync } from '../../mirror/sync';
import type { Action } from '../../mirror/types';

// anvil's well-known first dev key (never funded on a live network)
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const KEY_ADDR = privateKeyToAccount(KEY).address;
const SAFE = '0x00000000000000000000000000000000000b1055';
const full = { MIRROR_KEY: KEY, MIRROR_ADMIN: SAFE, PACKAGE_CONTROLLER_DNP: '0x01', PACKAGE_CONTROLLER_PUBLIC: '0x02' } as Record<string, string>;
const cli = join(import.meta.dirname, '../../mirror/cli.ts');
// fake env values and unroutable RPCs: a refusal must happen before any network access
const run = (args: string[], env: Record<string, string>) =>
  spawnSync('bun', [cli, ...args], { env: { PATH: process.env.PATH!, RPC_URL_MAINNET: 'http://127.0.0.1:1', RPC_URL_ARB: 'http://127.0.0.1:1', ...env }, encoding: 'utf8', timeout: 20_000 });
const envOf = (over: Record<string, string>) => (k: string) => ({ ...full, ...over })[k] || undefined;

describe('live guard', () => {
  test('assertLiveAllowed', () => {
    expect(() => assertLiveAllowed(envOf({}), false)).toThrow(/--yes/);
    expect(() => assertLiveAllowed(envOf({ PACKAGE_CONTROLLER_PUBLIC: '' }), true)).toThrow(/PACKAGE_CONTROLLER_PUBLIC/);
    expect(() => assertLiveAllowed(envOf({}), true)).not.toThrow();
  });
  test('MIRROR_ADMIN: missing, invalid, or the key itself is refused', () => {
    expect(() => assertLiveAllowed(envOf({ MIRROR_ADMIN: '' }), true)).toThrow(/missing: MIRROR_ADMIN/);
    expect(() => assertLiveAllowed(envOf({ MIRROR_ADMIN: '0x1234' }), true)).toThrow(/MIRROR_ADMIN is not a valid address/);
    expect(() => assertLiveAllowed(envOf({ MIRROR_ADMIN: 'not-an-address' }), true)).toThrow(/MIRROR_ADMIN is not a valid address/);
    expect(() => assertLiveAllowed(envOf({ MIRROR_ADMIN: KEY_ADDR }), true)).toThrow(/must not be the MIRROR_KEY address/);
    expect(() => assertLiveAllowed(envOf({ MIRROR_ADMIN: KEY_ADDR.toLowerCase() }), true)).toThrow(/must not be the MIRROR_KEY address/);
  });
  test('hosted sync() refuses without a valid MIRROR_ADMIN before any network access', async () => {
    const base = { RPC_URL_MAINNET: 'http://127.0.0.1:1', RPC_URL_ARB: 'http://127.0.0.1:1' };
    await expect(sync(envOf({ ...base, MIRROR_ADMIN: '' }), () => {})).rejects.toThrow(/missing env MIRROR_ADMIN/);
    await expect(sync(envOf({ ...base, MIRROR_ADMIN: KEY_ADDR }), () => {})).rejects.toThrow(/must not be the MIRROR_KEY address/);
  });
  for (const args of [['sync'], ['import', '--live']]) {
    test(`cli ${args.join(' ')} without --yes refuses`, () => {
      const r = run(args, full);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('refused to broadcast');
    });
    test(`cli ${args.join(' ')} without env refuses`, () => {
      const r = run([...args, '--yes'], {});
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('missing: MIRROR_KEY, MIRROR_ADMIN, PACKAGE_CONTROLLER_DNP, PACKAGE_CONTROLLER_PUBLIC');
    });
    test(`cli ${args.join(' ')} with MIRROR_ADMIN = key refuses`, () => {
      const r = run([...args, '--yes'], { ...full, MIRROR_ADMIN: KEY_ADDR });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('must not be the MIRROR_KEY address');
    });
  }
});

describe('bulk import key reminder', () => {
  test('a failed import --live still reminds the user to remove the temporary namespace-admin key', () => {
    const r = run(['import', '--live', '--yes'], full); // unroutable RPC: fails at the pre-flight
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('setNamespaceAdmin(<key>, false)');
    expect(r.stdout + r.stderr).not.toContain('127.0.0.1:1');
  });
  test('the hosted sync does not print it', () => {
    const r = run(['sync', '--yes'], full);
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('setNamespaceAdmin(<key>, false)');
  });
});

describe('pre-flight', () => {
  const ABI = parseAbi(['function isNamespaceAdmin(address) view returns (bool)', 'function openAdding() view returns (bool)']);
  const ctls = { dnp: '0x00000000000000000000000000000000000d0001', public: '0x00000000000000000000000000000000000d0002' } as const;
  // fake Arbitrum: `admins` holds "controller/account" pairs that are namespace admins, `open` the controllers open to anyone
  const fake = (admins: Set<string>, open = new Set<string>()) =>
    createPublicClient({
      chain: arbitrum,
      transport: custom({
        async request({ method, params }: { method: string; params: any }) {
          if (method === 'eth_chainId') return '0xa4b1';
          if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
          const to = params[0].to.toLowerCase();
          const { functionName, args } = decodeFunctionData({ abi: ABI, data: params[0].data });
          if (functionName === 'openAdding') return encodeAbiParameters([{ type: 'bool' }], [open.has(to)]);
          return encodeAbiParameters([{ type: 'bool' }], [admins.has(`${to}/${(args![0] as Address).toLowerCase()}`)]);
        },
      }),
    });
  const all = () => new Set(Object.values(ctls).flatMap((c) => [`${c.toLowerCase()}/${SAFE.toLowerCase()}`, `${c.toLowerCase()}/${KEY_ADDR.toLowerCase()}`]));
  const safeOnly = () => new Set(Object.values(ctls).map((c) => `${c.toLowerCase()}/${SAFE.toLowerCase()}`));

  // hosted bot (sync): the key is a publisher only (ruling R18)
  test('sync: passes when only MIRROR_ADMIN is a namespace admin; creating waits for the admin', async () => {
    await expect(preflight(fake(safeOnly()), ctls, SAFE, KEY_ADDR)).resolves.toEqual({ canCreate: { dnp: false, public: false } });
  });
  test('sync: the key may create where adding is open', async () => {
    await expect(preflight(fake(safeOnly(), new Set([ctls.dnp.toLowerCase()])), ctls, SAFE, KEY_ADDR)).resolves.toEqual({ canCreate: { dnp: true, public: false } });
  });
  test('sync: refuses to run when the key is a namespace admin of either controller', async () => {
    const g = safeOnly();
    g.add(`${ctls.public.toLowerCase()}/${KEY_ADDR.toLowerCase()}`);
    await expect(preflight(fake(g), ctls, SAFE, KEY_ADDR)).rejects.toThrow(
      /refused to run: MIRROR_KEY .* is a namespace admin of PACKAGE_CONTROLLER_PUBLIC\b.*publisher only.*setNamespaceAdmin\(.*, false\)/,
    );
    await expect(preflight(fake(all()), ctls, SAFE, KEY_ADDR)).rejects.toThrow(/PACKAGE_CONTROLLER_DNP/);
  });
  test('refuses when MIRROR_ADMIN is not a namespace admin', async () => {
    const g = safeOnly();
    g.delete(`${ctls.public.toLowerCase()}/${SAFE.toLowerCase()}`);
    await expect(preflight(fake(g), ctls, SAFE, KEY_ADDR)).rejects.toThrow(/MIRROR_ADMIN .* is not a namespace admin of PACKAGE_CONTROLLER_PUBLIC/);
  });

  // one-time bulk import (import --live, run by the user): a temporary namespace-admin key is allowed
  test('bulk import: passes with a namespace-admin key, or with adding open', async () => {
    await expect(preflight(fake(all()), ctls, SAFE, KEY_ADDR, { bulkImport: true })).resolves.toEqual({ canCreate: { dnp: true, public: true } });
    const g = all();
    g.delete(`${ctls.dnp.toLowerCase()}/${KEY_ADDR.toLowerCase()}`);
    await expect(preflight(fake(g, new Set([ctls.dnp.toLowerCase()])), ctls, SAFE, KEY_ADDR, { bulkImport: true })).resolves.toEqual({ canCreate: { dnp: true, public: true } });
  });
  test('bulk import: refuses when the key cannot create packages', async () => {
    const g = all();
    g.delete(`${ctls.dnp.toLowerCase()}/${KEY_ADDR.toLowerCase()}`);
    await expect(preflight(fake(g), ctls, SAFE, KEY_ADDR, { bulkImport: true })).rejects.toThrow(/MIRROR_KEY .* cannot create packages on PACKAGE_CONTROLLER_DNP/);
  });
});

describe('new packages wait for the namespace admin (R18)', () => {
  const ch = '0xe30100000001' as const;
  const actions: Action[] = [
    { kind: 'create', ns: 'dnp', name: 'newpkg', versions: [{ version: '1.0.0', contenthash: ch }], latest: '' },
    { kind: 'append', ns: 'dnp', name: 'newpkg', versions: [{ version: '1.0.1', contenthash: ch }] },
    { kind: 'tag', ns: 'dnp', name: 'newpkg', latest: '1.0.1' },
    { kind: 'append', ns: 'dnp', name: 'old', versions: [{ version: '2.0.0', contenthash: ch }] },
    { kind: 'create', ns: 'public', name: 'newpkg', versions: [{ version: '1.0.0', contenthash: ch }], latest: '1.0.0' },
  ];
  test('without create rights every action of a new package is skipped and logged', () => {
    const logs: string[] = [];
    const r = deferCreates(actions, { dnp: false, public: false }, (m) => logs.push(m));
    expect(r.actions).toEqual([actions[3]]);
    expect(r.skips).toEqual([
      { ns: 'dnp', name: 'newpkg', reason: 'awaiting creation by the namespace admin' },
      { ns: 'public', name: 'newpkg', reason: 'awaiting creation by the namespace admin' },
    ]);
    expect(logs).toEqual(['sync: dnp/newpkg awaiting creation by the namespace admin', 'sync: public/newpkg awaiting creation by the namespace admin']);
  });
  test('where adding is open the bot creates', () => {
    const r = deferCreates(actions, { dnp: false, public: true }, () => {});
    expect(r.actions).toEqual([actions[3], actions[4]]);
    expect(r.skips.map((s) => `${s.ns}/${s.name}`)).toEqual(['dnp/newpkg']);
  });
});

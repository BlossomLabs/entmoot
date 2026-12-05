import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { type Address, createPublicClient, custom, decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, stringToBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { describe, expect, test } from 'vitest';
import { assertLiveAllowed, preflight, sync } from '../../mirror/sync';

// anvil's well-known first dev key (never funded on a live network)
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const KEY_ADDR = privateKeyToAccount(KEY).address;
const SAFE = '0x00000000000000000000000000000000000b1055';
const full = { MIRROR_KEY: KEY, MIRROR_ADMIN: SAFE, REGISTRY_DNP: '0x01', REGISTRY_PUBLIC: '0x02' } as Record<string, string>;
const cli = join(import.meta.dirname, '../../mirror/cli.ts');
// fake env values and unroutable RPCs: a refusal must happen before any network access
const run = (args: string[], env: Record<string, string>) =>
  spawnSync('bun', [cli, ...args], { env: { PATH: process.env.PATH!, RPC_URL_MAINNET: 'http://127.0.0.1:1', RPC_URL_ARB: 'http://127.0.0.1:1', ...env }, encoding: 'utf8', timeout: 20_000 });
const envOf = (over: Record<string, string>) => (k: string) => ({ ...full, ...over })[k] || undefined;

describe('live guard', () => {
  test('assertLiveAllowed', () => {
    expect(() => assertLiveAllowed(envOf({}), false)).toThrow(/--yes/);
    expect(() => assertLiveAllowed(envOf({ REGISTRY_PUBLIC: '' }), true)).toThrow(/REGISTRY_PUBLIC/);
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
      expect(r.stderr).toContain('missing: MIRROR_KEY, MIRROR_ADMIN, REGISTRY_DNP, REGISTRY_PUBLIC');
    });
    test(`cli ${args.join(' ')} with MIRROR_ADMIN = key refuses`, () => {
      const r = run([...args, '--yes'], { ...full, MIRROR_ADMIN: KEY_ADDR });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('must not be the MIRROR_KEY address');
    });
  }
});

describe('pre-flight', () => {
  const ABI = parseAbi(['function hasRole(bytes32 role, address account) view returns (bool)']);
  const ADMIN_ROLE = `0x${'00'.repeat(32)}`;
  const ADD = keccak256(stringToBytes('ADD_PACKAGE_ROLE'));
  const regs = { dnp: '0x00000000000000000000000000000000000d0001', public: '0x00000000000000000000000000000000000d0002' } as const;
  // fake Arbitrum: `granted` is the set of "registry/role/account" that hasRole answers true for
  const fake = (granted: Set<string>) =>
    createPublicClient({
      chain: arbitrum,
      transport: custom({
        async request({ method, params }: { method: string; params: any }) {
          if (method === 'eth_chainId') return '0xa4b1';
          if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
          const { args } = decodeFunctionData({ abi: ABI, data: params[0].data });
          const k = `${params[0].to.toLowerCase()}/${args[0]}/${(args[1] as Address).toLowerCase()}`;
          return encodeAbiParameters([{ type: 'bool' }], [granted.has(k)]);
        },
      }),
    });
  const all = () =>
    new Set(
      Object.values(regs).flatMap((r) => [`${r.toLowerCase()}/${ADMIN_ROLE}/${SAFE.toLowerCase()}`, `${r.toLowerCase()}/${ADD}/${KEY_ADDR.toLowerCase()}`]),
    );
  test('passes when MIRROR_ADMIN is admin and the key can add packages on both registries', async () => {
    await expect(preflight(fake(all()), regs, SAFE, KEY_ADDR)).resolves.toBeUndefined();
  });
  test('refuses when MIRROR_ADMIN is not admin of a registry', async () => {
    const g = all();
    g.delete(`${regs.public.toLowerCase()}/${ADMIN_ROLE}/${SAFE.toLowerCase()}`);
    await expect(preflight(fake(g), regs, SAFE, KEY_ADDR)).rejects.toThrow(/MIRROR_ADMIN .* lacks DEFAULT_ADMIN_ROLE on REGISTRY_PUBLIC/);
  });
  test('refuses when the key lacks ADD_PACKAGE_ROLE', async () => {
    const g = all();
    g.delete(`${regs.dnp.toLowerCase()}/${ADD}/${KEY_ADDR.toLowerCase()}`);
    await expect(preflight(fake(g), regs, SAFE, KEY_ADDR)).rejects.toThrow(/MIRROR_KEY .* lacks ADD_PACKAGE_ROLE on REGISTRY_DNP/);
  });
});

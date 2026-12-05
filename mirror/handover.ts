// Handover of the DAppNode package contracts from Blossom to DAppNode. Never broadcasts: it only reads
// the chain and writes a Safe Transaction Builder batch (Arbitrum One) for the current admin to sign.
//
//   bun --env-file=.env mirror/handover.ts --dnp 0x.. --public 0x.. --from 0x<current admin> \
//        --admin 0x<new admin> --publisher 0x<new publisher> [--out handover.json]
//   bun --env-file=.env mirror/handover.ts --check --dnp 0x.. --public 0x.. --admin 0x.. --publisher 0x..
//
// Roles (new holders): registry DEFAULT_ADMIN/SET_STATUS/SET_LIST -> admin, ADD_PACKAGE -> publisher;
// repo DEFAULT_ADMIN -> admin, CREATE_VERSION -> publisher. Per contract the batch emits all grants,
// then every revokeRole of other members, then the `--from` account's own renounceRoles last (so the
// sender keeps DEFAULT_ADMIN while it revokes); within each group DEFAULT_ADMIN comes last.
// `--check` exits non-zero unless every role holds its new holder, every contract has an admin, and
// no other member holds any role.
import { writeFileSync } from 'node:fs';
import { type Address, type Client, type Hex, encodeFunctionData, getAddress, keccak256, parseAbi, stringToBytes } from 'viem';
import { readContract as read } from 'viem/actions';
import { redact } from '../gateway/app.ts';
import { REGISTRY_ABI } from './arb.ts';

const ACL_ABI = parseAbi([
  'function getRoleMemberCount(bytes32 role) view returns (uint256)',
  'function getRoleMember(bytes32 role, uint256 index) view returns (address)',
  'function grantRole(bytes32 role, address account)',
  'function revokeRole(bytes32 role, address account)',
  'function renounceRole(bytes32 role, address callerConfirmation)',
]);
const readContract = (c: Client, p: any): Promise<any> => read(c as any, p);
const DEFAULT_ADMIN_ROLE: Hex = `0x${'00'.repeat(32)}`;
const role = (n: string): Hex => keccak256(stringToBytes(n));

type Holder = 'admin' | 'publisher';
export type RoleSpec = { name: string; id: Hex; to: Holder };
export const REGISTRY_ROLES: RoleSpec[] = [
  { name: 'SET_STATUS_ROLE', id: role('SET_STATUS_ROLE'), to: 'admin' },
  { name: 'SET_LIST_ROLE', id: role('SET_LIST_ROLE'), to: 'admin' },
  { name: 'ADD_PACKAGE_ROLE', id: role('ADD_PACKAGE_ROLE'), to: 'publisher' },
  { name: 'DEFAULT_ADMIN_ROLE', id: DEFAULT_ADMIN_ROLE, to: 'admin' }, // last
];
export const REPO_ROLES: RoleSpec[] = [
  { name: 'CREATE_VERSION_ROLE', id: role('CREATE_VERSION_ROLE'), to: 'publisher' },
  { name: 'DEFAULT_ADMIN_ROLE', id: DEFAULT_ADMIN_ROLE, to: 'admin' }, // last
];

export type Registries = { dnp: Address; public: Address };
export type NewHolders = { admin: Address; publisher: Address };
export type SafeTx = { to: Address; value: '0'; data: Hex };
export type Member = { contract: Address; kind: 'registry' | 'repo'; role: string; member: Address };
export type Missing = { contract: Address; kind: 'registry' | 'repo'; role: string; holder: Address | null };

async function inChunks<T, R>(items: T[], fn: (t: T) => Promise<R>, size = 50): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

async function repoAddresses(client: Client, registry: Address): Promise<Address[]> {
  const count = Number(await readContract(client, { address: registry, abi: REGISTRY_ABI, functionName: 'getPackageCount' }));
  const idxs = Array.from({ length: count }, (_, i) => BigInt(i + 1));
  const pkgs = await inChunks(idxs, (i) => readContract(client, { address: registry, abi: REGISTRY_ABI, functionName: 'packages', args: [i] }));
  return pkgs.map((p) => p[1]);
}

async function members(client: Client, contract: Address, id: Hex): Promise<Address[]> {
  const n = Number(await readContract(client, { address: contract, abi: ACL_ABI, functionName: 'getRoleMemberCount', args: [id] }));
  return Promise.all(
    Array.from({ length: n }, (_, i) =>
      readContract(client, { address: contract, abi: ACL_ABI, functionName: 'getRoleMember', args: [id, BigInt(i)] }),
    ),
  );
}

/** Every contract the handover covers: both registries, then every repo. */
async function targets(client: Client, registries: Registries) {
  const out: { address: Address; kind: 'registry' | 'repo'; roles: RoleSpec[] }[] = [];
  for (const r of [registries.dnp, registries.public]) out.push({ address: r, kind: 'registry', roles: REGISTRY_ROLES });
  for (const r of [registries.dnp, registries.public]) {
    for (const repo of await repoAddresses(client, r)) out.push({ address: repo, kind: 'repo', roles: REPO_ROLES });
  }
  return out;
}

export async function buildHandover(client: Client, registries: Registries, from: Address, to: NewHolders): Promise<SafeTx[]> {
  const txs: SafeTx[] = [];
  const add = (address: Address, functionName: 'grantRole' | 'revokeRole' | 'renounceRole', args: readonly [Hex, Address]) =>
    txs.push({ to: address, value: '0', data: encodeFunctionData({ abi: ACL_ABI, functionName, args } as any) });
  for (const t of await targets(client, registries)) {
    const current = await Promise.all(t.roles.map((r) => members(client, t.address, r.id)));
    t.roles.forEach((r, i) => {
      const holder = getAddress(to[r.to]);
      if (!current[i].some((m) => getAddress(m) === holder)) add(t.address, 'grantRole', [r.id, holder]);
    });
    // roles are listed with DEFAULT_ADMIN last, so each group below also ends with DEFAULT_ADMIN
    const removals = (self: boolean) =>
      t.roles.forEach((r, i) => {
        const holder = getAddress(to[r.to]);
        for (const m of current[i]) {
          if (getAddress(m) === holder || (getAddress(m) === getAddress(from)) !== self) continue;
          add(t.address, self ? 'renounceRole' : 'revokeRole', [r.id, m]);
        }
      });
    removals(false); // revoke the others while `from` is still admin
    removals(true); // then `from` renounces its own roles

  }
  return txs;
}

/** Safe Transaction Builder import format (chainId is a string there). */
export function safeBatch(txs: SafeTx[], name = 'DAppNode packages handover') {
  return {
    version: '1.0',
    chainId: '42161',
    createdAt: Date.now(),
    meta: { name, description: 'Grants roles to DAppNode and removes Blossom Labs from every package registry and repo.' },
    transactions: txs,
  };
}

/**
 * Handover audit. `remaining`: role members that are neither the new admin nor the new publisher.
 * `missing`: roles that do not contain their new holder, and contracts with no DEFAULT_ADMIN at all
 * (`holder: null`). Both empty = handover complete.
 */
export async function auditHandover(client: Client, registries: Registries, to: NewHolders): Promise<{ remaining: Member[]; missing: Missing[] }> {
  const allowed = new Set([getAddress(to.admin), getAddress(to.publisher)]);
  const remaining: Member[] = [];
  const missing: Missing[] = [];
  for (const t of await targets(client, registries)) {
    const all = (await Promise.all(t.roles.map((r) => members(client, t.address, r.id)))).map((ms) => ms.map((m) => getAddress(m)));
    t.roles.forEach((r, i) => {
      const holder = getAddress(to[r.to]);
      if (r.id === DEFAULT_ADMIN_ROLE && all[i].length === 0) missing.push({ contract: t.address, kind: t.kind, role: r.name, holder: null });
      if (!all[i].includes(holder)) missing.push({ contract: t.address, kind: t.kind, role: r.name, holder });
      for (const m of all[i]) if (!allowed.has(m)) remaining.push({ contract: t.address, kind: t.kind, role: r.name, member: m });
    });
  }
  return { remaining, missing };
}

/** Role members that are neither the new admin nor the new publisher (empty = no one else left). */
export async function remainingMembers(client: Client, registries: Registries, to: NewHolders): Promise<Member[]> {
  return (await auditHandover(client, registries, to)).remaining;
}

async function main() {
  const { createPublicClient, http } = await import('viem');
  const { arbitrum } = await import('viem/chains');
  const args = process.argv.slice(2);
  const opt = (f: string) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const req = (f: string) => {
    const v = opt(f);
    if (!v) throw new Error(`missing ${f}`);
    return getAddress(v);
  };
  const rpc = process.env.RPC_URL_ARB;
  if (!rpc) throw new Error('RPC_URL_ARB is not set');
  const client: Client = createPublicClient({ chain: arbitrum, transport: http(rpc) }) as any;
  const registries = { dnp: req('--dnp'), public: req('--public') };
  const to = { admin: req('--admin'), publisher: req('--publisher') };
  if (args.includes('--check')) {
    const { remaining, missing } = await auditHandover(client, registries, to);
    for (const m of remaining) console.log(`remaining ${m.kind} ${m.contract} ${m.role} ${m.member}`);
    for (const m of missing) console.log(m.holder ? `missing ${m.kind} ${m.contract} ${m.role} ${m.holder}` : `no-admin ${m.kind} ${m.contract}`);
    const ok = remaining.length === 0 && missing.length === 0;
    console.log(ok ? 'ok: every role is held by its new holder and by no one else' : `${remaining.length} role member(s) remain, ${missing.length} role(s) missing their new holder`);
    process.exit(ok ? 0 : 1);
  }
  const txs = await buildHandover(client, registries, req('--from'), to);
  const file = opt('--out') ?? 'handover.safe.json';
  writeFileSync(file, JSON.stringify(safeBatch(txs), null, 2) + '\n');
  console.log(`wrote ${txs.length} transactions to ${file}`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) main().catch((e) => {
  console.error(redact(String(e?.message ?? e), [process.env.RPC_URL_ARB ?? '']));
  process.exit(1);
});

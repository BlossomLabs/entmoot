// Handover of the DAppNode package tree from Blossom to DAppNode. Never broadcasts: it only reads the chain
// and writes a Safe Transaction Builder batch (Arbitrum One) for the current admin (`--from`) to sign.
//
//   bun --env-file=.env mirror/handover.ts --dnp 0x<controller> --public 0x<controller> --from 0x<current admin> \
//        --admin 0x<new admin> --publisher 0x<new publisher> [--from-block N] [--out handover.json]
//   bun --env-file=.env mirror/handover.ts --check --dnp 0x.. --public 0x.. --admin 0x.. --publisher 0x.. [--from-block N]
//
// What moves (new holders): on each PackageController, namespace admin -> admin; on every package that
// `--from` admins (owns the ERC-1155 package token): publishers -> publisher, then the token -> admin.
// Per controller the batch adds the new namespace admin first, then per package adds the new publisher,
// removes every other publisher and transfers the token, then removes every other namespace admin, and
// removes `--from` itself last (the controller refuses to remove its last namespace admin).
// The batch also removes every other namespace admin, including a temporary bulk-import key (ruling R18:
// it must be removed right after the import with setNamespaceAdmin(key, false); the Safe stays admin).
// Namespace admins, packages and publishers are enumerated from the controllers' events (`--from-block`:
// the controllers' deployment block, default 0) and checked against the current state.
// `--check` exits non-zero unless the new admin is a namespace admin and owns every package, the new
// publisher publishes every package, and nobody else holds any of these.
import { writeFileSync } from 'node:fs';
import { type Address, type Client, type Hex, encodeFunctionData, getAddress, parseAbi } from 'viem';
import { getContractEvents, readContract as read } from 'viem/actions';
import { redact } from '../gateway/app.ts';
import { CONTROLLER_ABI, multicall_ } from './arb.ts';
import { KEY_REMOVAL_NOTE } from './sync.ts';
import type { Controllers } from './types.ts';

const REGISTRY_ABI = parseAbi([
  'function findTokenId(string label) view returns (uint256)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
/** Every call a handover batch makes (controllers and their namespace registries). */
export const HANDOVER_ABI = [...CONTROLLER_ABI, ...REGISTRY_ABI];
const readContract = (c: Client, p: any): Promise<any> => read(c as any, p);

export type NewHolders = { admin: Address; publisher: Address };
export type SafeTx = { to: Address; value: '0'; data: Hex };
export type Role = 'namespaceAdmin' | 'packageAdmin' | 'publisher';
/** `contract` is the controller; `pkg` is set for package roles. */
export type Member = { contract: Address; role: Role; pkg?: string; member: Address };
export type Missing = { contract: Address; role: Role; pkg?: string; holder: Address };

type Pkg = { name: string; admin: Address; publishers: Address[] };
type ControllerState = { address: Address; registry: Address; admins: Address[]; packages: Pkg[] };

const uniq = (xs: Address[]) => [...new Set(xs.map((x) => getAddress(x)))];

/** Current namespace admins, packages, package admins and publishers of one controller. */
async function controllerState(client: Client, address: Address, fromBlock: bigint): Promise<ControllerState> {
  const events = (eventName: string) => getContractEvents(client as any, { address, abi: CONTROLLER_ABI, eventName, fromBlock, toBlock: 'latest' } as any) as Promise<any[]>;
  const [adminLogs, created, pubLogs, registry] = await Promise.all([
    events('NamespaceAdminSet'),
    events('PackageCreated'),
    events('PublisherSet'),
    readContract(client, { address, abi: CONTROLLER_ABI, functionName: 'registry' }) as Promise<Address>,
  ]);
  const adminCandidates = uniq(adminLogs.map((l) => l.args.account));
  const isAdmin = await multicall_(client, adminCandidates.map((a) => ({ address, abi: CONTROLLER_ABI, functionName: 'isNamespaceAdmin', args: [a] }) as const));
  const names = [...new Set(created.map((l) => l.args.name as string))];
  const pkgs = await multicall_(client, names.map((n) => ({ address, abi: CONTROLLER_ABI, functionName: 'packageOf', args: [n] }) as const));
  const packages: Pkg[] = [];
  for (let i = 0; i < names.length; i++) {
    const candidates = uniq(pubLogs.filter((l) => l.args.pkg === names[i]).map((l) => l.args.publisher));
    const on = await multicall_(client, candidates.map((p) => ({ address, abi: CONTROLLER_ABI, functionName: 'isPublisher', args: [names[i], p] }) as const));
    packages.push({ name: names[i], admin: getAddress(pkgs[i][2]), publishers: candidates.filter((_, k) => on[k]) });
  }
  return { address: getAddress(address), registry: getAddress(registry), admins: adminCandidates.filter((_, i) => isAdmin[i]), packages };
}

const states = (client: Client, controllers: Controllers, fromBlock: bigint) =>
  Promise.all([controllers.dnp, controllers.public].map((c) => controllerState(client, c, fromBlock)));

export async function buildHandover(client: Client, controllers: Controllers, from: Address, to: NewHolders, fromBlock = 0n): Promise<SafeTx[]> {
  const txs: SafeTx[] = [];
  const add = (address: Address, functionName: string, args: readonly unknown[]) =>
    txs.push({ to: address, value: '0', data: encodeFunctionData({ abi: HANDOVER_ABI, functionName, args } as any) });
  const self = getAddress(from);
  const admin = getAddress(to.admin);
  const publisher = getAddress(to.publisher);
  for (const s of await states(client, controllers, fromBlock)) {
    if (!s.admins.includes(admin)) add(s.address, 'setNamespaceAdmin', [admin, true]);
    for (const p of s.packages.filter((p) => p.admin === self)) {
      if (!p.publishers.includes(publisher)) add(s.address, 'addPublisher', [p.name, publisher]);
      for (const m of p.publishers) if (m !== publisher) add(s.address, 'removePublisher', [p.name, m]);
      if (self !== admin) {
        const id = (await readContract(client, { address: s.registry, abi: REGISTRY_ABI, functionName: 'findTokenId', args: [p.name] })) as bigint;
        add(s.registry, 'safeTransferFrom', [self, admin, id, 1n, '0x']);
      }
    }
    for (const m of s.admins) if (m !== admin && m !== self) add(s.address, 'setNamespaceAdmin', [m, false]);
    if (s.admins.includes(self) && self !== admin) add(s.address, 'setNamespaceAdmin', [self, false]);
  }
  return txs;
}

/** Safe Transaction Builder import format (chainId is a string there). */
export function safeBatch(txs: SafeTx[], name = 'DAppNode packages handover') {
  return {
    version: '1.0',
    chainId: '42161',
    createdAt: Date.now(),
    meta: { name, description: 'Makes DAppNode namespace admin, package admin and publisher of every package; removes Blossom Labs.' },
    transactions: txs,
  };
}

/**
 * Handover audit. `remaining`: namespace admins, package admins and publishers that are not the new holder.
 * `missing`: places the new holder doesn't hold yet. Both empty = handover complete.
 */
export async function auditHandover(client: Client, controllers: Controllers, to: NewHolders, fromBlock = 0n): Promise<{ remaining: Member[]; missing: Missing[] }> {
  const admin = getAddress(to.admin);
  const publisher = getAddress(to.publisher);
  const remaining: Member[] = [];
  const missing: Missing[] = [];
  for (const s of await states(client, controllers, fromBlock)) {
    const contract = s.address;
    if (!s.admins.includes(admin)) missing.push({ contract, role: 'namespaceAdmin', holder: admin });
    for (const m of s.admins) if (m !== admin) remaining.push({ contract, role: 'namespaceAdmin', member: m });
    for (const p of s.packages) {
      if (p.admin !== admin) {
        missing.push({ contract, role: 'packageAdmin', pkg: p.name, holder: admin });
        remaining.push({ contract, role: 'packageAdmin', pkg: p.name, member: p.admin });
      }
      if (!p.publishers.includes(publisher)) missing.push({ contract, role: 'publisher', pkg: p.name, holder: publisher });
      for (const m of p.publishers) if (m !== publisher) remaining.push({ contract, role: 'publisher', pkg: p.name, member: m });
    }
  }
  return { remaining, missing };
}

/** Holders that are neither the new admin nor the new publisher in their place (empty = no one else left). */
export async function remainingMembers(client: Client, controllers: Controllers, to: NewHolders, fromBlock = 0n): Promise<Member[]> {
  return (await auditHandover(client, controllers, to, fromBlock)).remaining;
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
  const controllers = { dnp: req('--dnp'), public: req('--public') };
  const to = { admin: req('--admin'), publisher: req('--publisher') };
  const fromBlock = BigInt(opt('--from-block') ?? 0);
  if (args.includes('--check')) {
    const { remaining, missing } = await auditHandover(client, controllers, to, fromBlock);
    const where = (m: { contract: Address; pkg?: string }) => `${m.contract}${m.pkg ? ` ${m.pkg}` : ''}`;
    for (const m of remaining) console.log(`remaining ${m.role} ${where(m)} ${m.member}`);
    for (const m of missing) console.log(`missing ${m.role} ${where(m)} ${m.holder}`);
    const ok = remaining.length === 0 && missing.length === 0;
    if (!ok) console.log(KEY_REMOVAL_NOTE);
    console.log(ok ? 'ok: every role is held by its new holder and by no one else' : `${remaining.length} holder(s) remain, ${missing.length} place(s) missing their new holder`);
    process.exit(ok ? 0 : 1);
  }
  const txs = await buildHandover(client, controllers, req('--from'), to, fromBlock);
  const file = opt('--out') ?? 'handover.safe.json';
  writeFileSync(file, JSON.stringify(safeBatch(txs), null, 2) + '\n');
  console.log(`wrote ${txs.length} transactions to ${file}`);
  console.log(KEY_REMOVAL_NOTE);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) main().catch((e) => {
  console.error(redact(String(e?.message ?? e), [process.env.RPC_URL_ARB ?? '']));
  process.exit(1);
});

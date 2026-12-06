// The copy bot's review hook (spec §4.6): after a pass publishes new versions it may hire the reviewer with
// x402, paying from the bot wallet, within a daily USDC budget read back from the chain. Offline: a fake
// reviewer (fetch), and a local anvil for the on-chain budget ledger and for a whole sync pass.
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { Instance } from 'prool';
import { type Abi, type Address, type Hex, createTestClient, createWalletClient, getAddress, http, parseAbi, parseEther, publicActions, walletActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { deployPackageStack } from '../../mirror/fork';
import { type ReviewStore, SignedLedger, USDC_ARB, fileStore, kvStore, memoryStore, publishedNames, reviewConfig, reviewPublished, spentToday } from '../../mirror/review';
import { sync } from '../../mirror/sync';
import type { Action, ApmPackage } from '../../mirror/types';

const KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil #0
const bot = privateKeyToAccount(KEY);
const SAFE: Address = '0x00000000000000000000000000000000000b1055';
const PAY_TO: Address = '0x00000000000000000000000000000000000a9e17';
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const ENDPOINT = 'https://reviewer.test';
const ch = (i: number) => `0xe30101701220${i.toString(16).padStart(64, '0')}` as Hex;

const actions: Action[] = [
  { kind: 'create', ns: 'dnp', name: 'prysm', versions: [{ version: '3.0.28', contenthash: ch(1) }, { version: '3.0.29', contenthash: ch(2) }], latest: '3.0.29' },
  { kind: 'tag', ns: 'dnp', name: 'geth', latest: '1.0.0' },
  { kind: 'append', ns: 'public', name: 'seeded', versions: [{ version: '0.1.0', contenthash: ch(3) }, { version: '0.1.1', contenthash: ch(4) }] },
];
const NAMES = ['v0-1-1.seeded.public.dappnode.blossomlabs.eth', 'v0-1-0.seeded.public.dappnode.blossomlabs.eth', 'v3-0-29.prysm.dnp.dappnode.blossomlabs.eth', 'v3-0-28.prysm.dnp.dappnode.blossomlabs.eth'];

const envOf = (o: Record<string, string>) => (k: string) => o[k] || undefined;
const on = (budget: string, more: Record<string, string> = {}) => envOf({ REVIEW_ENDPOINT: ENDPOINT, REVIEW_BUDGET_USDC_PER_DAY: budget, REVIEW_PAY_TO: PAY_TO, ...more });
/** An Arbitrum client the hook must not touch. */
const noChain = new Proxy({}, { get: () => { throw new Error('chain read'); } }) as any;

function required(amount: bigint, over: Record<string, unknown> = {}): PaymentRequired {
  return {
    x402Version: 2,
    resource: { url: `${ENDPOINT}/review`, description: 'review', mimeType: 'application/json' },
    accepts: [{ scheme: 'exact', network: 'eip155:42161', asset: USDC_ARB, amount: amount.toString(), payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' }, ...over }],
  };
}

/**
 * A fake reviewer: unpaid POST -> 402 for `price` (or `unpaid(name)`), paid POST -> `paid(name)` (default 202).
 * Records every request as `name` or `name+pay`.
 */
function reviewer(o: { price?: bigint; unpaid?: (name: string) => Response | undefined; paid?: (name: string) => Response; over?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(`${ENDPOINT}/review`);
    const name = JSON.parse(String(init?.body)).name as string;
    const sig = new Headers(init?.headers).get('payment-signature');
    calls.push(sig ? `${name}+pay` : name);
    if (!sig) {
      const r = o.unpaid?.(name);
      if (r) return r;
      const body = required(o.price ?? USDC(1), o.over);
      return new Response(JSON.stringify(body), { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(body) } });
    }
    const p = JSON.parse(Buffer.from(sig, 'base64').toString());
    expect(p.payload.authorization.from.toLowerCase()).toBe(bot.address.toLowerCase());
    return o.paid?.(name) ?? new Response(JSON.stringify({ jobId: `job-${name}` }), { status: 202 });
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

const hook = (
  env: (k: string) => string | undefined,
  o: { fetch?: typeof globalThis.fetch; spent?: bigint | Error; logs?: string[]; store?: ReviewStore; used?: (p: Address, n: Hex) => Promise<boolean> } = {},
) =>
  reviewPublished(env, {
    arb: noChain,
    account: bot,
    actions,
    log: (m) => o.logs?.push(m),
    fetch: o.fetch ?? reviewer().fetch,
    store: o.store ?? memoryStore(),
    used: o.used ?? (async () => false),
    spent: async () => {
      if (o.spent instanceof Error) throw o.spent;
      return o.spent ?? 0n;
    },
  });

describe('config', () => {
  test('off unless REVIEW_ENDPOINT is set and the budget is above 0 (default 0)', () => {
    expect(reviewConfig(envOf({}))).toBeUndefined();
    expect(reviewConfig(envOf({ REVIEW_ENDPOINT: ENDPOINT }))).toBeUndefined();
    expect(reviewConfig(on('0'))).toBeUndefined();
    expect(reviewConfig(envOf({ REVIEW_BUDGET_USDC_PER_DAY: '5' }))).toBeUndefined();
    expect(reviewConfig(on('2.5'))).toEqual({ endpoint: ENDPOINT, budgetPerDay: USDC(2.5), payTo: getAddress(PAY_TO), maxPrice: USDC(1) });
    expect(reviewConfig(on('1', { REVIEW_ENDPOINT: `${ENDPOINT}/`, REVIEW_MAX_PRICE_USDC: '1.5' }))).toMatchObject({ endpoint: ENDPOINT, maxPrice: USDC(1.5) });
  });
  test('invalid values are refused', () => {
    for (const b of ['-1', 'abc', '1.0000001', '1e3']) expect(() => reviewConfig(on(b))).toThrow(/REVIEW_BUDGET_USDC_PER_DAY/);
    expect(() => reviewConfig(on('1', { REVIEW_ENDPOINT: 'ftp://x' }))).toThrow(/REVIEW_ENDPOINT/);
    for (const m of ['0', 'x']) expect(() => reviewConfig(on('1', { REVIEW_MAX_PRICE_USDC: m }))).toThrow(/REVIEW_MAX_PRICE_USDC/);
  });
  test('R19: REVIEW_PAY_TO is required whenever the budget is above 0', () => {
    expect(() => reviewConfig(on('1', { REVIEW_PAY_TO: '' }))).toThrow(/REVIEW_PAY_TO/);
    expect(() => reviewConfig(on('1', { REVIEW_PAY_TO: '0x1234' }))).toThrow(/REVIEW_PAY_TO/);
    expect(reviewConfig(on('0', { REVIEW_PAY_TO: '' }))).toBeUndefined();
  });
  test('names of the versions published in the pass, newest first; tags are not releases', () => {
    expect(publishedNames(actions)).toEqual(NAMES);
  });
});

describe('budget', () => {
  test('budget 0 (or no endpoint): no request, no chain read, no signature', async () => {
    for (const env of [on('0'), envOf({ REVIEW_BUDGET_USDC_PER_DAY: '5', REVIEW_PAY_TO: PAY_TO }), envOf({})]) {
      const r = reviewer();
      const res = await hook(env, { fetch: r.fetch, spent: new Error('must not read the ledger') });
      expect(r.calls).toEqual([]);
      expect(res.requested).toBe(0);
    }
  });

  test('pays per release until the next price would exceed the budget, then stops', async () => {
    const r = reviewer();
    const logs: string[] = [];
    const res = await hook(on('2.5'), { fetch: r.fetch, logs });
    expect(r.calls).toEqual([NAMES[0], `${NAMES[0]}+pay`, NAMES[1], `${NAMES[1]}+pay`, NAMES[2]]);
    expect(res.paid).toBe(USDC(2));
    expect(res.outcomes.map((o) => o.result)).toEqual(['paid', 'paid', 'over-budget', 'over-budget']);
    expect(logs.join('\n')).toMatch(/daily review budget reached.*2 release\(s\) not requested/);
  });

  test('what the bot already spent today counts (read back from the chain after a restart)', async () => {
    const full = reviewer();
    await hook(on('2'), { fetch: full.fetch, spent: USDC(2) });
    expect(full.calls).toEqual([]);
    const part = reviewer();
    const res = await hook(on('2'), { fetch: part.fetch, spent: USDC(1) });
    expect(part.calls).toEqual([NAMES[0], `${NAMES[0]}+pay`]); // nothing left: the next release is not even asked
    expect(res.paid).toBe(USDC(1));
  });

  test('free answers (already attested, job running) cost nothing and do not stop the loop', async () => {
    const r = reviewer({
      unpaid: (n) =>
        n === NAMES[0] ? Response.json({ attestation: {} }, { status: 200 }) : n === NAMES[1] ? Response.json({ jobId: 'x' }, { status: 202 }) : undefined,
    });
    const res = await hook(on('1'), { fetch: r.fetch });
    expect(res.outcomes.map((o) => o.result)).toEqual(['attested', 'running', 'paid', 'over-budget']);
    expect(res.paid).toBe(USDC(1));
  });

  test('the ledger cannot be read: nothing is paid, the hook returns', async () => {
    const r = reviewer();
    const logs: string[] = [];
    const res = await hook(on('5'), { fetch: r.fetch, spent: new Error('rpc down http://rpc.example/?dkey=SECRET'), logs });
    expect(r.calls).toEqual([]);
    expect(res.paid).toBe(0n);
    expect(logs.join('\n')).toMatch(/review: budget unknown/);
    expect(logs.join('\n')).not.toContain('SECRET');
  });
});

describe('failures are logged, never thrown', () => {
  test('endpoint down: logged once, the rest of the pass is not requested', async () => {
    const logs: string[] = [];
    let n = 0;
    const down = (async () => {
      n++;
      throw new TypeError('fetch failed');
    }) as any;
    const res = await hook(on('5'), { fetch: down, logs });
    expect(n).toBe(1);
    expect(res.paid).toBe(0n);
    expect(logs.join('\n')).toMatch(/review: .*fetch failed/);
  });

  test('HTTP errors and bad payment requirements: not paid, next release tried', async () => {
    const r = reviewer({
      unpaid: (n) =>
        n === NAMES[0] ? new Response('oops', { status: 500 }) : n === NAMES[1] ? new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': 'not base64 json' } }) : undefined,
    });
    const logs: string[] = [];
    const res = await hook(on('5'), { fetch: r.fetch, logs });
    expect(res.outcomes.map((o) => o.result)).toEqual(['failed', 'failed', 'paid', 'paid']);
    expect(logs.filter((l) => /review: .* failed/.test(l))).toHaveLength(2);
  });

  test('R19: requirements are never signed for another network, asset or payee, a price above REVIEW_MAX_PRICE_USDC, a validity over 600 s, or no exact scheme', async () => {
    const cases: Record<string, unknown>[] = [
      { network: 'eip155:8453' },
      { asset: '0x0000000000000000000000000000000000000001' },
      { payTo: '0x0000000000000000000000000000000000000bad' },
      { amount: USDC(1.01).toString() },
      { maxTimeoutSeconds: 601 },
      { maxTimeoutSeconds: 0 },
      { scheme: 'upto' },
    ];
    for (const over of cases) {
      const r = reviewer({ over });
      const logs: string[] = [];
      const res = await hook(on('5'), { fetch: r.fetch, logs });
      expect(r.calls.some((c) => c.endsWith('+pay')), JSON.stringify(over)).toBe(false);
      expect(res.paid).toBe(0n);
      expect(logs.join('\n')).toMatch(/payment requirements failed/);
    }
    // the limits themselves are accepted
    const ok = reviewer({ over: { maxTimeoutSeconds: 600, payTo: PAY_TO.toLowerCase() } });
    expect((await hook(on('1'), { fetch: ok.fetch })).paid).toBe(USDC(1));
  });

  test('R19: a 402 after signing counts the payment and stops the pass', async () => {
    const r = reviewer({ paid: () => Response.json({ error: 'payment invalid' }, { status: 402 }) });
    const logs: string[] = [];
    const res = await hook(on('5'), { fetch: r.fetch, logs });
    expect(r.calls).toEqual([NAMES[0], `${NAMES[0]}+pay`]);
    expect(res.outcomes.map((o) => o.result)).toEqual(['refused-after-signing']);
    expect(res.paid).toBe(USDC(1));
    expect(logs.join('\n')).toMatch(/refused a signed payment .*no more requests this pass/);
  });

  test('an unknown settlement (502) is counted; no answer to a signed payment is counted and stops the pass', async () => {
    const r = reviewer({ paid: () => Response.json({ message: 'settlement outcome unknown' }, { status: 502 }) });
    const res = await hook(on('2'), { fetch: r.fetch });
    expect(res.outcomes.map((o) => o.result)).toEqual(['maybe-paid', 'maybe-paid', 'over-budget', 'over-budget']);
    expect(res.paid).toBe(USDC(2));
    const silent = reviewer();
    const f = (async (u: any, init?: RequestInit) => {
      if (new Headers(init?.headers).get('payment-signature')) throw new TypeError('socket hang up');
      return silent.fetch(u, init);
    }) as typeof fetch;
    const res2 = await hook(on('5'), { fetch: f });
    expect(res2.outcomes.map((o) => o.result)).toEqual(['maybe-paid']);
    expect(res2.paid).toBe(USDC(1));
  });

  test('R19/R20: a signed authorization is persisted before it is sent; after a restart (state reloaded) it still counts until settled or expired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-state-'));
    try {
      const path = join(dir, 'sub', 'review-state.json');
      const refusing = reviewer({ paid: () => Response.json({}, { status: 402 }) });
      let savedBeforeSend = false;
      const watch = (async (u: any, init?: RequestInit) => {
        if (new Headers(init?.headers).get('payment-signature')) savedBeforeSend = JSON.parse(readFileSync(path, 'utf8')).signed.length === 1;
        return refusing.fetch(u, init);
      }) as typeof fetch;
      await hook(on('2'), { fetch: watch, store: fileStore(path) });
      expect(savedBeforeSend).toBe(true);
      // restart: a fresh store on the same file, nothing settled on chain: 1 of 2 USDC left
      const next = reviewer();
      const res = await hook(on('2'), { fetch: next.fetch, store: fileStore(path) });
      expect(res.paid).toBe(USDC(1));
      expect(next.calls).toEqual([NAMES[0], `${NAMES[0]}+pay`]);
      // another restart: both signed and unsettled -> budget used up, nothing requested
      const third = reviewer();
      await hook(on('2'), { fetch: third.fetch, store: fileStore(path) });
      expect(third.calls).toEqual([]);
      // once settled (their Transfers are in `spent`) the ledger stops counting them, and forgets them
      const ledger = new SignedLedger(fileStore(path));
      expect(await ledger.outstanding(async () => false)).toBe(USDC(2));
      expect(await ledger.outstanding(async () => true)).toBe(0n);
      expect(JSON.parse(readFileSync(path, 'utf8')).signed).toEqual([]);
      expect(statSync(path).mode & 0o077).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an unsettled authorization stops counting once it has expired', async () => {
    const ledger = new SignedLedger(memoryStore());
    await ledger.add({ payer: bot.address, nonce: `0x${'11'.repeat(32)}`, amount: USDC(1), validBefore: 1000n });
    expect(await ledger.outstanding(async () => false, 999n)).toBe(USDC(1));
    expect(await ledger.outstanding(async () => false, 1000n)).toBe(0n);
  });

  test('if the signed authorization cannot be persisted it is never sent, and the pass stops', async () => {
    const r = reviewer();
    const logs: string[] = [];
    const broken: ReviewStore = { load: async () => [], save: async () => { throw new Error('disk full'); } };
    const res = await hook(on('5'), { fetch: r.fetch, store: broken, logs });
    expect(r.calls).toEqual([NAMES[0]]);
    expect(res.paid).toBe(0n);
    expect(logs.join('\n')).toMatch(/could not persist .*not sent/);
  });

  test('the ledger cannot be loaded: budget unknown, nothing requested', async () => {
    const r = reviewer();
    const logs: string[] = [];
    await hook(on('5'), { fetch: r.fetch, store: { load: async () => { throw new Error('kv down'); }, save: async () => {} }, logs });
    expect(r.calls).toEqual([]);
    expect(logs.join('\n')).toMatch(/budget unknown/);
  });

  test('kvStore keeps the ledger in Deno KV (hosted bot)', async () => {
    const m = new Map<string, unknown>();
    const kv = { get: async (k: unknown[]) => ({ value: m.get(JSON.stringify(k)) ?? null }), set: async (k: unknown[], v: unknown) => void m.set(JSON.stringify(k), v) };
    const r = reviewer({ paid: () => Response.json({}, { status: 402 }) });
    await hook(on('2'), { fetch: r.fetch, store: kvStore(kv) });
    expect(await new SignedLedger(kvStore(kv)).outstanding(async () => false)).toBe(USDC(1));
  });
});

// ---------- on a local anvil ----------

const OUT = join(import.meta.dirname, '../../contracts/out');
const art = (name: string): { abi: Abi; bytecode: { object: Hex }; deployedBytecode: { object: Hex } } =>
  JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8'));
const ERC20 = parseAbi(['function mint(address to, uint256 amount)', 'function transfer(address to, uint256 amount) returns (bool)']);

let anvil: ReturnType<typeof Instance.anvil>;
let url: string;
let client: any;
let other: Address;

beforeAll(async () => {
  const port = await new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
  anvil = Instance.anvil({ port, host: '127.0.0.1', chainId: 42161, hardfork: 'Cancun', binary: process.env.ANVIL_BIN ?? 'anvil' } as any);
  await anvil.start();
  url = `http://127.0.0.1:${port}`;
  client = createTestClient({ mode: 'anvil', chain: arbitrum, transport: http(url) }).extend(publicActions).extend(walletActions);
  [, other] = await client.getAddresses();
  // a 6-decimal ERC-20 at the native USDC address
  await client.setCode({ address: USDC_ARB, bytecode: art('MockUSDC').deployedBytecode.object });
}, 60_000);
afterAll(() => anvil?.stop());

const send = async (account: Address, functionName: 'mint' | 'transfer', args: readonly unknown[]) =>
  client.waitForTransactionReceipt({ hash: await client.writeContract({ address: USDC_ARB, abi: ERC20, functionName, args, account }) });

test('spentToday: USDC the bot sent in the last 24 hours, nothing older, nothing received or sent by others', async () => {
  await send(bot.address, 'mint', [bot.address, USDC(100)]);
  await send(other, 'mint', [other, USDC(100)]);
  await send(bot.address, 'transfer', [PAY_TO, USDC(7)]); // older than a day by the end
  await client.increaseTime({ seconds: 86_400 + 60 });
  await client.mine({ blocks: 1 });
  await send(bot.address, 'transfer', [PAY_TO, USDC(1)]);
  await send(bot.address, 'transfer', [other, USDC(0.5)]);
  await send(other, 'transfer', [bot.address, USDC(3)]);
  await send(other, 'transfer', [PAY_TO, USDC(4)]);
  expect(await spentToday(client, bot.address)).toBe(USDC(1.5));
  expect(await spentToday(client, bot.address, { chunk: 2n })).toBe(USDC(1.5));
  expect(await spentToday(client, other)).toBe(USDC(3 + 4));
});

describe('a whole sync pass', () => {
  test('a failing review request never fails or blocks the pass; the bulk import never requests reviews', async () => {
    await client.impersonateAccount({ address: SAFE });
    await client.setBalance({ address: SAFE, value: parseEther('10') });
    const wallet = createWalletClient({ account: bot, chain: arbitrum, transport: http(url) });
    const { controllers } = await deployPackageStack(wallet, { baseName: 'dappnode.blossomlabs.eth', namespaceAdmins: [SAFE] });
    const create = parseAbi(['function createPackage(string name, address admin, address[] publishers)']);
    await client.waitForTransactionReceipt({ hash: await client.writeContract({ address: controllers.dnp, abi: create, functionName: 'createPackage', args: ['prysm', SAFE, [bot.address]], account: SAFE }) });
    const pkg = (n: number): ApmPackage => ({
      namespace: 'dnp',
      name: 'prysm',
      repo: '0x0000000000000000000000000000000000000001',
      versions: Array.from({ length: n }, (_, i) => ({ version: `1.0.${i}`, contenthash: ch(100 + i), rawURI: '', apmId: i + 1 })),
      latest: `1.0.${n - 1}`,
    });
    const env = envOf({
      RPC_URL_MAINNET: 'http://127.0.0.1:1',
      RPC_URL_ARB: url,
      MIRROR_KEY: KEY,
      MIRROR_ADMIN: SAFE,
      PACKAGE_CONTROLLER_DNP: controllers.dnp,
      PACKAGE_CONTROLLER_PUBLIC: controllers.public,
      REVIEW_ENDPOINT: 'http://127.0.0.1:1',
      REVIEW_BUDGET_USDC_PER_DAY: '5',
      REVIEW_PAY_TO: PAY_TO,
      REVIEW_STATE_FILE: join(mkdtempSync(join(tmpdir(), 'review-state-')), 'state.json'),
    });
    const logs: string[] = [];
    const r = await sync(env, (m) => logs.push(m), { apm: async () => ({ packages: [pkg(2)], skips: [] }) });
    expect(r.txs.length).toBeGreaterThan(0);
    expect(r.reviews?.outcomes.map((o) => o.result)).toEqual(['failed']);
    expect(logs.some((l) => /^review: v1-0-1\.prysm\.dnp\.dappnode\.blossomlabs\.eth: .*failed/.test(l))).toBe(true);
    expect(logs.some((l) => l.startsWith('sync: 1 packages'))).toBe(true);

    // a broken review config is logged and the pass still succeeds
    const bad = (k: string) => (k === 'REVIEW_BUDGET_USDC_PER_DAY' ? 'lots' : env(k));
    const logs2: string[] = [];
    const r2 = await sync(bad, (m) => logs2.push(m), { apm: async () => ({ packages: [pkg(3)], skips: [] }) });
    expect(r2.txs.length).toBeGreaterThan(0);
    expect(logs2.join('\n')).toMatch(/review: off: .*REVIEW_BUDGET_USDC_PER_DAY/);

    // the bulk import (temporary namespace-admin key) is not the copy bot: no review requests
    const admin = parseAbi(['function setNamespaceAdmin(address account, bool enabled)']);
    await client.waitForTransactionReceipt({ hash: await client.writeContract({ address: controllers.dnp, abi: admin, functionName: 'setNamespaceAdmin', args: [bot.address, true], account: SAFE }) });
    await client.waitForTransactionReceipt({ hash: await client.writeContract({ address: controllers.public, abi: admin, functionName: 'setNamespaceAdmin', args: [bot.address, true], account: SAFE }) });
    const r3 = await sync(env, () => {}, { bulkImport: true, apm: async () => ({ packages: [pkg(4)], skips: [] }) });
    expect(r3.txs.length).toBeGreaterThan(0);
    expect(r3.reviews).toBeUndefined();
    // and with the key still a namespace admin the hosted pass refuses before writing or paying (R18 unchanged)
    await expect(sync(env, () => {}, { apm: async () => ({ packages: [pkg(5)], skips: [] }) })).rejects.toThrow(/is a namespace admin/);
  }, 120_000);
});

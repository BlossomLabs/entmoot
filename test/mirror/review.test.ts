// The copy bot's review hook (spec §4.6): after a pass publishes new versions it may hire the reviewer with
// x402, paying from the bot wallet, within a daily USDC budget read back from the chain. Offline: a fake
// reviewer (fetch), and a local anvil for the on-chain budget ledger and for a whole sync pass.
import { readFileSync } from 'node:fs';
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
import { type ReviewStore, SignedLedger, USDC_ARB, kvStore, memoryStore, publishedNames, reviewConfig, reviewPublished, spentToday } from '../../mirror/review';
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
  o: {
    fetch?: typeof globalThis.fetch;
    spent?: bigint | Error;
    logs?: string[];
    store?: ReviewStore;
    used?: (p: Address, n: Hex) => Promise<boolean>;
    tamper?: (authorization: any) => void;
    deadlineMs?: number;
    actions?: Action[];
  } = {},
) =>
  reviewPublished(env, {
    arb: noChain,
    account: bot,
    actions: o.actions ?? actions,
    tamperSigned: o.tamper,
    deadlineMs: o.deadlineMs,
    log: (m) => o.logs?.push(m),
    fetch: o.fetch ?? reviewer().fetch,
    store: o.store ?? memoryStore(),
    used: o.used ?? (async () => false),
    block: async () => 1n,
    spent: async () => {
      if (o.spent instanceof Error) throw o.spent;
      return o.spent ?? 0n;
    },
  });

/** Deno KV stand-in: versionstamps, atomic check-and-set, and an await between every step (interleaving). */
function fakeKv() {
  const m = new Map<string, { value: unknown; versionstamp: string }>();
  let n = 0;
  const tick = () => new Promise((r) => setTimeout(r, 1));
  return {
    async get(k: unknown[]) {
      await tick();
      return m.get(JSON.stringify(k)) ?? { value: null, versionstamp: null };
    },
    atomic() {
      const checks: { key: unknown[]; versionstamp: string | null }[] = [];
      const sets: [unknown[], unknown][] = [];
      const op = {
        check(c: { key: unknown[]; versionstamp: string | null }) {
          checks.push(c);
          return op;
        },
        set(k: unknown[], v: unknown) {
          sets.push([k, v]);
          return op;
        },
        async commit() {
          await tick();
          for (const c of checks) if ((m.get(JSON.stringify(c.key))?.versionstamp ?? null) !== c.versionstamp) return { ok: false };
          for (const [k, v] of sets) m.set(JSON.stringify(k), { value: structuredClone(v), versionstamp: String(++n).padStart(20, '0') });
          return { ok: true };
        },
      };
      return op;
    },
  };
}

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
    expect(res.outcomes.map((o) => o.result)).toEqual(['refused-after-signing', 'deferred', 'deferred', 'deferred']);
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
    expect(res2.outcomes.map((o) => o.result)).toEqual(['maybe-paid', 'deferred', 'deferred', 'deferred']);
    expect(res2.paid).toBe(USDC(1));
  });

  test('R19/R20: a signed authorization is persisted before it is sent; after a restart (state reloaded) it still counts until settled or expired', async () => {
    const kv = fakeKv();
    const refusing = reviewer({ paid: () => Response.json({}, { status: 402 }) });
    let savedBeforeSend = false;
    const watch = (async (u: any, init?: RequestInit) => {
      if (new Headers(init?.headers).get('payment-signature')) savedBeforeSend = ((await kv.get(['mirror', 'review', 'ledger'])).value as any)?.signed?.length === 1;
      return refusing.fetch(u, init);
    }) as typeof fetch;
    await hook(on('2'), { fetch: watch, store: kvStore(kv) });
    expect(savedBeforeSend).toBe(true);
    // restart: a fresh store on the same KV, nothing settled on chain: 1 of 2 USDC left
    const next = reviewer();
    const res = await hook(on('2'), { fetch: next.fetch, store: kvStore(kv), actions: actions.slice(0, 1) });
    expect(res.paid).toBe(USDC(1));
    expect(next.calls.filter((c) => c.endsWith('+pay'))).toHaveLength(1);
    // another restart: both signed and unsettled -> budget used up, nothing requested
    const third = reviewer();
    await hook(on('2'), { fetch: third.fetch, store: kvStore(kv) });
    expect(third.calls).toEqual([]);
    // once settled (their Transfers are in `spent`) the ledger stops counting them, and forgets them
    const deps = (settled: boolean) => ({ used: async () => settled, spent: async () => 0n });
    expect(await new SignedLedger(kvStore(kv), deps(false)).remaining(USDC(2))).toBe(0n);
    expect(await new SignedLedger(kvStore(kv), deps(true)).remaining(USDC(2))).toBe(USDC(2));
  });

  test('an unsettled authorization stops counting once it has expired', async () => {
    const store = memoryStore();
    const at = (now: bigint) => new SignedLedger(store, { used: async () => false, spent: async () => 0n, now: () => now });
    expect(await at(500n).reserve({ payer: bot.address, nonce: `0x${'11'.repeat(32)}`, amount: USDC(1), validBefore: 1000n }, USDC(5))).toBe(true);
    expect(await at(999n).remaining(USDC(5))).toBe(USDC(4));
    expect(await at(1000n).remaining(USDC(5))).toBe(USDC(5));
  });

  test('if the signed authorization cannot be persisted it is never sent, and the pass stops', async () => {
    const r = reviewer();
    const logs: string[] = [];
    const broken: ReviewStore = { load: async () => ({ state: { signed: [], queue: [] }, version: null }), commit: async () => { throw new Error('kv down'); } };
    const res = await hook(on('5'), { fetch: r.fetch, store: broken, logs });
    expect(r.calls).toEqual([NAMES[0]]);
    expect(res.paid).toBe(0n);
    expect(logs.join('\n')).toMatch(/could not reserve .*not sent/);
  });

  test('the ledger cannot be loaded: budget unknown, nothing requested', async () => {
    const r = reviewer();
    const logs: string[] = [];
    await hook(on('5'), { fetch: r.fetch, store: { load: async () => { throw new Error('kv down'); }, commit: async () => true }, logs });
    expect(r.calls).toEqual([]);
    expect(logs.join('\n')).toMatch(/budget unknown/);
  });

  test('R21: two runners sharing the KV ledger never reserve more than the budget', async () => {
    const kv = fakeKv();
    const r = reviewer();
    const [a, b] = await Promise.all([hook(on('1'), { fetch: r.fetch, store: kvStore(kv) }), hook(on('1'), { fetch: r.fetch, store: kvStore(kv) })]);
    expect(a.paid + b.paid).toBe(USDC(1));
    expect(r.calls.filter((c) => c.endsWith('+pay'))).toHaveLength(1);
    // and directly: ten concurrent reservations of 1 against a budget of 3 (a fresh ledger)
    const fakeKv2 = fakeKv();
    const ledger = () => new SignedLedger(kvStore(fakeKv2), { used: async () => false, spent: async () => 0n });
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ledger().reserve({ payer: bot.address, nonce: `0x${i.toString(16).padStart(64, '0')}`, amount: USDC(1), validBefore: 2n ** 40n }, USDC(3))),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
  });
});

describe('R19 on the signed authorization (I1)', () => {
  test('a string maxTimeoutSeconds is refused before signing', async () => {
    for (const over of [{ maxTimeoutSeconds: '600' }, { maxTimeoutSeconds: '60' }, { maxTimeoutSeconds: 1.5 }]) {
      const r = reviewer({ over });
      const res = await hook(on('5'), { fetch: r.fetch });
      expect(r.calls.some((c) => c.endsWith('+pay')), JSON.stringify(over)).toBe(false);
      expect(res.paid).toBe(0n);
    }
  });

  test('a signed authorization whose payee, value, validity or signer differs from what was checked is dropped unsent', async () => {
    const tampers: ((a: any) => void)[] = [
      (a) => (a.to = '0x0000000000000000000000000000000000000bad'),
      (a) => (a.value = (BigInt(a.value) + 1n).toString()),
      (a) => (a.validBefore = (BigInt(a.validBefore) + 3600n).toString()),
      (a) => (a.from = '0x0000000000000000000000000000000000000001'),
    ];
    for (const tamper of tampers) {
      const r = reviewer();
      const store = memoryStore();
      const logs: string[] = [];
      const res = await hook(on('5'), { fetch: r.fetch, store, tamper, logs });
      expect(r.calls.some((c) => c.endsWith('+pay'))).toBe(false);
      expect(res.paid).toBe(0n);
      expect((await store.load()).state.signed).toEqual([]);
      expect(logs.join('\n')).toMatch(/signed authorization does not match/);
    }
  });

  test('the ledger records the signed value', async () => {
    const store = memoryStore();
    await hook(on('1'), { fetch: reviewer().fetch, store });
    const [s] = (await store.load()).state.signed;
    expect(s.amount).toBe(USDC(1));
    expect(s.payer).toBe(bot.address);
  });
});

/** A memory store pre-loaded with deferred releases. */
async function queuedStore(queue: string[]) {
  const store = memoryStore();
  await store.commit({ signed: [], queue }, (await store.load()).version);
  return store;
}

describe('round 3: money paths', () => {
  test('P1: a paid request is not cut short by the pass deadline (normal per-request timeout)', async () => {
    const r = reviewer();
    const slowPaid = (async (u: any, init?: RequestInit) => {
      if (new Headers(init?.headers).get('payment-signature')) {
        await new Promise((res, rej) => {
          const t = setTimeout(res, 300);
          init?.signal?.addEventListener('abort', () => (clearTimeout(t), rej(new Error('aborted'))));
        });
      }
      return r.fetch(u, init);
    }) as typeof fetch;
    const store = memoryStore();
    const res = await hook(on('10'), { fetch: slowPaid, store, deadlineMs: 150 });
    expect(res.outcomes[0]).toEqual({ name: NAMES[0], result: 'paid' });
    expect(res.outcomes.slice(1).map((o) => o.result)).toEqual(['deferred', 'deferred', 'deferred']);
    expect((await store.load()).state.queue).toEqual(NAMES.slice(1));
  });

  test('P1: every early exit after signing queues the releases not yet requested', async () => {
    // 402 after signing
    let store = memoryStore();
    let res = await hook(on('5'), { fetch: reviewer({ paid: () => Response.json({}, { status: 402 }) }).fetch, store });
    expect(res.outcomes.map((o) => o.result)).toEqual(['refused-after-signing', 'deferred', 'deferred', 'deferred']);
    expect((await store.load()).state.queue).toEqual(NAMES.slice(1));
    // no answer to a signed payment (maybe paid)
    const silent = reviewer({ paid: () => { throw new Error('socket hang up'); } });
    store = memoryStore();
    res = await hook(on('5'), { fetch: silent.fetch, store });
    expect(res.outcomes[0].result).toBe('maybe-paid');
    expect((await store.load()).state.queue).toEqual(NAMES.slice(1));
    // the reservation cannot be written (the queue still can)
    const inner = memoryStore();
    const noReserve: ReviewStore = {
      load: () => inner.load(),
      commit: async (state, v) => {
        if (state.signed.length) throw new Error('kv write failed');
        return inner.commit(state, v);
      },
    };
    res = await hook(on('5'), { fetch: reviewer().fetch, store: noReserve });
    expect(res.outcomes.map((o) => o.result)).toEqual(['failed', 'deferred', 'deferred', 'deferred']);
    expect((await inner.load()).state.queue).toEqual(NAMES.slice(1));
  });

  test('P2: queued releases that end over budget go back to the queue; newly published ones over budget do not', async () => {
    const q = ['v9-0-0.old.dnp.dappnode.blossomlabs.eth', 'v8-0-0.old.dnp.dappnode.blossomlabs.eth'];
    const store = await queuedStore(q);
    const res = await hook(on('1'), { fetch: reviewer().fetch, store, actions: actions.slice(0, 1) });
    expect(res.outcomes.map((o) => o.result)).toEqual(['paid', 'over-budget', 'over-budget', 'over-budget']);
    expect((await store.load()).state.queue).toEqual(q);
    // the budget alone (nothing left before asking) also keeps them queued
    const store2 = await queuedStore(q);
    await hook(on('1'), { fetch: reviewer().fetch, store: store2, actions: [], spent: USDC(1) });
    expect((await store2.load()).state.queue).toEqual(q);
  });

  test('P3: inside one reservation, authorizationState and the Transfer logs are read at the same block', async () => {
    // a chain where the outstanding authorization settles at block 101, and every unpinned read sees a newer head
    let head = 100n;
    const at = (b?: bigint) => b ?? head++;
    const nonce: Hex = `0x${'22'.repeat(32)}`;
    const store = memoryStore();
    await store.commit({ signed: [{ payer: bot.address, nonce, amount: USDC(1), validBefore: 2n ** 40n }], queue: [] }, (await store.load()).version);
    const blocks: bigint[] = [];
    const ledger = new SignedLedger(store, {
      block: async () => head++,
      used: async (_p, _n, b) => (blocks.push(at(b)), at(b) >= 101n),
      spent: async (b) => (blocks.push(at(b)), at(b) >= 101n ? USDC(1) : 0n),
    });
    // exactly 1 USDC is committed (settled or not, never both, never neither)
    expect(await ledger.remaining(USDC(2))).toBe(USDC(1));
    expect(await ledger.reserve({ payer: bot.address, nonce: `0x${'33'.repeat(32)}`, amount: USDC(1), validBefore: 2n ** 40n }, USDC(2))).toBe(true);
    expect(new Set(blocks.slice(0, 2)).size).toBe(1);
    expect(new Set(blocks.slice(2, 4)).size).toBe(1);
  });
});

describe('reviewer not ready (404, 503): deferred once (F5)', () => {
  test.each([404, 503])('HTTP %i defers the release to the next pass once, then drops it', async (status) => {
    const store = memoryStore();
    const notReady = (n: string) => (n === NAMES[0] ? new Response('{}', { status }) : undefined);
    const logs: string[] = [];
    const r1 = await hook(on('10'), { fetch: reviewer({ unpaid: notReady }).fetch, store, logs });
    expect(r1.outcomes.find((o) => o.name === NAMES[0])?.result).toBe('deferred');
    expect(r1.outcomes.filter((o) => o.name !== NAMES[0]).map((o) => o.result)).toEqual(['paid', 'paid', 'paid']);
    expect((await store.load()).state.queue).toEqual([NAMES[0]]);
    expect(logs.join('\n')).toMatch(new RegExp(`${NAMES[0]}: reviewer answered HTTP ${status}; deferred to the next pass \\(retry 1 of 1\\)`));
    // next pass: still not ready -> dropped, not queued again
    const r2 = await hook(on('10'), { fetch: reviewer({ unpaid: notReady }).fetch, store, actions: [], logs });
    expect(r2.outcomes).toEqual([{ name: NAMES[0], result: 'failed' }]);
    expect((await store.load()).state.queue).toEqual([]);
    expect(logs.join('\n')).toMatch(/dropped after 1 retry/);
    // a later 404 for the same name is a fresh first deferral (the count is not kept forever)
    const r3 = await hook(on('10'), { fetch: reviewer({ unpaid: notReady }).fetch, store, actions: [actions[2]] });
    expect(r3.outcomes.find((o) => o.name === NAMES[0])?.result).toBe('deferred');
  });

  test('a deferred release that is ready on the retry is reviewed', async () => {
    const store = memoryStore();
    await hook(on('10'), { fetch: reviewer({ unpaid: (n) => (n === NAMES[0] ? new Response('{}', { status: 404 }) : undefined) }).fetch, store });
    const r2 = await hook(on('10'), { fetch: reviewer().fetch, store, actions: [] });
    expect(r2.outcomes).toEqual([{ name: NAMES[0], result: 'paid' }]);
    expect((await store.load()).state.queue).toEqual([]);
  });
});

describe('deadline (M1)', () => {
  test('the hook stops after its deadline; the rest is queued and requested by the next pass', async () => {
    const store = memoryStore();
    const slow = reviewer();
    const f = (async (u: any, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 40));
      return slow.fetch(u, init);
    }) as typeof fetch;
    const logs: string[] = [];
    const res = await hook(on('10'), { fetch: f, store, deadlineMs: 60, logs });
    expect(res.outcomes.filter((o) => o.result === 'deferred').length).toBeGreaterThan(0);
    expect(logs.join('\n')).toMatch(/deadline .*deferred to the next pass/);
    const deferred = res.outcomes.filter((o) => o.result === 'deferred').map((o) => o.name);
    expect((await store.load()).state.queue).toEqual(deferred);
    // next pass, nothing newly published: the queued releases are requested
    const next = reviewer();
    const res2 = await hook(on('10'), { fetch: next.fetch, store, actions: [] });
    expect(res2.outcomes.map((o) => o.name)).toEqual(deferred);
    expect((await store.load()).state.queue).toEqual([]);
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
  // P3: pinned to an earlier block, later transfers are not seen
  const pinned = await client.getBlockNumber();
  await send(bot.address, 'transfer', [PAY_TO, USDC(2)]);
  expect(await spentToday(client, bot.address, { block: pinned })).toBe(USDC(1.5));
  expect(await spentToday(client, bot.address)).toBe(USDC(3.5));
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
    });
    const logs: string[] = [];
    // the hosted bot (mirror/main.ts) passes its KV ledger
    const r = await sync(env, (m) => logs.push(m), { apm: async () => ({ packages: [pkg(2)], skips: [] }), reviewStore: memoryStore() });
    expect(r.txs.length).toBeGreaterThan(0);
    expect(r.reviews?.outcomes.map((o) => o.result)).toEqual(['failed', 'deferred']);
    expect(logs.some((l) => /^review: v1-0-1\.prysm\.dnp\.dappnode\.blossomlabs\.eth: .*failed/.test(l))).toBe(true);
    expect(logs.some((l) => l.startsWith('sync: 1 packages'))).toBe(true);

    // a broken review config is logged and the pass still succeeds
    const bad = (k: string) => (k === 'REVIEW_BUDGET_USDC_PER_DAY' ? 'lots' : env(k));
    const logs2: string[] = [];
    const r2 = await sync(bad, (m) => logs2.push(m), { apm: async () => ({ packages: [pkg(3)], skips: [] }), reviewStore: memoryStore() });
    expect(r2.txs.length).toBeGreaterThan(0);
    expect(logs2.join('\n')).toMatch(/review: off: .*REVIEW_BUDGET_USDC_PER_DAY/);

    // R21: the CLI `sync` (no ledger) never requests reviews, and says so when REVIEW_* is set
    const logs4: string[] = [];
    let asked = 0;
    const r4 = await sync(env, (m) => logs4.push(m), { apm: async () => ({ packages: [pkg(4)], skips: [] }), fetch: (async () => (asked++, new Response('', { status: 500 }))) as any });
    expect(r4.txs.length).toBeGreaterThan(0);
    expect(r4.reviews).toBeUndefined();
    expect(asked).toBe(0);
    expect(logs4.join('\n')).toMatch(/review: not run: only the hosted bot requests reviews/);

    // the bulk import (temporary namespace-admin key) is not the copy bot: no review requests
    const admin = parseAbi(['function setNamespaceAdmin(address account, bool enabled)']);
    await client.waitForTransactionReceipt({ hash: await client.writeContract({ address: controllers.dnp, abi: admin, functionName: 'setNamespaceAdmin', args: [bot.address, true], account: SAFE }) });
    await client.waitForTransactionReceipt({ hash: await client.writeContract({ address: controllers.public, abi: admin, functionName: 'setNamespaceAdmin', args: [bot.address, true], account: SAFE }) });
    const r3 = await sync(env, () => {}, { bulkImport: true, apm: async () => ({ packages: [pkg(5)], skips: [] }), reviewStore: memoryStore() });
    expect(r3.txs.length).toBeGreaterThan(0);
    expect(r3.reviews).toBeUndefined();
    // and with the key still a namespace admin the hosted pass refuses before writing or paying (R18 unchanged)
    await expect(sync(env, () => {}, { apm: async () => ({ packages: [pkg(6)], skips: [] }), reviewStore: memoryStore() })).rejects.toThrow(/is a namespace admin/);
  }, 120_000);
});

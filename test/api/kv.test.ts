import { describe, expect, it } from 'vitest';
import { kvCache, withLease } from '../../api/kv.ts';
import { memoryKv } from './memory-kv.ts';

describe('withLease', () => {
  it('runs fn once when called twice concurrently', async () => {
    const kv = memoryKv();
    let runs = 0;
    const fn = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
      return 'done';
    };
    const [a, b] = await Promise.all([withLease(kv, ['lease', 'x'], 1000, fn), withLease(kv, ['lease', 'x'], 1000, fn)]);
    expect(runs).toBe(1);
    expect([a, b].filter((r) => r.ran)).toHaveLength(1);
  });

  it('skips while a live lease exists and runs again after expiry', async () => {
    const kv = memoryKv();
    await kv.set(['lease', 'y'], 1, { expireIn: 30 });
    expect((await withLease(kv, ['lease', 'y'], 1000, async () => 1)).ran).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    const res = await withLease(kv, ['lease', 'y'], 1000, async () => 7);
    expect(res).toEqual({ ran: true, value: 7 });
  });

  it('does not delete a lease that expired and was retaken by someone else', async () => {
    const kv = memoryKv();
    let inner: Promise<unknown> | undefined;
    const outer = withLease(kv, ['lease', 'r'], 20, async () => {
      await new Promise((r) => setTimeout(r, 40)); // outlives its lease
      inner = withLease(kv, ['lease', 'r'], 1000, async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    await outer; // outer finishes and releases while inner holds the lease
    expect((await kv.get(['lease', 'r'])).value).not.toBeNull();
    await inner;
    expect((await kv.get(['lease', 'r'])).value).toBeNull();
  });

  it('releases the lease after fn finishes or throws', async () => {
    const kv = memoryKv();
    await expect(withLease(kv, ['lease', 'z'], 1000, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await withLease(kv, ['lease', 'z'], 1000, async () => 2)).ran).toBe(true);
  });

  it('renew extends a held lease, fails once the lease is lost, and the lease is still released', async () => {
    const kv = memoryKv();
    const res = await withLease(kv, ['lease', 'n'], 30, async (lease) => {
      await new Promise((r) => setTimeout(r, 20));
      const first = await lease.renew();
      await new Promise((r) => setTimeout(r, 20)); // past the first ttl, inside the renewed one
      const second = await lease.renew();
      await kv.set(['lease', 'n'], 'other');
      const third = await lease.renew();
      await kv.delete(['lease', 'n']);
      return [first, second, third];
    });
    expect(res).toEqual({ ran: true, value: [true, true, false] });
    const again = await withLease(kv, ['lease', 'n'], 1000, async (lease) => lease.renew());
    expect(again).toEqual({ ran: true, value: true });
    expect((await kv.get(['lease', 'n'])).value).toBeNull();
  });
});

describe('memoryKv list', () => {
  it('lists by prefix in key order (numbers numerically)', async () => {
    const kv = memoryKv();
    await kv.set(['v', 'a', 10], 'ten');
    await kv.set(['v', 'a', 2], 'two');
    await kv.set(['v', 'ab', 1], 'other');
    await kv.set(['w', 'a', 1], 'other');
    const out: unknown[] = [];
    for await (const e of kv.list({ prefix: ['v', 'a'] })) out.push([e.key, e.value]);
    expect(out).toEqual([[['v', 'a', 2], 'two'], [['v', 'a', 10], 'ten']]);
  });
});

describe('kvCache', () => {
  it('round-trips JSON and honours ttl', async () => {
    const cache = kvCache(memoryKv());
    expect(await cache.get('a')).toBeNull();
    await cache.set('a', { n: 1 }, 20);
    expect(await cache.get('a')).toEqual({ n: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(await cache.get('a')).toBeNull();
  });
});

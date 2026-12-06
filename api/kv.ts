// KV helpers over the small slice of Deno KV we use. Production passes `await Deno.openKv()`; tests pass an
// in-memory fake. Nothing here touches the Deno global, so it loads under Bun/vitest.

export type KvKey = readonly (string | number)[];

export interface KvLike {
  get<T = unknown>(key: KvKey): Promise<{ value: T | null; versionstamp: string | null }>;
  set(key: KvKey, value: unknown, options?: { expireIn?: number }): Promise<unknown>;
  delete(key: KvKey): Promise<void>;
  /** Entries under `prefix`, in key order. */
  list<T = unknown>(selector: { prefix: KvKey }): AsyncIterable<{ key: readonly unknown[]; value: T; versionstamp: string }>;
  atomic(): {
    check(c: { key: KvKey; versionstamp: string | null }): any;
    set(key: KvKey, value: unknown, options?: { expireIn?: number }): any;
    delete(key: KvKey): any;
    commit(): Promise<{ ok: boolean; versionstamp?: string }>;
  };
}

export type LeaseResult<T> = { ran: false } | { ran: true; value: T };

/** A held lease: `renew()` restarts its ttl if it is still ours, and answers false once it has been lost. */
export type Lease = { renew(): Promise<boolean> };

/**
 * Runs `fn` only if no live lease exists on `key`; the lease expires after `ttlMs` even if the holder dies.
 * The lease is taken with an atomic "key is absent" check, so concurrent callers run `fn` at most once.
 * A long run calls `lease.renew()` before writes that must not come from a run whose lease has expired.
 */
export async function withLease<T>(kv: KvLike, key: KvKey, ttlMs: number, fn: (lease: Lease) => Promise<T>): Promise<LeaseResult<T>> {
  const res = await kv.atomic().check({ key, versionstamp: null }).set(key, 1, { expireIn: ttlMs }).commit();
  if (!res.ok) return { ran: false };
  let held: string | null = res.versionstamp ?? null;
  const lease: Lease = {
    async renew() {
      if (held === null) return false;
      const r = await kv.atomic().check({ key, versionstamp: held }).set(key, 1, { expireIn: ttlMs }).commit();
      held = r.ok ? (r.versionstamp ?? null) : null;
      return r.ok;
    },
  };
  try {
    return { ran: true, value: await fn(lease) };
  } finally {
    // release early, but only if the lease is still ours (same versionstamp): an expired lease may have been retaken
    if (held !== null) await kv.atomic().check({ key, versionstamp: held }).delete(key).commit().catch(() => {});
  }
}

/** JSON get/set with a TTL in milliseconds. */
export function kvCache(kv: KvLike, prefix: string = 'cache') {
  return {
    async get<T>(key: string): Promise<T | null> {
      return (await kv.get<T>([prefix, key])).value;
    },
    async set(key: string, value: unknown, ttlMs: number): Promise<void> {
      await kv.set([prefix, key], value, { expireIn: ttlMs });
    },
  };
}

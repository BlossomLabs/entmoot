// KV helpers over the small slice of Deno KV we use. Production passes `await Deno.openKv()`; tests pass an
// in-memory fake. Nothing here touches the Deno global, so it loads under Bun/vitest.

export type KvKey = readonly (string | number)[];

export interface KvLike {
  get<T = unknown>(key: KvKey): Promise<{ value: T | null; versionstamp: string | null }>;
  set(key: KvKey, value: unknown, options?: { expireIn?: number }): Promise<unknown>;
  delete(key: KvKey): Promise<void>;
  atomic(): {
    check(c: { key: KvKey; versionstamp: string | null }): any;
    set(key: KvKey, value: unknown, options?: { expireIn?: number }): any;
    delete(key: KvKey): any;
    commit(): Promise<{ ok: boolean; versionstamp?: string }>;
  };
}

export type LeaseResult<T> = { ran: false } | { ran: true; value: T };

/**
 * Runs `fn` only if no live lease exists on `key`; the lease expires after `ttlMs` even if the holder dies.
 * The lease is taken with an atomic "key is absent" check, so concurrent callers run `fn` at most once.
 */
export async function withLease<T>(kv: KvLike, key: KvKey, ttlMs: number, fn: () => Promise<T>): Promise<LeaseResult<T>> {
  const res = await kv.atomic().check({ key, versionstamp: null }).set(key, 1, { expireIn: ttlMs }).commit();
  if (!res.ok) return { ran: false };
  try {
    return { ran: true, value: await fn() };
  } finally {
    // release early, but only if the lease is still ours (same versionstamp): an expired lease may have been retaken
    await kv.atomic().check({ key, versionstamp: res.versionstamp ?? null }).delete(key).commit().catch(() => {});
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

// In-memory stand-in for Deno KV: the subset api/kv.ts uses (get, set with expireIn, delete, atomic check+set).
import type { KvLike } from '../../api/kv.ts';

export function memoryKv(): KvLike {
  const store = new Map<string, { value: unknown; expires: number }>();
  const k = (key: readonly unknown[]) => JSON.stringify(key);
  const live = (key: readonly unknown[]) => {
    const e = store.get(k(key));
    if (e && e.expires <= Date.now()) store.delete(k(key));
    return store.get(k(key));
  };
  const put = (key: readonly unknown[], value: unknown, o?: { expireIn?: number }) =>
    store.set(k(key), { value, expires: o?.expireIn ? Date.now() + o.expireIn : Infinity });
  return {
    async get(key) {
      const e = live(key);
      return { key, value: (e?.value ?? null) as any, versionstamp: e ? 'v' : null };
    },
    async set(key, value, o) {
      put(key, value, o);
      return { ok: true };
    },
    async delete(key) {
      store.delete(k(key));
    },
    atomic() {
      const ops: (() => void)[] = [];
      const checkKeys: (readonly unknown[])[] = [];
      const op: any = {
        check(c: { key: readonly unknown[]; versionstamp: string | null }) {
          checkKeys.push(c.key);
          return op;
        },
        set(key: readonly unknown[], value: unknown, o?: { expireIn?: number }) {
          ops.push(() => put(key, value, o));
          return op;
        },
        async commit() {
          // synchronous check-and-apply: only supports "key must be absent" checks
          if (checkKeys.some((key) => live(key))) return { ok: false };
          for (const f of ops) f();
          return { ok: true };
        },
      };
      return op;
    },
  };
}

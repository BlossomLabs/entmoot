// In-memory stand-in for Deno KV: the subset api/kv.ts uses (get, set with expireIn, delete, and atomic
// check + set/delete with real versionstamps).
import type { KvKey, KvLike } from '../../api/kv.ts';

export function memoryKv(): KvLike {
  const store = new Map<string, { value: unknown; expires: number; vs: string }>();
  let counter = 0;
  const k = (key: KvKey) => JSON.stringify(key);
  const live = (key: KvKey) => {
    const e = store.get(k(key));
    if (e && e.expires <= Date.now()) store.delete(k(key));
    return store.get(k(key));
  };
  const put = (key: KvKey, value: unknown, o?: { expireIn?: number }) => {
    const vs = String(++counter).padStart(8, '0');
    store.set(k(key), { value, expires: o?.expireIn ? Date.now() + o.expireIn : Infinity, vs });
    return vs;
  };
  return {
    async get(key) {
      const e = live(key);
      return { value: (e?.value ?? null) as any, versionstamp: e?.vs ?? null };
    },
    async set(key, value, o) {
      return { ok: true, versionstamp: put(key, value, o) };
    },
    async delete(key) {
      store.delete(k(key));
    },
    atomic() {
      const checks: { key: KvKey; versionstamp: string | null }[] = [];
      const ops: (() => string | undefined)[] = [];
      const op: any = {
        check(c: { key: KvKey; versionstamp: string | null }) {
          checks.push(c);
          return op;
        },
        set(key: KvKey, value: unknown, o?: { expireIn?: number }) {
          ops.push(() => put(key, value, o));
          return op;
        },
        delete(key: KvKey) {
          ops.push(() => void store.delete(k(key)));
          return op;
        },
        async commit() {
          if (checks.some((c) => (live(c.key)?.vs ?? null) !== c.versionstamp)) return { ok: false };
          let vs: string | undefined;
          for (const f of ops) vs = f() ?? vs;
          return { ok: true, versionstamp: vs };
        },
      };
      return op;
    },
  };
}

// Where Colibri keeps its light-client state (sync committees, verified headers), namespaced by the
// trusted checkpoint.
//
// Colibri reuses saved state in preference to `trusted_checkpoint`. Under one shared namespace, a new
// build's checkpoint would never replace a stale or broken state. With one namespace per checkpoint,
// each build starts from its own anchor, and old namespaces are dropped.
import { keccak256, type Hex } from 'viem';

/** The synchronous key/value interface Colibri's `register_storage` expects. */
export type ColibriStorage = {
  get(key: string): Uint8Array | null;
  set(key: string, value: Uint8Array): void;
  del(key: string): void;
};

export type StateNamespace = ColibriStorage & { clear(): Promise<void> };

export interface StateStore {
  open(namespace: string): Promise<StateNamespace>;
}

const PREFIX = 'colibri-';
/** The cache Colibri uses by default in the browser; never ours. */
const COLIBRI_DEFAULT_CACHE = 'colibri-storage';

export function stateNamespace(checkpoint: Hex): string {
  return PREFIX + keccak256(checkpoint.toLowerCase() as Hex).slice(2, 18);
}

/** In-process state only: nothing written to disk (Node/Bun would otherwise write to the cwd). */
export function memoryStateStore(): StateStore {
  const spaces = new Map<string, Map<string, Uint8Array>>();
  return {
    async open(namespace) {
      let m = spaces.get(namespace);
      if (!m) spaces.set(namespace, (m = new Map()));
      const mem = m;
      return {
        get: (k) => mem.get(k) ?? null,
        set: (k, v) => void mem.set(k, new Uint8Array(v)),
        del: (k) => void mem.delete(k),
        clear: async () => mem.clear(),
      };
    },
  };
}

// Colibri's keys are alphanumeric and underscore, so they can go into a URL as they are.
const URL_PREFIX = 'http://colibri.state/';

/**
 * Browser state in the Cache API, one cache per namespace. Colibri's storage interface is synchronous,
 * so the namespace is loaded into memory on open and writes go to the cache in the background.
 * Opening a namespace deletes the other `colibri-*` caches, Colibri's own default cache included.
 */
export function cacheStateStore(caches: CacheStorage): StateStore {
  return {
    async open(namespace) {
      for (const name of await caches.keys())
        if (name !== namespace && (name.startsWith(PREFIX) || name === COLIBRI_DEFAULT_CACHE)) await caches.delete(name);
      const cache = await caches.open(namespace);
      const mem = new Map<string, Uint8Array>();
      await Promise.all(
        (await cache.keys()).map(async (req) => {
          const res = await cache.match(req);
          if (res) mem.set(req.url.slice(URL_PREFIX.length), new Uint8Array(await res.arrayBuffer()));
        }),
      );
      // Writes run in the background; clear() waits for them so none lands after it.
      // A failed write only costs a slower cold start next time.
      const pending = new Set<Promise<unknown>>();
      const track = (p: Promise<unknown>) => {
        const settled = p.catch(() => {}).finally(() => pending.delete(settled));
        pending.add(settled);
      };
      return {
        get: (k) => mem.get(k) ?? null,
        set: (k, v) => {
          const copy = new Uint8Array(v);
          mem.set(k, copy);
          track(cache.put(URL_PREFIX + k, new Response(copy)));
        },
        del: (k) => {
          mem.delete(k);
          track(cache.delete(URL_PREFIX + k));
        },
        clear: async () => {
          mem.clear();
          while (pending.size) await Promise.all([...pending]);
          await Promise.all((await cache.keys()).map((req) => cache.delete(req)));
        },
      };
    },
  };
}

/** Cache API where there is one (browsers, Deno), otherwise memory. */
export function defaultStateStore(): StateStore {
  const caches = (globalThis as { caches?: CacheStorage }).caches;
  return caches ? cacheStateStore(caches) : memoryStateStore();
}

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cacheStateStore, stateNamespace } from './colibri-state';

// Minimal in-memory CacheStorage: enough of the Cache API for the store.
function fakeCaches(putGate?: Promise<void>) {
  const all = new Map<string, Map<string, Uint8Array>>();
  const cacheFor = (name: string) => {
    const m = all.get(name)!;
    return {
      async keys() {
        return [...m.keys()].map((u) => new Request(u));
      },
      async match(r: RequestInfo) {
        const v = m.get(typeof r === 'string' ? r : r.url);
        return v ? new Response(v as BodyInit) : undefined;
      },
      async put(r: RequestInfo, res: Response) {
        if (putGate) await putGate;
        m.set(typeof r === 'string' ? r : r.url, new Uint8Array(await res.arrayBuffer()));
      },
      async delete(r: RequestInfo) {
        return m.delete(typeof r === 'string' ? r : r.url);
      },
    };
  };
  const caches = {
    async open(name: string) {
      if (!all.has(name)) all.set(name, new Map());
      return cacheFor(name);
    },
    async keys() {
      return [...all.keys()];
    },
    async delete(name: string) {
      return all.delete(name);
    },
  };
  return { caches: caches as unknown as CacheStorage, all };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('cacheStateStore', () => {
  const ns = stateNamespace(('0x' + 'ab'.repeat(32)) as `0x${string}`);

  it('persists state per namespace across opens', async () => {
    const { caches } = fakeCaches();
    const s = await cacheStateStore(caches).open(ns);
    s.set('states_1', new Uint8Array([1, 2]));
    await flush();
    const again = await cacheStateStore(caches).open(ns);
    expect(again.get('states_1')).toEqual(new Uint8Array([1, 2]));
    again.del('states_1');
    await flush();
    expect((await cacheStateStore(caches).open(ns)).get('states_1')).toBeNull();
  });

  it('drops state saved under other checkpoints and Colibri\'s default cache', async () => {
    const { caches, all } = fakeCaches();
    (await cacheStateStore(caches).open('colibri-old')).set('states_1', new Uint8Array([9]));
    await caches.open('colibri-storage');
    await caches.open('unrelated');
    await flush();
    await cacheStateStore(caches).open(ns);
    expect([...all.keys()].sort()).toEqual([ns, 'unrelated'].sort());
  });

  it('clear() empties the namespace', async () => {
    const { caches } = fakeCaches();
    const s = await cacheStateStore(caches).open(ns);
    s.set('states_1', new Uint8Array([1]));
    s.set('sync_1_2', new Uint8Array([2]));
    await flush();
    await s.clear();
    expect(s.get('states_1')).toBeNull();
    expect((await cacheStateStore(caches).open(ns)).get('sync_1_2')).toBeNull();
  });
});

describe('cacheStateStore.clear (M3)', () => {
  it('waits for writes still in flight, so nothing survives the clear', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { caches } = fakeCaches(gate);
    const ns = 'colibri-0123456789abcdef';
    const s = await cacheStateStore(caches).open(ns);
    s.set('states_1', new Uint8Array([1]));
    let cleared = false;
    const done = s.clear().then(() => (cleared = true));
    await flush();
    expect(cleared).toBe(false);
    release();
    await done;
    await flush();
    expect((await cacheStateStore(caches).open(ns)).get('states_1')).toBeNull();
  });
});

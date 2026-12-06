// Colibri's light-client state on disk for the CLI: one directory per checkpoint namespace (see
// app/lib/colibri-state.ts) under the cache directory, one file per key. Opening a namespace removes the other
// `colibri-*` directories, so a new checkpoint never reuses an old build's state.
//
// Colibri's storage interface is synchronous, so this uses synchronous fs calls. Its keys are alphanumeric
// and underscore; any other key is ignored (never turned into a path).
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { StateNamespace, StateStore } from '../../app/lib/colibri-state.ts';

const SAFE_KEY = /^[A-Za-z0-9_]{1,200}$/;
const NAMESPACE = /^colibri-[A-Za-z0-9_-]{1,64}$/;

/** `$XDG_CACHE_HOME/entmoot`, else `~/.cache/entmoot`. */
export function defaultCacheDir(env: Record<string, string | undefined> = process.env): string {
  const xdg = env.XDG_CACHE_HOME;
  return join(xdg && xdg.startsWith('/') ? xdg : join(homedir(), '.cache'), 'entmoot');
}

export function fileStateStore(dir: string): StateStore {
  return {
    async open(namespace) {
      if (!NAMESPACE.test(namespace)) throw new Error('fileStateStore: unexpected namespace');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(dir)) if (name !== namespace && name.startsWith('colibri-')) rmSync(join(dir, name), { recursive: true, force: true });
      const space = join(dir, namespace);
      mkdirSync(space, { recursive: true, mode: 0o700 });
      const ns: StateNamespace = {
        get(key) {
          if (!SAFE_KEY.test(key)) return null;
          try {
            return new Uint8Array(readFileSync(join(space, key)));
          } catch {
            return null;
          }
        },
        set(key, value) {
          if (!SAFE_KEY.test(key)) return;
          // write then rename, so a crash never leaves a half-written state file
          const tmp = join(space, `.${key}.${process.pid}.tmp`);
          try {
            writeFileSync(tmp, value, { mode: 0o600 });
            renameSync(tmp, join(space, key));
          } catch {
            // a failed write only costs a slower start next time
            rmSync(tmp, { force: true });
          }
        },
        del(key) {
          if (SAFE_KEY.test(key)) rmSync(join(space, key), { force: true });
        },
        async clear() {
          for (const name of readdirSync(space)) rmSync(join(space, name), { force: true, recursive: true });
        },
      };
      return ns;
    },
  };
}

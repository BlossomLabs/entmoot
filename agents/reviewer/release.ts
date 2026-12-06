import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { parse as parseYaml } from 'yaml';

export type Platform = `${string}/${string}`;

/** An image archive shipped in the release; `platform` is read from the file name (`..._linux-amd64.tar.xz`). */
export type ImageArchive = { name: string; path: string; platform?: Platform };

export type Release = {
  dir: string;
  manifest: Record<string, any>;
  compose: { raw: string; services: Record<string, any>; volumes?: unknown };
  wizard?: Record<string, any>;
  /** Relative paths (forward slashes) of every regular file in the release directory. */
  files: string[];
  archives: ImageArchive[];
  /**
   * Lower-cased entries of the manifest `warnings` (each array item, or each sentence of a string), the one place a
   * release may disclose risks. A disclosure must be self-contained within one entry.
   */
  disclosure: string[];
  /**
   * Shipped env files deploy-time compose may load: every file named `.env` or `*.env` (any directory) and every
   * shipped file a service names in `env_file` (path-normalised). The checks interpolate as if variables were unset,
   * so these are reported separately.
   */
  envFiles: string[];
  /**
   * `env_file` references that are not exactly a shipped, normalised relative path, so what they load was not
   * checked: built from a variable (`$X`, `${X}`), in a home directory (`~`), outside the release (absolute or `..`),
   * or naming a file the release does not ship.
   */
  envFileUnchecked: { ref: string; reason: 'variable' | 'home' | 'outside' | 'missing' }[];
};

export const MANIFEST_FILE = 'dappnode_package.json';
export const COMPOSE_FILE = 'docker-compose.yml';
export const WIZARD_FILE = 'setup-wizard.json';

const ARCHIVE_EXT = /\.(tar|tar\.xz|txz|tar\.gz|tgz)$/i;
const PLATFORM = /linux[-_/](amd64|arm64|arm|386)/i;
const MAX_FILES = 5000;
const MAX_JSON_BYTES = 5 * 1024 * 1024;

/** Walks `dir` without following symlinks; returns relative regular-file paths. */
export async function walkFiles(dir: string, max = MAX_FILES, prefix = '', out: string[] = [], signal?: AbortSignal): Promise<string[]> {
  for (const e of await readdir(join(dir, prefix), { withFileTypes: true })) {
    signal?.throwIfAborted();
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) await walkFiles(dir, max, rel, out, signal);
    else if (e.isFile()) out.push(rel);
    if (out.length > max) throw new Error(`more than ${max} files`);
  }
  return out;
}

async function readText(path: string, required: boolean): Promise<string | undefined> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > MAX_JSON_BYTES) throw new Error(`${path} is not a regular file under ${MAX_JSON_BYTES} bytes`);
    return await readFile(path, 'utf8');
  } catch (e: any) {
    if (!required && e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

const leaves = (v: unknown, depth = 0): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' && depth < 10 ? Object.values(v).flatMap((x) => leaves(x, depth + 1)) : [];
const sentences = (s: string): string[] => s.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);

/** Relative paths named by `env_file` (string, list of strings or `{ path }`) across services. */
function envFileRefs(services: Record<string, any>): string[] {
  const out: string[] = [];
  for (const svc of Object.values(services)) {
    const v = svc?.env_file;
    for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) {
      const p = typeof x === 'string' ? x : typeof x?.path === 'string' ? x.path : undefined;
      if (p) out.push(p);
    }
  }
  return out;
}

/** Parses a release directory. Never executes or follows anything inside it. */
export async function loadRelease(dir: string): Promise<Release> {
  const manifest = JSON.parse((await readText(join(dir, MANIFEST_FILE), true))!);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`${MANIFEST_FILE} is not an object`);
  const raw = (await readText(join(dir, COMPOSE_FILE), true))!;
  const doc = parseYaml(raw, { merge: true });
  const services = doc?.services;
  if (!services || typeof services !== 'object') throw new Error(`${COMPOSE_FILE} has no services`);
  const wizardText = await readText(join(dir, WIZARD_FILE), false);
  const files = (await walkFiles(dir)).sort();
  const archives = files
    .filter((f) => !f.includes('/') && ARCHIVE_EXT.test(f))
    .map((name): ImageArchive => {
      const m = PLATFORM.exec(name);
      return { name, path: join(dir, name), platform: m ? (`linux/${m[1].toLowerCase()}` as Platform) : undefined };
    });
  const shipped = new Set(files);
  const envFileUnchecked: Release['envFileUnchecked'] = [];
  const referenced: string[] = [];
  for (const ref of new Set(envFileRefs(services))) {
    const n = posix.normalize(ref.replace(/\\/g, '/'));
    if (ref.includes('$')) envFileUnchecked.push({ ref, reason: 'variable' });
    else if (ref.startsWith('~')) envFileUnchecked.push({ ref, reason: 'home' });
    else if (posix.isAbsolute(n) || n === '..' || n.startsWith('../')) envFileUnchecked.push({ ref: n, reason: 'outside' });
    else if (!shipped.has(n)) envFileUnchecked.push({ ref: n, reason: 'missing' });
    else referenced.push(n);
  }
  const named = files.filter((f) => /(^|\/)[^/]*\.env$/.test(f));
  const envFiles = [...new Set([...named, ...referenced])].sort();
  const disclosure = leaves(manifest.warnings).flatMap(sentences).map((x) => x.toLowerCase());
  return {
    dir,
    manifest,
    compose: { raw, services, volumes: doc.volumes },
    wizard: wizardText === undefined ? undefined : JSON.parse(wizardText),
    files,
    archives,
    disclosure,
    envFiles,
    envFileUnchecked,
  };
}

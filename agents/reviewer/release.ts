import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

export type Platform = `${string}/${string}`;

/** An image archive shipped in the release; `platform` is read from the file name (`..._linux-amd64.tar.xz`). */
export type ImageArchive = { name: string; path: string; platform?: Platform };

export type Release = {
  dir: string;
  manifest: Record<string, any>;
  compose: { raw: string; services: Record<string, any> };
  wizard?: Record<string, any>;
  /** Relative paths (forward slashes) of every regular file in the release directory. */
  files: string[];
  archives: ImageArchive[];
  /** Lower-cased text the manifest uses to disclose risks: warnings, descriptions and disclaimer. */
  disclosure: string;
};

export const MANIFEST_FILE = 'dappnode_package.json';
export const COMPOSE_FILE = 'docker-compose.yml';
export const WIZARD_FILE = 'setup-wizard.json';

const ARCHIVE_EXT = /\.(tar|tar\.xz|txz|tar\.gz|tgz)$/i;
const PLATFORM = /linux[-_/](amd64|arm64|arm|386)/i;
const MAX_FILES = 5000;
const MAX_JSON_BYTES = 5 * 1024 * 1024;

/** Walks `dir` without following symlinks; returns relative regular-file paths. */
export async function walkFiles(dir: string, prefix = '', out: string[] = []): Promise<string[]> {
  for (const e of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) await walkFiles(dir, rel, out);
    else if (e.isFile()) out.push(rel);
    if (out.length > MAX_FILES) throw new Error(`release has more than ${MAX_FILES} files`);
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

const textOf = (v: unknown): string =>
  typeof v === 'string' ? v : v && typeof v === 'object' ? Object.values(v).map(textOf).join('\n') : '';

/** Parses a release directory. Never executes or follows anything inside it. */
export async function loadRelease(dir: string): Promise<Release> {
  const manifest = JSON.parse((await readText(join(dir, MANIFEST_FILE), true))!);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`${MANIFEST_FILE} is not an object`);
  const raw = (await readText(join(dir, COMPOSE_FILE), true))!;
  const doc = parseYaml(raw);
  const services = doc?.services;
  if (!services || typeof services !== 'object') throw new Error(`${COMPOSE_FILE} has no services`);
  const wizardText = await readText(join(dir, WIZARD_FILE), false);
  const disclaimer = (await readText(join(dir, 'disclaimer.md'), false)) ?? '';
  const files = (await walkFiles(dir)).sort();
  const archives = files
    .filter((f) => !f.includes('/') && ARCHIVE_EXT.test(f))
    .map((name): ImageArchive => {
      const m = PLATFORM.exec(name);
      return { name, path: join(dir, name), platform: m ? (`linux/${m[1].toLowerCase()}` as Platform) : undefined };
    });
  const disclosure = [manifest.warnings, manifest.description, manifest.shortDescription, disclaimer].map(textOf).join('\n').toLowerCase();
  return {
    dir,
    manifest,
    compose: { raw, services },
    wizard: wizardText === undefined ? undefined : JSON.parse(wizardText),
    files,
    archives,
    disclosure,
  };
}

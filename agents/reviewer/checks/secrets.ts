import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageArchive, Release } from '../release.ts';
import { walkFiles } from '../release.ts';
import {
  Budget,
  BudgetError,
  DEFAULT_MAX_UNPACKED_BYTES,
  type Decompress,
  decompressXzWithBinary,
  gunzipTo,
  sniff,
  toPlainTar,
  unpackTar,
} from './archive.ts';
import type { Finding } from './report.ts';

export type SecretOptions = {
  /** Cap on bytes unpacked per archive. Default 2 GiB. */
  maxUnpackedBytes?: number;
  /** Decompresses `.tar.xz`; defaults to the `xz` binary. */
  decompressXz?: Decompress;
};

const MAX_SCAN_FILE = 2 * 1024 * 1024;
const MAX_LINE = 4000;

type Rule = { title: string; severity: Finding['severity']; re: RegExp };
const KEY_NAME = String.raw`(?:priv(?:ate)?[_\-. ]?key|secret[_\-. ]?key|signing[_\-. ]?key|keystore|secret|seed)[\w.\-]*`;
const RULES: Rule[] = [
  { title: 'Private key (PEM)', severity: 'critical', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { title: 'Private key (hex)', severity: 'critical', re: new RegExp(String.raw`${KEY_NAME}["']?\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])`, 'i') },
  { title: 'Mnemonic phrase', severity: 'critical', re: /(?:mnemonic|seed[_ -]?phrase)["']?\s*[:=]\s*["']?(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}/i },
  {
    title: 'API token',
    severity: 'high',
    re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{35})\b|dkey=[A-Za-z0-9_-]{20,}/,
  },
];

/** Scans text for secrets. Findings name the file and line only: the secret itself is never echoed. */
async function scanFile(path: string, label: string, out: Finding[], seen: Set<string>): Promise<void> {
  const st = await stat(path);
  if (!st.isFile() || st.size > MAX_SCAN_FILE) return;
  const buf = await readFile(path);
  if (buf.subarray(0, 8000).includes(0)) return; // binary
  const lines = buf.toString('utf8').split('\n');
  lines.forEach((line, i) => {
    const l = line.slice(0, MAX_LINE);
    for (const rule of RULES) {
      const key = `${label}\0${rule.title}`;
      if (seen.has(key) || !rule.re.test(l)) continue;
      seen.add(key);
      out.push({ check: 'secrets', severity: rule.severity, title: rule.title, detail: `Found at line ${i + 1} (value not shown).`, file: label });
    }
  });
}

async function scanTree(dir: string, label: string, out: Finding[], seen: Set<string>): Promise<void> {
  for (const f of await walkFiles(dir)) await scanFile(join(dir, f), `${label}${f}`, out, seen);
}

const info = (a: ImageArchive, why: string): Finding => ({ check: 'secrets', severity: 'info', title: 'Unscannable archive', detail: `${a.name} was not scanned for secrets: ${why}`, file: a.name });

/** Unpacks a docker-save archive (and its layer tars) into `work` and scans every file. */
async function scanArchive(a: ImageArchive, work: string, o: Required<SecretOptions>, out: Finding[], seen: Set<string>): Promise<void> {
  const decompressBudget = new Budget(o.maxUnpackedBytes);
  const budget = new Budget(o.maxUnpackedBytes);
  const outer = join(work, 'outer');
  const plain = await toPlainTar(a.path, join(work, 'plain.tar'), decompressBudget, o.decompressXz);
  const escapes = await unpackTar(plain, outer, budget);
  if (escapes.length) {
    const shown = escapes.slice(0, 5).map((e) => JSON.stringify(e.slice(0, 120))).join(', ');
    out.push({ check: 'secrets', severity: 'high', title: 'Archive entry escapes extraction directory', detail: `${a.name} has ${escapes.length} entries with paths outside the archive root, e.g. ${shown}. They were not unpacked.`, file: a.name });
  }
  let n = 0;
  for (const f of await walkFiles(outer)) {
    const p = join(outer, f);
    const kind = await sniff(p);
    if (kind === 'other') {
      await scanFile(p, `${a.name}!/${f}`, out, seen);
      continue;
    }
    // A layer: unpack it (gunzip first when compressed) and scan its files. One level only.
    const layerTar = kind === 'gzip' ? join(work, `layer-${n}.tar`) : p;
    if (kind === 'gzip') {
      await gunzipTo(p, layerTar, decompressBudget);
      if ((await sniff(layerTar)) !== 'tar') {
        await scanFile(layerTar, `${a.name}!/${f}`, out, seen);
        continue;
      }
    }
    const dest = join(work, `layer-${n++}`);
    const layerEscapes = await unpackTar(layerTar, dest, budget);
    if (layerEscapes.length) out.push({ check: 'secrets', severity: 'high', title: 'Archive entry escapes extraction directory', detail: `Layer ${f} of ${a.name} has ${layerEscapes.length} entries with paths outside the layer root. They were not unpacked.`, file: `${a.name}!/${f}` });
    await scanTree(dest, `${a.name}!/${f}!/`, out, seen);
  }
}

/** Secrets in the release's files and in the unpacked image layers. */
export async function checkSecrets(r: Release, opts: SecretOptions = {}): Promise<Finding[]> {
  const o = { maxUnpackedBytes: opts.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES, decompressXz: opts.decompressXz ?? decompressXzWithBinary };
  const out: Finding[] = [];
  const seen = new Set<string>();
  const archiveNames = new Set(r.archives.map((a) => a.name));
  for (const f of r.files) if (!archiveNames.has(f)) await scanFile(join(r.dir, f), f, out, seen);
  for (const a of r.archives) {
    const work = await mkdtemp(join(tmpdir(), 'review-unpack-'));
    try {
      await scanArchive(a, work, o, out, seen);
    } catch (e: any) {
      out.push(e instanceof BudgetError ? { check: 'secrets', severity: 'medium', title: 'Archive too large to scan', detail: `${a.name}: ${e.message}. It was not fully scanned.`, file: a.name } : info(a, String(e?.message ?? e).slice(0, 200)));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return out;
}

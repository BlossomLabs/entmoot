import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageArchive, Release } from '../release.ts';
import { walkFiles } from '../release.ts';
import {
  Budget,
  BudgetError,
  DEFAULT_MAX_UNPACKED_BYTES,
  MAX_UNPACKED_FILES,
  type Decompress,
  decompressXzWithBinary,
  gunzipTo,
  sniff,
  toPlainTar,
  unpackTar,
  type UnpackResult,
} from './archive.ts';
import type { Finding } from './report.ts';

export type SecretOptions = {
  /** Cap on bytes unpacked per archive. Default 2 GiB. */
  maxUnpackedBytes?: number;
  /** Decompresses `.tar.xz`; defaults to the `xz` binary. */
  decompressXz?: Decompress;
  /** Files longer than this are only scanned up to it, with a medium finding. Default 512 MiB. */
  maxScanFileBytes?: number;
};

const WINDOW = 4 * 1024 * 1024;
/** Overlap between windows: line secrets and PEM keys up to ~6 KB (8192-bit RSA) at a window edge fit inside it. */
const OVERLAP = 8 * 1024;
const DEFAULT_MAX_SCAN_FILE_BYTES = 512 * 1024 * 1024;

function countNewlines(s: string, end: number): number {
  let n = 0;
  for (let i = s.indexOf('\n'); i !== -1 && i < end; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

/** Line rules. `binary`: also applied to binary files (decoded as latin1), where keys can be embedded. */
type Rule = { title: string; severity: Finding['severity']; re: RegExp; binary?: boolean };
const KEY_NAME = String.raw`(?:priv(?:ate)?[_\-. ]?key|secret[_\-. ]?key|signing[_\-. ]?key|keystore|secret|seed)[\w.\-]{0,40}`;
const RULES: Rule[] = [
  { title: 'Private key (hex)', severity: 'critical', binary: true, re: new RegExp(String.raw`${KEY_NAME}["']?\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])`, 'i') },
  { title: 'Mnemonic phrase', severity: 'critical', re: /(?:mnemonic|seed[_ -]?phrase)["']?\s*[:=]\s*["']?(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}/i },
  {
    title: 'API token',
    severity: 'high',
    re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{35})\b|dkey=[A-Za-z0-9_-]{20,}/,
  },
];

/** A line break inside a PEM block: real (`\n`, `\r\n`), JSON/env-escaped (`\n`, `\r\n` as text), or flattened to a space/tab. */
const PEM_NL = String.raw`(?:\r?\n|(?:\\r)?\\n|[ \t])`;
/** A newline only (header lines with free-text values must end at one). */
const PEM_HNL = String.raw`(?:\r?\n|(?:\\r)?\\n)`;
/** A base64 character; `\/` is JSON's optional escape of `/`. */
const PEM_B64 = String.raw`(?:[A-Za-z0-9+/=]|\\/)`;
/** RFC 1421 / armor header lines (`Proc-Type: 4,ENCRYPTED`, `DEK-Info: ...`, `Version: ...`): free text up to a newline, or a token after a space. */
const PEM_HEADER = String.raw`(?:${PEM_HNL}[ \t]{0,8}[A-Za-z][A-Za-z-]{0,31}:[^\r\n\\]{0,200}|[ \t]{1,8}[A-Za-z][A-Za-z-]{0,31}:[ \t]{0,8}[A-Za-z0-9,._+/=-]{1,200})`;
/** Longest body (base64 characters) matched; a 8192-bit RSA key is ~6.4 KB. */
const PEM_MAX_BODY = 12_000;
/**
 * A complete PEM private key: BEGIN line, optional header lines, at least 64 base64 characters and the END line with
 * the same label. A header constant alone (TLS libraries carry them) is not a key. Every repetition is bounded and the
 * pieces are disjoint (a header needs `:`, the body cannot contain `:` or `-`), so matching stays linear.
 */
const PEM_KEY = new RegExp(
  String.raw`-----BEGIN ((?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?)-----${PEM_HEADER}{0,8}${PEM_NL}{1,8}(?:${PEM_B64}${PEM_NL}{0,4}){64,${PEM_MAX_BODY}}-----END \1-----`,
);

/** ELF, Mach-O (thin and fat) or PE: programs and libraries, which often embed self-test keys. */
async function isExecutable(fh: Awaited<ReturnType<typeof open>>, size: number): Promise<boolean> {
  const head = Buffer.alloc(Math.min(64, size));
  await fh.read(head, 0, head.length, 0);
  if (head.length < 4) return false;
  const magic = head.readUInt32BE(0);
  if (magic === 0x7f454c46) return true; // \x7fELF
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic)) return true; // Mach-O (also fat)
  if (head[0] !== 0x4d || head[1] !== 0x5a || head.length < 64) return false; // MZ
  const pe = head.readUInt32LE(0x3c);
  if (pe + 4 > size) return false;
  const sig = Buffer.alloc(4);
  await fh.read(sig, 0, 4, pe);
  return sig.equals(Buffer.from('PE\0\0', 'latin1'));
}

/**
 * Scans text for secrets in overlapping windows, so big files and long lines are covered. Findings name the file
 * and line only: the secret itself is never echoed. A file longer than `maxBytes` is scanned up to that limit and
 * reported as partially scanned.
 */
async function scanFile(path: string, label: string, out: Finding[], seen: Set<string>, maxBytes: number): Promise<void> {
  const st = await stat(path);
  if (!st.isFile()) return;
  const limit = Math.min(st.size, maxBytes);
  const fh = await open(path, 'r');
  try {
    let binary = false;
    let executable = false;
    let line = 1; // number of the first line of the current window
    const add = (title: string, severity: Finding['severity'], detail: string) => {
      const key = `${label}\0${title}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ check: 'secrets', severity, title, detail, file: label });
    };
    for (let pos = 0; pos < limit; pos += WINDOW) {
      const len = Math.min(WINDOW + OVERLAP, limit - pos);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      const data = buf.subarray(0, bytesRead);
      if (pos === 0) {
        binary = data.subarray(0, 8000).includes(0);
        executable = await isExecutable(fh, st.size);
      }
      const text = data.toString(binary ? 'latin1' : 'utf8');
      // Keys span lines, so the PEM rule runs on the whole window (the overlap covers keys at window edges).
      const pem = PEM_KEY.exec(text);
      if (pem) {
        const at = line + countNewlines(text, pem.index);
        if (executable) add('Private key (PEM) in executable', 'info', `A complete private key is embedded in this executable at line ${at} (value not shown). Libraries often ship self-test keys; check it is not used by this package.`);
        else add('Private key (PEM)', 'critical', `Found at line ${at} (value not shown).`);
      }
      text.split('\n').forEach((l, i) => {
        for (const rule of RULES) {
          if (binary && !rule.binary) continue;
          if (!seen.has(`${label}\0${rule.title}`) && rule.re.test(l)) add(rule.title, rule.severity, `Found at line ${line + i} (value not shown).`);
        }
      });
      line += data.subarray(0, Math.min(WINDOW, bytesRead)).reduce((n, c) => n + (c === 10 ? 1 : 0), 0);
    }
  } finally {
    await fh.close();
  }
  if (st.size > limit) out.push({ check: 'secrets', severity: 'medium', title: 'File partially scanned', detail: `${label} is ${st.size} bytes; only the first ${limit} were scanned.`, file: label });
}

async function scanTree(dir: string, label: string, out: Finding[], seen: Set<string>, maxBytes: number): Promise<void> {
  for (const f of await walkFiles(dir, MAX_UNPACKED_FILES)) await scanFile(join(dir, f), `${label}${f}`, out, seen, maxBytes);
}

/** Fail closed: an archive that could not be scanned is a problem, not a pass. */
const unscannable = (a: ImageArchive, why: string, file = a.name): Finding => ({ check: 'secrets', severity: 'medium', title: 'Unscannable archive', detail: `${file} was not scanned for secrets: ${why}`, file });

/** Unpacks a docker-save archive (and its layer tars) into `work` and scans every file. */
async function scanArchive(a: ImageArchive, work: string, o: Required<SecretOptions>, out: Finding[], seen: Set<string>): Promise<void> {
  const decompressBudget = new Budget(o.maxUnpackedBytes);
  const budget = new Budget(o.maxUnpackedBytes);
  const outer = join(work, 'outer');
  const plain = await toPlainTar(a.path, join(work, 'plain.tar'), decompressBudget, o.decompressXz);
  reportUnpack(a, a.name, await unpackTar(plain, outer, budget), out);
  let n = 0;
  for (const f of await walkFiles(outer, MAX_UNPACKED_FILES)) {
    const p = join(outer, f);
    const label = `${a.name}!/${f}`;
    const kind = await sniff(p);
    if (kind === 'other') {
      await scanFile(p, label, out, seen, o.maxScanFileBytes);
      continue;
    }
    if (kind === 'unsupported') {
      out.push(unscannable(a, 'it contains a layer or blob in a compression format this tool cannot open (zstd, xz or bzip2).', label));
      continue;
    }
    // A layer: unpack it (gunzip first when compressed) and scan its files. One level only.
    const layerTar = kind === 'gzip' ? join(work, `layer-${n}.tar`) : p;
    if (kind === 'gzip') {
      await gunzipTo(p, layerTar, decompressBudget);
      const inner = await sniff(layerTar);
      if (inner === 'unsupported') {
        out.push(unscannable(a, 'a gzip blob wraps a format this tool cannot open.', label));
        continue;
      }
      if (inner !== 'tar') {
        await scanFile(layerTar, label, out, seen, o.maxScanFileBytes);
        continue;
      }
    }
    const dest = join(work, `layer-${n++}`);
    reportUnpack(a, label, await unpackTar(layerTar, dest, budget), out);
    await scanTree(dest, `${label}!/`, out, seen, o.maxScanFileBytes);
  }
}

function reportUnpack(a: ImageArchive, label: string, r: UnpackResult, out: Finding[]): void {
  const show = (xs: string[]) => xs.slice(0, 5).map((e) => JSON.stringify(e.slice(0, 120))).join(', ');
  if (r.escapes.length) out.push({ check: 'secrets', severity: 'high', title: 'Archive entry escapes extraction directory', detail: `${label} has ${r.escapes.length} entries with paths outside the archive root, e.g. ${show(r.escapes)}. They were not unpacked.`, file: label });
  if (r.conflicts.length) out.push(unscannable(a, `${r.conflicts.length} entries conflict with other entries (file against directory), e.g. ${show(r.conflicts)}. They were not unpacked.`, label));
}

/** Secrets in the release's files and in the unpacked image layers. */
export async function checkSecrets(r: Release, opts: SecretOptions = {}): Promise<Finding[]> {
  const o = { maxUnpackedBytes: opts.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES, decompressXz: opts.decompressXz ?? decompressXzWithBinary, maxScanFileBytes: opts.maxScanFileBytes ?? DEFAULT_MAX_SCAN_FILE_BYTES };
  const out: Finding[] = [];
  const seen = new Set<string>();
  const archiveNames = new Set(r.archives.map((a) => a.name));
  for (const f of r.files) if (!archiveNames.has(f)) await scanFile(join(r.dir, f), f, out, seen, o.maxScanFileBytes);
  for (const a of r.archives) {
    const work = await mkdtemp(join(tmpdir(), 'review-unpack-'));
    try {
      await scanArchive(a, work, o, out, seen);
    } catch (e: any) {
      out.push(e instanceof BudgetError ? { check: 'secrets', severity: 'medium', title: 'Archive too large to scan', detail: `${a.name}: ${e.message}. It was not fully scanned.`, file: a.name } : unscannable(a, String(e?.message ?? e).slice(0, 200)));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return out;
}

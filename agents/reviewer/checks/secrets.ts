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
import { dataSections, programPath, type Range } from './executable.ts';
import type { Finding } from './report.ts';

export type SecretOptions = {
  /** Cap on bytes unpacked per archive. Default 2 GiB. */
  maxUnpackedBytes?: number;
  /** Decompresses `.tar.xz`; defaults to the `xz` binary. */
  decompressXz?: Decompress;
  /** Files longer than this are only scanned up to it, with a medium finding. Default 512 MiB. */
  maxScanFileBytes?: number;
  /** Stops the scan (rejecting with the signal's reason) when aborted: checked per file and per 4 MiB window. */
  signal?: AbortSignal;
};

type ScanOptions = Required<Omit<SecretOptions, 'signal'>> & Pick<SecretOptions, 'signal'>;

const WINDOW = 4 * 1024 * 1024;
/** Overlap between windows: line secrets and the longest PEM block recognised (PEM_MAX_SPAN) fit inside it. */
const OVERLAP = 16 * 1024;
const DEFAULT_MAX_SCAN_FILE_BYTES = 512 * 1024 * 1024;

/** Line numbers of increasing offsets in one text, counted incrementally (linear over all calls). */
function lineCounter(s: string, first: number): (offset: number) => number {
  let at = 0;
  let line = first;
  return (offset) => {
    for (let i = s.indexOf('\n', at); i !== -1 && i < offset; i = s.indexOf('\n', i + 1)) {
      line++;
      at = i + 1;
    }
    return line;
  };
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

/** BEGIN line of a PEM private key; the label must come back in the END line. */
const PEM_BEGIN = /-----BEGIN ((?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?)-----/g;
/** Longest PEM block (BEGIN to END, indentation included) recognised: the window overlap (16 KiB), so a key at a window edge is always whole in some window. An 8192-bit RSA key is ~6.5 KB. */
const PEM_MAX_SPAN = OVERLAP;
/** A line break inside a PEM block: real, or JSON/env-escaped (`\n`, `\r\n` as text). */
const PEM_LINE_BREAK = /\r?\n|(?:\\r)?\\n/;
/** RFC 1421 / armor header (`Proc-Type:`, `DEK-Info:`, `Version:`, `Comment:`). */
const PEM_HEADER = /^[A-Za-z][A-Za-z-]{0,31}:/;
/** Body text: base64, JSON's `\/`, spaces and tabs. Single-character alternatives: linear. */
const PEM_BODY = /^(?:[A-Za-z0-9+/=\t ]|\\\/)*$/;
const MAX_PEM_HEADERS = 8;

/**
 * Whether the text between a BEGIN and an END line is a key body: up to 8 header lines, then only base64 (at least
 * 64 characters), with real/escaped line breaks, any indentation, or (one-line form) spaces between the pieces.
 */
function pemBody(mid: string): boolean {
  let rest: string[];
  if (PEM_LINE_BREAK.test(mid)) {
    const lines = mid.split(PEM_LINE_BREAK).map((l) => l.trim());
    let i = 0;
    while (i < lines.length && lines[i] === '') i++;
    for (let h = 0; h < MAX_PEM_HEADERS && i < lines.length && PEM_HEADER.test(lines[i]); h++) i++;
    rest = lines.slice(i);
  } else {
    // Flattened to one line: `Name: value` header pairs separated by spaces, then the body.
    const tokens = mid.split(/[ \t]+/).filter(Boolean);
    let i = 0;
    for (let h = 0; h < MAX_PEM_HEADERS && i < tokens.length && PEM_HEADER.test(tokens[i]); h++) i += tokens[i].endsWith(':') ? 2 : 1;
    rest = tokens.slice(i);
  }
  return rest.every((l) => PEM_BODY.test(l)) && rest.join('').replace(/[^A-Za-z0-9+/=]/g, '').length >= 64;
}

/** Source-file extensions where a bare PEM header is a parser or test constant (ruling R22). */
const SOURCE_EXT = /\.(?:py|js|go|rs|c|h|java|rb)$/i;
/**
 * Install roots of language runtimes' library code (ruling R22), anchored at the image root: Python's dist- and
 * site-packages, global node_modules, and node_modules directly under a conventional app root. A directory merely
 * named like one elsewhere does not count.
 */
const LIBRARY_DIR = new RegExp(
  '^(?:' +
    [
      String.raw`usr/lib/python3/dist-packages/`,
      String.raw`usr/(?:local/)?lib/python3\.\d+/(?:site|dist)-packages/`,
      String.raw`usr/(?:local/)?lib/node_modules/`,
      String.raw`(?:app|usr/src/app|usr/app|home/node/app|opt/[^/]+)/node_modules/`,
    ].join('|') +
    ')',
);
/** Whether `path` is library source or under a library install root, where a bare BEGIN line is a parser or test constant. */
export const headerLiteralPath = (path: string): boolean => SOURCE_EXT.test(path) || LIBRARY_DIR.test(path);

/** Joins adjacent string literals: closing quote, an optional concatenation operator or comma, opening quote. */
const LITERAL_JOIN = /["'`]\s*(?:(?:\+|\.\.?|&|\|\||,|\\)\s*)?[bru]{0,2}["'`]/gi;
/** A run long enough to be (part of) a key body; pure hex (hashes) does not count. */
const BASE64_RUN = /[A-Za-z0-9+/=]{64,}/g;
/**
 * Removes `/* … *\/`, `//` and `#` comments that are outside string literals, in one pass. Quotes (`"`, `'`, and
 * `` ` `` which may span lines) open and close literals; a backslash escapes the next character; `"` and `'`
 * literals end at a line break, so a stray apostrophe cannot hide the rest of the file. `//` and `#` start a comment
 * only at the start of a line or after whitespace (`#` in `${…}` or a URL is not a comment). Linear.
 */
function stripComments(text: string): string {
  let out = '';
  let from = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote || (c === '\n' && quote !== '`')) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    const atWord = i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t' || text[i - 1] === '\n';
    let skipTo = -1;
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      skipTo = close === -1 ? text.length : close + 2;
    } else if (atWord && (c === '#' || (c === '/' && text[i + 1] === '/'))) {
      const nl = text.indexOf('\n', i);
      skipTo = nl === -1 ? text.length : nl;
    }
    if (skipTo !== -1) {
      out += text.slice(from, i);
      from = skipTo;
      i = skipTo - 1;
    }
  }
  return out + text.slice(from);
}

/** Whether `flat` has a base64 run of 64+ characters that is not pure hex. */
function base64Run(flat: string): boolean {
  for (const m of flat.matchAll(BASE64_RUN)) if (/[^0-9a-fA-F]/.test(m[0])) return true;
  return false;
}

/**
 * Whether `text` holds anything that could be a key body (rulings R23): a base64 run of 64+ characters that is not
 * pure hex, either in the raw text or once source syntax is removed: `\n`/`\r`/`\t` escapes, comments outside string
 * literals, `${…}` interpolations, adjacent-literal joins and concatenation operators, quotes and line breaks. A hit
 * in either counts, so no stripping step can hide a body that is there. Linear in the text.
 */
export function hasKeyBody(text: string): boolean {
  if (base64Run(text)) return true;
  const flat = stripComments(text.replace(/\\[nrt]/g, ''))
    .replace(/\$\{[^}\n]{0,64}\}/g, '')
    .replace(LITERAL_JOIN, '')
    .replace(/["'`]/g, '')
    .replace(/[ \t]*\r?\n[ \t]*/g, '');
  return base64Run(flat);
}

type PemHit = { start: number; end: number; complete: boolean };
/**
 * PEM private keys in `text`: a complete one has BEGIN, a valid body and the matching END within PEM_MAX_SPAN; a
 * BEGIN line without that is incomplete. No backtracking: the END is the first `-----` after the BEGIN line (a body
 * cannot contain `-----`), so each search stops at the next marker and the whole scan is linear.
 */
export function* pemHits(text: string): Generator<PemHit> {
  for (const m of text.matchAll(PEM_BEGIN)) {
    const start = m.index;
    const bodyStart = start + m[0].length;
    const stop = text.indexOf('-----', bodyStart);
    const endLine = `-----END ${m[1]}-----`;
    const end = stop + endLine.length;
    const complete = stop !== -1 && end - start <= PEM_MAX_SPAN && text.startsWith(endLine, stop) && pemBody(text.slice(bodyStart, stop));
    yield complete ? { start, end, complete } : { start, end: bodyStart, complete };
  }
}

/** What is known about a file's origin: its path inside the release or layer, and whether its tar mode is executable. */
type FileHint = { path: string; exec: boolean };

/**
 * Scans text for secrets in overlapping windows, so big files and long lines are covered. Findings name the file
 * and line only: the secret itself is never echoed. A file longer than `maxBytes` is scanned up to that limit and
 * reported as partially scanned.
 */
async function scanFile(path: string, label: string, out: Finding[], seen: Set<string>, maxBytes: number, hint: FileHint, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const st = await stat(path);
  if (!st.isFile()) return;
  const limit = Math.min(st.size, maxBytes);
  const fh = await open(path, 'r');
  let completeKey = false;
  let incompleteAt: number | undefined;
  /** Whether any part of the file (a text file at a library path) could be a key body: then no header is downgraded. */
  let fileHasBody = false;
  const add = (title: string, severity: Finding['severity'], detail: string) => {
    const key = `${label}\0${title}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ check: 'secrets', severity, title, detail, file: label });
  };
  try {
    let binary = false;
    /** Data sections of a structurally valid executable that plausibly is a program; undefined otherwise. */
    let data: Range[] | undefined;
    let line = 1; // number of the first line of the current window
    for (let pos = 0; pos < limit; pos += WINDOW) {
      signal?.throwIfAborted();
      const len = Math.min(WINDOW + OVERLAP, limit - pos);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      const bytes = buf.subarray(0, bytesRead);
      if (pos === 0) {
        binary = bytes.subarray(0, 8000).includes(0);
        if (binary && (hint.exec || programPath(hint.path))) data = await dataSections(fh, st.size, signal);
      }
      // latin1 keeps string offsets equal to byte offsets (binary files are matched against section ranges).
      const text = bytes.toString(binary ? 'latin1' : 'utf8');
      const last = pos + WINDOW >= limit;
      // Keys span lines, so PEM blocks are found on the whole window. Hits starting in the overlap are left to the next window, where they are whole.
      const lineAt = lineCounter(text, line);
      // The whole file, window by window (the overlap carries runs across window edges), not only after the header:
      // a body declared before the header, or joined in any of the recognised ways, keeps the header medium (R23).
      if (!binary && !fileHasBody && headerLiteralPath(hint.path)) fileHasBody = hasKeyBody(text);
      for (const hit of pemHits(text)) {
        if (!last && hit.start >= WINDOW) break;
        if (!hit.complete) {
          incompleteAt ??= lineAt(hit.start);
          continue;
        }
        const at = lineAt(hit.start);
        completeKey = true;
        const inData = data?.some(([a, b]) => pos + hit.start >= a && pos + hit.end <= b);
        if (inData) add('Private key (PEM) in executable', 'info', `A complete private key is embedded in a data section of this executable at line ${at} (value not shown). Libraries often ship self-test keys; check it is not used by this package.`);
        else add('Private key (PEM)', 'critical', `Found at line ${at} (value not shown).`);
      }
      text.split('\n').forEach((l, i) => {
        for (const rule of RULES) {
          if (binary && !rule.binary) continue;
          if (!seen.has(`${label}\0${rule.title}`) && rule.re.test(l)) add(rule.title, rule.severity, `Found at line ${line + i} (value not shown).`);
        }
      });
      line += bytes.subarray(0, Math.min(WINDOW, bytesRead)).reduce((n, c) => n + (c === 10 ? 1 : 0), 0);
    }
    // A BEGIN line with no complete key in a text file: maybe a key in a form not recognised. Never for binaries.
    // In library source or under a library install root, in a file with nothing that could be a key body anywhere,
    // it is a parser or test constant: listed as info (rulings R22, R23). Otherwise it stays medium.
    if (!binary && !completeKey && incompleteAt !== undefined) {
      if (!fileHasBody && headerLiteralPath(hint.path)) add('Private key header (no key body)', 'info', `A private key BEGIN line at line ${incompleteAt} with no key body after it, in library source; usually a parser or test constant (value not shown).`);
      else add('Possible private key (incomplete)', 'medium', `A private key BEGIN line at line ${incompleteAt} has no complete key after it (value not shown).`);
    }
  } finally {
    await fh.close();
  }
  if (st.size > limit) out.push({ check: 'secrets', severity: 'medium', title: 'File partially scanned', detail: `${label} is ${st.size} bytes; only the first ${limit} were scanned.`, file: label, incomplete: true });
}

async function scanTree(dir: string, label: string, out: Finding[], seen: Set<string>, maxBytes: number, executables: Set<string>, signal?: AbortSignal): Promise<void> {
  for (const f of await walkFiles(dir, MAX_UNPACKED_FILES, '', [], signal)) await scanFile(join(dir, f), `${label}${f}`, out, seen, maxBytes, { path: f, exec: executables.has(f) }, signal);
}
/** Fail closed: an archive that could not be scanned is a problem, not a pass. */
const unscannable = (a: ImageArchive, why: string, file = a.name): Finding => ({ check: 'secrets', severity: 'medium', title: 'Unscannable archive', detail: `${file} was not scanned for secrets: ${why}`, file, incomplete: true });

/** Unpacks a docker-save archive (and its layer tars) into `work` and scans every file. */
async function scanArchive(a: ImageArchive, work: string, o: ScanOptions, out: Finding[], seen: Set<string>): Promise<void> {
  const decompressBudget = new Budget(o.maxUnpackedBytes);
  const budget = new Budget(o.maxUnpackedBytes);
  const outer = join(work, 'outer');
  const plain = await toPlainTar(a.path, join(work, 'plain.tar'), decompressBudget, o.decompressXz, o.signal);
  const outerRes = await unpackTar(plain, outer, budget, o.signal);
  reportUnpack(a, a.name, outerRes, out);
  let n = 0;
  for (const f of await walkFiles(outer, MAX_UNPACKED_FILES, '', [], o.signal)) {
    o.signal?.throwIfAborted();
    const p = join(outer, f);
    const label = `${a.name}!/${f}`;
    const kind = await sniff(p);
    const hint: FileHint = { path: f, exec: outerRes.executables.has(f) };
    if (kind === 'other') {
      await scanFile(p, label, out, seen, o.maxScanFileBytes, hint, o.signal);
      continue;
    }
    if (kind === 'unsupported') {
      out.push(unscannable(a, 'it contains a layer or blob in a compression format this tool cannot open (zstd, xz or bzip2).', label));
      continue;
    }
    // A layer: unpack it (gunzip first when compressed) and scan its files. One level only.
    const layerTar = kind === 'gzip' ? join(work, `layer-${n}.tar`) : p;
    if (kind === 'gzip') {
      await gunzipTo(p, layerTar, decompressBudget, o.signal);
      const inner = await sniff(layerTar);
      if (inner === 'unsupported') {
        out.push(unscannable(a, 'a gzip blob wraps a format this tool cannot open.', label));
        continue;
      }
      if (inner !== 'tar') {
        await scanFile(layerTar, label, out, seen, o.maxScanFileBytes, hint, o.signal);
        continue;
      }
    }
    const dest = join(work, `layer-${n++}`);
    o.signal?.throwIfAborted();
    const layerRes = await unpackTar(layerTar, dest, budget, o.signal);
    reportUnpack(a, label, layerRes, out);
    await scanTree(dest, `${label}!/`, out, seen, o.maxScanFileBytes, layerRes.executables, o.signal);
  }
}

function reportUnpack(a: ImageArchive, label: string, r: UnpackResult, out: Finding[]): void {
  const show = (xs: string[]) => xs.slice(0, 5).map((e) => JSON.stringify(e.slice(0, 120))).join(', ');
  if (r.escapes.length) out.push({ check: 'secrets', severity: 'high', title: 'Archive entry escapes extraction directory', detail: `${label} has ${r.escapes.length} entries with paths outside the archive root, e.g. ${show(r.escapes)}. They were not unpacked.`, file: label });
  if (r.conflicts.length) out.push(unscannable(a, `${r.conflicts.length} entries conflict with other entries (file against directory), e.g. ${show(r.conflicts)}. They were not unpacked.`, label));
}

/** Secrets in the release's files and in the unpacked image layers. */
export async function checkSecrets(r: Release, opts: SecretOptions = {}): Promise<Finding[]> {
  const o: ScanOptions = { maxUnpackedBytes: opts.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES, decompressXz: opts.decompressXz ?? decompressXzWithBinary, maxScanFileBytes: opts.maxScanFileBytes ?? DEFAULT_MAX_SCAN_FILE_BYTES, signal: opts.signal };
  const out: Finding[] = [];
  const seen = new Set<string>();
  const archiveNames = new Set(r.archives.map((a) => a.name));
  for (const f of r.files) if (!archiveNames.has(f)) await scanFile(join(r.dir, f), f, out, seen, o.maxScanFileBytes, { path: f, exec: false }, o.signal);
  for (const a of r.archives) {
    const work = await mkdtemp(join(tmpdir(), 'review-unpack-'));
    try {
      await scanArchive(a, work, o, out, seen);
    } catch (e: any) {
      if (o.signal?.aborted) throw o.signal.reason;
      out.push(e instanceof BudgetError ? { check: 'secrets', severity: 'medium', title: 'Archive too large to scan', detail: `${a.name}: ${e.message}. It was not fully scanned.`, file: a.name, incomplete: true } : unscannable(a, String(e?.message ?? e).slice(0, 200)));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return out;
}

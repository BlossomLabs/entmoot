import type { Release } from '../release.ts';

export type Finding = {
  check: 'manifest' | 'compose' | 'secrets' | 'vulns' | 'model';
  /** `low` and `info` never make the verdict `problems` (ruling R22). */
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  title: string;
  detail: string;
  file?: string;
  /** The check could not (fully) examine something; the finding says what was skipped, not that a bug exists. */
  incomplete?: true;
};

/** The model-written part of a review: prose plus any findings it raised (forced to `check: 'model'`). */
export type ModelReview = { summary: string; findings: Finding[] };

export type Verdict = 'pass' | 'problems';

export type Report = {
  json: {
    schema: 1;
    release: { name: unknown; version: unknown };
    verdict: Verdict;
    counts: Record<Finding['severity'], number>;
    findings: Finding[];
    summary: string;
  };
  markdown: string;
  verdict: Verdict;
};

const ORDER: Finding['severity'][] = ['critical', 'high', 'medium', 'low', 'info'];

/** Strips control characters and collapses all whitespace (newlines included) to single spaces. */
const oneLine = (v: unknown) =>
  String(v ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Release- and model-controlled prose becomes one line of inert markdown: markup characters are backslash-escaped,
 * HTML is entity-escaped and autolinks are broken, so it cannot add headings, links, images or HTML.
 */
const plain = (v: unknown) =>
  oneLine(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_\[\]()#!|~{}]/g, '\\$&')
    .replace(/:\/\//g, ':\\/\\/')
    .replace(/www\./gi, 'www\\.');

/** Short release values (names, paths) in an inline code span. */
const code = (v: unknown) => '`' + oneLine(v).replace(/`/g, "'").replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '`';

/** Model output is untrusted: an unknown or odd-cased severity becomes `medium`, never silently ignored. */
function normalise(f: Finding): Finding {
  const s = String(f?.severity ?? '').trim().toLowerCase();
  const severity = (ORDER as string[]).includes(s) ? (s as Finding['severity']) : 'medium';
  return { check: 'model', severity, title: String(f?.title ?? ''), detail: String(f?.detail ?? ''), ...(f?.file ? { file: String(f.file) } : {}) };
}

/** `problems` iff any finding is critical, high or medium. Deterministic: no timestamps. */
export function buildReport(release: Release, findings: Finding[], modelReview: ModelReview): Report {
  const all = [...findings, ...(modelReview.findings ?? []).map(normalise)];
  const sorted = all.map((f, i) => [f, i] as const).sort((a, b) => ORDER.indexOf(a[0].severity) - ORDER.indexOf(b[0].severity) || a[1] - b[1]).map(([f]) => f);
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of sorted) counts[f.severity]++;
  const verdict: Verdict = counts.critical + counts.high + counts.medium > 0 ? 'problems' : 'pass';
  const { name, version } = release.manifest;

  const lines = [
    `# Review of ${code(name)} ${code(version)}`,
    '',
    `Verdict: **${verdict === 'pass' ? 'Pass' : 'Problems'}**`,
    '',
    `Findings: ${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low, ${counts.info} info`,
    '',
  ];
  const summary = oneLine(modelReview.summary);
  if (summary) lines.push('## Reviewer summary', '', plain(summary), '');
  if (sorted.length) {
    lines.push('## Findings', '');
    for (const f of sorted) {
      lines.push(`### [${f.severity}] ${plain(f.title)}`, '', `Check: ${f.check}${f.file ? ` | File: ${code(f.file)}` : ''}`, '', plain(f.detail), '');
    }
  }
  return {
    json: { schema: 1, release: { name, version }, verdict, counts, findings: sorted, summary: modelReview.summary },
    markdown: lines.join('\n'),
    verdict,
  };
}

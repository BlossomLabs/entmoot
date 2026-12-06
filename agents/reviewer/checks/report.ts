import type { Release } from '../release.ts';

export type Finding = {
  check: 'manifest' | 'compose' | 'secrets' | 'vulns' | 'model';
  severity: 'critical' | 'high' | 'medium' | 'info';
  title: string;
  detail: string;
  file?: string;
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

const ORDER: Finding['severity'][] = ['critical', 'high', 'medium', 'info'];

/** Release-controlled text goes into markdown: no raw HTML, no control characters. */
const esc = (s: unknown) =>
  String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** `problems` iff any finding is critical, high or medium. Deterministic: no timestamps. */
export function buildReport(release: Release, findings: Finding[], modelReview: ModelReview): Report {
  const all = [...findings, ...modelReview.findings.map((f): Finding => ({ ...f, check: 'model' }))];
  const sorted = all.map((f, i) => [f, i] as const).sort((a, b) => ORDER.indexOf(a[0].severity) - ORDER.indexOf(b[0].severity) || a[1] - b[1]).map(([f]) => f);
  const counts = { critical: 0, high: 0, medium: 0, info: 0 };
  for (const f of sorted) counts[f.severity]++;
  const verdict: Verdict = counts.critical + counts.high + counts.medium > 0 ? 'problems' : 'pass';
  const { name, version } = release.manifest;

  const lines = [
    `# Review of ${esc(name)} ${esc(version)}`,
    '',
    `Verdict: **${verdict === 'pass' ? 'Pass' : 'Problems'}**`,
    '',
    `Findings: ${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.info} info`,
    '',
  ];
  if (modelReview.summary.trim()) lines.push('## Reviewer summary', '', esc(modelReview.summary.trim()), '');
  if (sorted.length) {
    lines.push('## Findings', '');
    for (const f of sorted) {
      lines.push(`### [${f.severity}] ${esc(f.title).replace(/\s+/g, ' ')}`, '', `Check: ${f.check}${f.file ? ` | File: \`${esc(f.file).replace(/`/g, "'")}\`` : ''}`, '', esc(f.detail), '');
    }
  }
  return {
    json: { schema: 1, release: { name, version }, verdict, counts, findings: sorted, summary: modelReview.summary },
    markdown: lines.join('\n'),
    verdict,
  };
}

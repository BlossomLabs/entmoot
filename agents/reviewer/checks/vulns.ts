import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ImageArchive, Release } from '../release.ts';
import { Budget, DEFAULT_MAX_UNPACKED_BYTES, type Decompress, decompressXzWithBinary, toPlainTar } from './archive.ts';
import type { Finding } from './report.ts';

export type VulnDeps = {
  /** Runs `cmd` with an argument array (no shell) and returns stdout; killed when `signal` aborts. */
  run: (cmd: string, args: string[], signal?: AbortSignal) => Promise<string>;
  fetch: typeof fetch;
  decompressXz?: Decompress;
  maxUnpackedBytes?: number;
};

const execFileP = promisify(execFile);
const FETCH_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MS = 10 * 60 * 1000;
export const OSV_URL = 'https://api.osv.dev/v1/vulns/';

export const defaultRun: VulnDeps['run'] = async (cmd, args, signal) => (await execFileP(cmd, args, { maxBuffer: 512 * 1024 * 1024, timeout: TOOL_TIMEOUT_MS, signal })).stdout;

/** OSV record for an advisory id, or undefined when OSV does not know it. */
async function osvRecord(id: string, deps: VulnDeps, cache: Map<string, any>, signal?: AbortSignal): Promise<any | undefined> {
  if (cache.has(id)) return cache.get(id);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await deps.fetch(OSV_URL + encodeURIComponent(id), { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  if (res.status === 404) {
    cache.set(id, undefined);
    return undefined;
  }
  if (!res.ok) throw new Error(`OSV lookup of ${id} failed with HTTP ${res.status}`);
  const rec = await res.json();
  cache.set(id, rec);
  return rec;
}

/**
 * Report severity from the scanner's (ruling R22): Critical/High → high, Medium → low (listed, not a problem),
 * Low/Negligible/Unknown or none → info. Only advisories published before the cutoff with a fix reach this.
 */
export function vulnSeverity(scanner: unknown): Finding['severity'] {
  const s = String(scanner ?? '').trim().toLowerCase();
  if (s === 'critical' || s === 'high') return 'high';
  if (s === 'medium') return 'low';
  return 'info';
}

const osvFixed = (rec: any): string[] =>
  (rec?.affected ?? []).flatMap((a: any) => (a.ranges ?? []).flatMap((r: any) => (r.events ?? []).map((e: any) => e.fixed))).filter(Boolean);

async function scanImage(a: ImageArchive, at: Date, deps: VulnDeps, cache: Map<string, any>, signal?: AbortSignal): Promise<Finding[]> {
  const work = await mkdtemp(join(tmpdir(), 'review-vulns-'));
  try {
    const budget = new Budget(deps.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES);
    const tar = await toPlainTar(a.path, join(work, 'image.tar'), budget, deps.decompressXz ?? decompressXzWithBinary, signal);
    const sbom = join(work, 'sbom.json');
    await writeFile(sbom, await deps.run('syft', [`docker-archive:${tar}`, '-o', 'syft-json', '-q'], signal));
    const grype = JSON.parse(await deps.run('grype', [`sbom:${sbom}`, '-o', 'json', '-q'], signal));
    const out: Finding[] = [];
    const seen = new Set<string>();
    for (const m of grype.matches ?? []) {
      const id: string = m.vulnerability?.id;
      const pkg = `${m.artifact?.name} ${m.artifact?.version}`;
      if (!id || seen.has(`${id}\0${pkg}`)) continue;
      seen.add(`${id}\0${pkg}`);
      const ids = [id, ...(m.relatedVulnerabilities ?? []).map((v: any) => v.id)];
      let rec: any;
      for (const i of ids) if ((rec = await osvRecord(i, deps, cache, signal))) break;
      const grypeFix: string[] = m.vulnerability?.fix?.state === 'fixed' ? (m.vulnerability.fix.versions ?? []) : [];
      if (!rec) {
        if (grypeFix.length) out.push({ check: 'vulns', severity: 'info', title: `${id} in ${pkg}: publication date unverified`, detail: `OSV has no record of ${ids.join(', ')}, so it cannot be shown to predate the review. Fixed in ${grypeFix.join(', ')}.`, file: a.name });
        continue;
      }
      const published = new Date(rec.published);
      if (!rec.published || Number.isNaN(published.getTime())) {
        out.push({ check: 'vulns', severity: 'info', title: `${id} in ${pkg}: publication date unverified`, detail: `The OSV record for ${id} has no usable published date, so it cannot be shown to predate the review.`, file: a.name });
        continue;
      }
      const fixed = [...new Set([...grypeFix, ...osvFixed(rec)])];
      if (!(published < at) || !fixed.length) continue;
      out.push({
        check: 'vulns',
        severity: vulnSeverity(m.vulnerability?.severity),
        title: `${id} in ${pkg}`,
        detail: `Published ${published.toISOString().slice(0, 10)}, before the review. Fixed in ${fixed.join(', ')}. Scanner severity: ${m.vulnerability?.severity ?? 'unknown'}.`,
        file: a.name,
      });
    }
    return out;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * syft then grype on every image archive. Keeps vulnerabilities whose OSV record was published before `at` and
 * that have a fixed version, at the severity `vulnSeverity` maps the scanner's to. A scanner or OSV failure throws: a failed scan must not read as a clean one.
 */
export async function checkVulns(r: Release, at: Date, deps: VulnDeps, signal?: AbortSignal): Promise<Finding[]> {
  const cache = new Map<string, any>();
  const out: Finding[] = [];
  for (const a of r.archives) {
    signal?.throwIfAborted();
    out.push(...(await scanImage(a, at, deps, cache, signal)));
  }
  return out;
}

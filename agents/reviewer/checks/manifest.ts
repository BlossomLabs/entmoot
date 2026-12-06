import type { Release } from '../release.ts';
import { COMPOSE_FILE, MANIFEST_FILE } from '../release.ts';
import type { Finding } from './report.ts';

const finding = (title: string, detail: string, file?: string): Finding => ({ check: 'manifest', severity: 'medium', title, detail, file });

/** Files the manifest points at inside the release directory. `/ipfs/...` and URLs refer elsewhere. */
function listedFiles(m: Record<string, any>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && v && !v.startsWith('/ipfs/') && !/^[a-z]+:\/\//i.test(v)) out.push(v.replace(/^\.?\//, ''));
  };
  add(m.avatar);
  add(m.image?.path);
  if (Array.isArray(m.files)) m.files.forEach(add);
  return out;
}

function upstreamVersions(m: Record<string, any>): string[] {
  const list = Array.isArray(m.upstream) ? m.upstream : m.upstream && typeof m.upstream === 'object' ? [m.upstream] : [];
  const fromList = list.map((u: any) => u?.version);
  return [m.upstreamVersion, ...fromList].filter((v): v is string => typeof v === 'string' && v.trim() !== '');
}

/** The release must contain what the manifest says it does. */
export function checkManifest(r: Release): Finding[] {
  const out: Finding[] = [];
  const have = new Set(r.files);
  for (const f of [COMPOSE_FILE, ...listedFiles(r.manifest)]) {
    if (!have.has(f)) out.push(finding('Listed file missing', `The manifest or release layout lists ${f} but it is not in the release.`, f));
  }

  const declared: string[] = Array.isArray(r.manifest.architectures) ? r.manifest.architectures : ['linux/amd64'];
  // An archive with no platform in its name is a single-platform legacy image: linux/amd64.
  const shipped = new Set(r.archives.map((a) => a.platform ?? 'linux/amd64'));
  const missing = declared.filter((p) => !shipped.has(p as any));
  if (missing.length) out.push(finding('Image archive missing for declared platform', `${MANIFEST_FILE} declares ${missing.join(', ')} but no image archive for it is shipped.`, MANIFEST_FILE));
  const extra = [...shipped].filter((p) => !declared.includes(p));
  if (extra.length) out.push(finding('Image archive for undeclared platform', `Image archives exist for ${extra.join(', ')} which ${MANIFEST_FILE} does not declare.`, MANIFEST_FILE));

  if (!upstreamVersions(r.manifest).length) out.push(finding('No upstream version', `${MANIFEST_FILE} names no upstream version, so the image cannot be checked against upstream.`, MANIFEST_FILE));
  return out;
}

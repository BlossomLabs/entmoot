// Entmoot's package index (api/packages/routes.ts): a cache built by a cron from Arbitrum events and IPFS.
// Nothing from here is verified in the browser. The UI shows it with TrustLabel kind="not-yet-proven"
// ("From Entmoot's index") unless the same fact is re-checked through Colibri (app/lib/packages.ts).
import type { Hex } from 'viem';

export type Ns = 'dnp' | 'public';
export const NAMESPACES: readonly Ns[] = ['dnp', 'public'];
export const isNs = (v: unknown): v is Ns => v === 'dnp' || v === 'public';

/** Mirrors api/packages/index-job.ts. */
export type PackageCard = {
  ns: Ns;
  name: string;
  shortDescription?: string;
  categories: string[];
  avatarCid?: string;
  latest?: string;
  quickbeam?: string;
  versions: number;
};
export type VersionEntry = { version: string; contenthash: Hex; index: number };
export type PackageDetail = PackageCard & { versionsList: VersionEntry[] };

export class IndexError extends Error {
  override name = 'IndexError';
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { signal });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const message = (body as { message?: unknown } | undefined)?.message;
    throw new IndexError(typeof message === 'string' ? message : `HTTP ${res.status}`, res.status);
  }
  return body;
}

const isCard = (c: unknown): c is PackageCard =>
  !!c && typeof c === 'object' && typeof (c as PackageCard).name === 'string' && Array.isArray((c as PackageCard).categories);

export async function fetchPackages(ns: Ns, signal?: AbortSignal): Promise<PackageCard[]> {
  const body = await getJson(`/api/packages?ns=${ns}`, signal);
  if (!Array.isArray(body) || !body.every(isCard)) throw new IndexError('the index answered with something that is not a package list');
  return body;
}

export async function fetchPackage(ns: Ns, name: string, signal?: AbortSignal): Promise<PackageDetail> {
  const body = await getJson(`/api/packages/${ns}/${encodeURIComponent(name)}`, signal);
  if (!isCard(body) || !Array.isArray((body as PackageDetail).versionsList)) throw new IndexError('the index answered with something that is not a package');
  return body as PackageDetail;
}

/** The index's copy of a package avatar (CID-checked on the server, not in the browser). */
export const avatarUrl = (cid: string | undefined) => (cid ? `/api/avatar/${encodeURIComponent(cid)}` : undefined);

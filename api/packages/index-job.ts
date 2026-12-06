// Package index (cron `package-index`): a KV cache of one card per package, built from the PackageController
// events of each namespace, plus the `latest` release's manifest and avatar read from IPFS with CID checks.
// Incremental: logs are read from a stored block cursor in chunks, up to `confirmations` blocks below the head,
// and the cursor moves only after a chunk is applied and saved. Only a package whose `latest` release changed
// fetches its manifest and avatar again; an IPFS failure keeps the previous fields and retries on later runs.
// A cache only: the UI labels it "from Entmoot's index", and verified facts come from ENS resolution in the browser.
import { CID } from 'multiformats/cid';
import { type Address, type Hex, type PublicClient, createPublicClient, http, isAddress, parseAbi } from 'viem';
import { redact } from '../../gateway/app.ts';
import type { Env } from '../../gateway/rollup.ts';
import { DEFAULT_GATEWAY, type IpfsReadOptions, TooLargeError, fetchVerifiedFile, isPng, releaseCid } from '../ipfs.ts';
import arbitrum from '../../contracts/deployments/arbitrum.json' with { type: 'json' };
import { type KvKey, type KvLike, type Lease, withLease } from '../kv.ts';

export type Ns = 'dnp' | 'public';
export const NAMESPACES: readonly Ns[] = ['dnp', 'public'];
export const CONTROLLER_ENV: Record<Ns, string> = { dnp: 'PACKAGE_CONTROLLER_DNP', public: 'PACKAGE_CONTROLLER_PUBLIC' };

/**
 * The controllers the package index reads and the API serves: env overrides (a local fork), else the recorded
 * Arbitrum One deployment (contracts/deployments/arbitrum.json), like the review index. The start block is
 * PACKAGE_INDEX_FROM_BLOCK, else the deploy block when both controllers are the recorded ones, else 0.
 * A set value that is not an address leaves that namespace out (named in `errors`).
 */
export function packageIndexConfig(env: Env): { controllers: Partial<Record<Ns, Address>>; fromBlock: bigint; errors: string[] } {
  const recorded: Record<Ns, string> = { dnp: arbitrum.dnpController, public: arbitrum.publicController };
  const controllers: Partial<Record<Ns, Address>> = {};
  const errors: string[] = [];
  let overridden = false;
  for (const ns of NAMESPACES) {
    const set = env(CONTROLLER_ENV[ns]);
    if (set) overridden = true;
    const a = set || recorded[ns];
    if (isAddress(a)) controllers[ns] = a;
    else errors.push(`${CONTROLLER_ENV[ns]} is not an address`);
  }
  const fb = env('PACKAGE_INDEX_FROM_BLOCK');
  const fromBlock = fb && /^\d+$/.test(fb) ? BigInt(fb) : overridden ? 0n : BigInt(arbitrum.fromBlock);
  return { controllers, fromBlock, errors };
}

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
/** `manifestFor` / `avatarFor`: the contenthash whose manifest fields / avatar the card currently shows. */
export type StoredCard = { card: PackageCard; manifestFor?: Hex; avatarFor?: Hex };

export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_AVATAR_BYTES = 1024 * 1024;
const MAX_SHORT_DESCRIPTION = 280;
const MAX_CATEGORIES = 10;
const MAX_CATEGORY = 40;
/** Failed reads of one release are retried on this many runs, then left until `latest` moves. */
const MAX_ATTEMPTS = 6;
/** A gateway 404 (unproven absence) counts as "no such file" only on this many runs in a row. */
const GATEWAY_404_RUNS = 3;
export const DEFAULT_CONFIRMATIONS = 64n;
const MAX_CHUNK = 50_000n;

// Keys carry the controller address, so a redeployed controller starts a fresh index instead of mixing two.
// One entry per package card and per version, read back with `list`.
const P = 'package-index';
export const PACKAGE_INDEX_LEASE: KvKey = [P, 'lease'];
const at = (ns: Ns, controller: Address) => [P, ns, controller.toLowerCase()] as const;
export const cursorKey = (ns: Ns, c: Address): KvKey => [...at(ns, c), 'cursor'];
export const pendingKey = (ns: Ns, c: Address): KvKey => [...at(ns, c), 'pending'];
export const cardsPrefix = (ns: Ns, c: Address): KvKey => [...at(ns, c), 'card'];
export const cardKey = (ns: Ns, c: Address, name: string): KvKey => [...cardsPrefix(ns, c), name];
export const versionsPrefix = (ns: Ns, c: Address, name: string): KvKey => [...at(ns, c), 'version', name];
const versionKey = (ns: Ns, c: Address, name: string, index: number): KvKey => [...versionsPrefix(ns, c, name), index];
/** Marks a CID that the index has seen as a package's PNG avatar: `/api/avatar` serves only these. */
export const avatarKey = (cid: CID | string): KvKey => [P, 'avatar', (typeof cid === 'string' ? CID.parse(cid) : cid).toV1().toString()];

export const EVENTS = parseAbi([
  'event PackageCreated(string name, address admin, address versions, address resolver)',
  'event VersionPublished(string pkg, uint256 index, string version, bytes contenthash, address publisher)',
  'event TagSet(string pkg, string tag, string version, address publisher)',
]);

export type IndexDeps = {
  kv: KvLike;
  client: Pick<PublicClient, 'getBlockNumber' | 'getLogs'>;
  /** A namespace without a controller is skipped (and logged). */
  controllers: Partial<Record<Ns, Address>>;
  /** First block to scan when there is no cursor yet. */
  fromBlock?: bigint;
  /** Blocks per `eth_getLogs` (at most 50,000). */
  chunkSize?: bigint;
  /** Only blocks at least this deep are indexed (default 64), so a reorg cannot leave stale cards. */
  confirmations?: bigint;
  /** Packages whose IPFS files are fetched at once. */
  concurrency?: number;
  /** No new chunk or IPFS fetch starts after this long; the next run continues from the cursor and `pending`. */
  budgetMs?: number;
  leaseMs?: number;
  ipfs: IpfsReadOptions;
  log?: (msg: string) => void;
  /** Strings removed from logged errors (RPC URLs). */
  secrets?: string[];
};

class LeaseLost extends Error {}

/** Runs one index pass under the KV lease; `updated` counts packages whose card changed. */
export async function refreshPackageIndex(d: IndexDeps): Promise<{ updated: number }> {
  const log = d.log ?? (() => {});
  const res = await withLease(d.kv, PACKAGE_INDEX_LEASE, d.leaseMs ?? 9 * 60_000, async (lease) => {
    const changed = new Set<string>();
    const deadline = Date.now() + (d.budgetMs ?? 8 * 60_000);
    for (const ns of NAMESPACES) {
      const controller = d.controllers[ns];
      if (!controller) {
        log(`package-index: ${ns} skipped: no controller address (${CONTROLLER_ENV[ns]})`);
        continue;
      }
      try {
        await indexNamespace(d, { ns, controller, deadline, changed, log, lease });
      } catch (e) {
        if (e instanceof LeaseLost) {
          log('package-index: lease lost, stopping without further writes');
          break;
        }
        log(`package-index: ${ns} stopped: ${redact(String((e as Error)?.message ?? e), d.secrets ?? [])}`);
      }
    }
    return changed.size;
  });
  return { updated: res.ran ? res.value : 0 };
}

type Pending = Record<string, { contenthash: Hex; attempts: number }>;
type Pkg = { s: StoredCard; v: VersionEntry[]; unsaved: VersionEntry[]; savedStored: string; savedCard: string };
type Run = { ns: Ns; controller: Address; deadline: number; changed: Set<string>; log: (m: string) => void; lease: Lease };

async function indexNamespace(d: IndexDeps, r: Run) {
  const { kv } = d;
  const { ns, controller, log } = r;
  const why = (e: unknown) => redact(String((e as Error)?.message ?? e), d.secrets ?? []);
  const chunk = d.chunkSize && d.chunkSize > 0n && d.chunkSize <= MAX_CHUNK ? d.chunkSize : MAX_CHUNK;
  const stored = (await kv.get<string>(cursorKey(ns, controller))).value;
  let next = stored != null ? BigInt(stored) : (d.fromBlock ?? 0n);
  const head = (await d.client.getBlockNumber({ cacheTime: 0 })) - (d.confirmations ?? DEFAULT_CONFIRMATIONS);

  const pending: Pending = (await kv.get<Pending>(pendingKey(ns, controller))).value ?? {};
  let savedPending = JSON.stringify(pending);
  const pkgs = new Map<string, Pkg>();
  const tried = new Set<string>();

  const load = async (name: string): Promise<Pkg> => {
    let p = pkgs.get(name);
    if (!p) {
      const s = (await kv.get<StoredCard>(cardKey(ns, controller, name))).value;
      const v: VersionEntry[] = [];
      for await (const e of kv.list<VersionEntry>({ prefix: versionsPrefix(ns, controller, name) })) v.push(e.value);
      v.sort((a, b) => a.index - b.index);
      p = {
        s: s ?? { card: { ns, name, categories: [], versions: 0 } },
        v,
        unsaved: [],
        savedStored: s ? JSON.stringify(s) : '',
        savedCard: s ? JSON.stringify(s.card) : '',
      };
      pkgs.set(name, p);
    }
    return p;
  };

  // One package's manifest and avatar, each applied on its own: a failure of one never discards the other.
  const fetchParts = async (name: string) => {
    const p = pkgs.get(name)!;
    const ch = latestContenthash(p.s.card, p.v)!;
    tried.add(name);
    const prev = pending[name];
    const attempt = (prev?.contenthash === ch ? prev.attempts : 0) + 1;
    const root = releaseCid(ch);
    const errors: string[] = [];
    if (p.s.manifestFor !== ch) {
      const m = await readPart(root, 'dappnode_package.json', MAX_MANIFEST_BYTES, attempt, d.ipfs);
      if (m.ok) {
        const f = parseManifest(m.file?.bytes);
        p.s.card = { ...p.s.card, shortDescription: f.shortDescription, categories: f.categories };
        p.s.manifestFor = ch;
      } else errors.push(`manifest: ${why(m.error)}`);
    }
    if (p.s.avatarFor !== ch) {
      const a = await readPart(root, 'avatar.png', MAX_AVATAR_BYTES, attempt, d.ipfs);
      if (a.ok) {
        p.s.card = { ...p.s.card, avatarCid: a.file && isPng(a.file.bytes) ? a.file.cid.toString() : undefined };
        p.s.avatarFor = ch;
      } else errors.push(`avatar: ${why(a.error)}`);
    }
    if (errors.length) {
      pending[name] = { contenthash: ch, attempts: attempt };
      log(`package-index: ${ns}/${name}: IPFS read failed (run ${attempt}), keeping the previous fields: ${errors.join('; ')}`);
    } else delete pending[name];
  };

  const save = async (name: string) => {
    const p = pkgs.get(name)!;
    p.s.card = canonical({ ...p.s.card, versions: p.v.length });
    const json = JSON.stringify(p.s);
    if (json === p.savedStored && p.unsaved.length === 0) return;
    try {
      for (const e of p.unsaved) await kv.set(versionKey(ns, controller, name, e.index), e);
      p.unsaved = [];
      if (p.s.card.avatarCid) await kv.set(avatarKey(p.s.card.avatarCid), true);
      await kv.set(cardKey(ns, controller, name), p.s);
      p.savedStored = json;
      const card = JSON.stringify(p.s.card);
      if (card !== p.savedCard) r.changed.add(`${ns}/${name}`);
      p.savedCard = card;
    } catch (e) {
      log(`package-index: ${ns}/${name}: write failed, skipped: ${why(e)}`);
    }
  };

  // Fetches IPFS files where `latest` points at a release the card does not show yet (until the deadline;
  // packages not reached stay pending), then saves the packages. The lease is renewed first, so a run whose
  // lease expired (and may have been taken by a newer run) writes nothing.
  const refreshAndSave = async (names: Iterable<string>) => {
    const all = [...names];
    const work = all.filter((name) => {
      const p = pkgs.get(name)!;
      const ch = latestContenthash(p.s.card, p.v);
      if (ch !== undefined && (ch !== p.s.manifestFor || ch !== p.s.avatarFor)) return true;
      delete pending[name];
      return false;
    });
    const skipped = await eachUntil(work, d.concurrency ?? 4, r.deadline, fetchParts);
    for (const name of skipped) {
      const p = pkgs.get(name)!;
      const ch = latestContenthash(p.s.card, p.v)!;
      const prev = pending[name];
      pending[name] = { contenthash: ch, attempts: prev?.contenthash === ch ? prev.attempts : 0 };
    }
    if (skipped.length) log(`package-index: ${ns}: out of time, ${skipped.length} package(s) left for the next run`);
    if (!(await r.lease.renew())) throw new LeaseLost();
    for (const name of all) await save(name);
    const pj = JSON.stringify(pending);
    if (pj !== savedPending) {
      await kv.set(pendingKey(ns, controller), pending);
      savedPending = pj;
    }
  };

  while (next <= head) {
    if (Date.now() > r.deadline) {
      log(`package-index: ${ns} out of time at block ${next}, continuing next run`);
      break;
    }
    const to = next + chunk - 1n < head ? next + chunk - 1n : head;
    const logs = await d.client.getLogs({ address: controller, events: EVENTS, fromBlock: next, toBlock: to, strict: true });
    logs.sort((a, b) => (a.blockNumber! === b.blockNumber! ? a.logIndex! - b.logIndex! : a.blockNumber! < b.blockNumber! ? -1 : 1));

    const touched = new Set<string>();
    for (const l of logs as any[]) {
      const name: string = l.eventName === 'PackageCreated' ? l.args.name : l.args.pkg;
      const p = await load(name);
      touched.add(name);
      if (l.eventName === 'VersionPublished') {
        const entry: VersionEntry = { version: l.args.version, contenthash: l.args.contenthash, index: Number(l.args.index) };
        const i = p.v.findIndex((x) => x.index === entry.index);
        if (i >= 0) p.v[i] = entry;
        else {
          p.v.push(entry);
          p.v.sort((a, b) => a.index - b.index);
        }
        p.unsaved = p.unsaved.filter((x) => x.index !== entry.index).concat(entry);
      } else if (l.eventName === 'TagSet') {
        // a tag names a version by its ENS label (`1-0-3` and `1.0.3` are the same version): show the published string
        const version: string = findVersion(p.v, l.args.version)?.version ?? l.args.version;
        if (l.args.tag === 'latest') p.s.card.latest = version;
        else if (l.args.tag === 'quickbeam') p.s.card.quickbeam = version;
      }
    }
    await refreshAndSave(touched);
    await kv.set(cursorKey(ns, controller), String(to + 1n));
    next = to + 1n;
  }

  // retry earlier failures that this run did not already try
  const retry: string[] = [];
  for (const [name, p] of Object.entries(pending)) {
    if (tried.has(name) || p.attempts >= MAX_ATTEMPTS) continue;
    await load(name);
    retry.push(name);
  }
  if (retry.length) await refreshAndSave(retry);
}

/** The ENS label of a version, as PackageLabels.versionLabel builds it (`.` becomes `-`). */
const versionLabel = (version: string) => `v${version.replaceAll('.', '-')}`;
const findVersion = (v: VersionEntry[], version: string) => {
  const label = versionLabel(version);
  return v.find((x) => versionLabel(x.version) === label);
};
const latestContenthash = (card: PackageCard, v: VersionEntry[]): Hex | undefined =>
  card.latest === undefined ? undefined : findVersion(v, card.latest)?.contenthash;

/** Fixed key order and no undefined fields, so stored cards compare by JSON. */
const canonical = (c: PackageCard): PackageCard => {
  const out: PackageCard = { ns: c.ns, name: c.name, categories: c.categories, versions: c.versions };
  if (c.shortDescription) out.shortDescription = c.shortDescription;
  if (c.avatarCid) out.avatarCid = c.avatarCid;
  if (c.latest !== undefined) out.latest = c.latest;
  if (c.quickbeam !== undefined) out.quickbeam = c.quickbeam;
  return out;
};

type Part = { ok: true; file?: { cid: CID; bytes: Uint8Array } } | { ok: false; error: unknown };

/**
 * One file of a release. Final answers (`ok`): the file, proven absence, a file over the cap (it cannot shrink),
 * a release that is not an IPFS directory, or a gateway 404 on the GATEWAY_404_RUNS-th run. Anything else fails.
 */
async function readPart(root: CID | undefined, path: string, max: number, attempt: number, o: IpfsReadOptions): Promise<Part> {
  if (!root) return { ok: true };
  try {
    const r = await fetchVerifiedFile(root, path, max, o);
    if (r.kind === 'file') return { ok: true, file: r };
    if (r.proven || attempt >= GATEWAY_404_RUNS) return { ok: true };
    return { ok: false, error: `${path}: gateway answered 404` };
  } catch (e) {
    if (e instanceof TooLargeError) return { ok: true };
    return { ok: false, error: e };
  }
}

/** The card fields from a manifest. Untrusted input: only `shortDescription` and `categories` are read, bounded. */
export function parseManifest(bytes: Uint8Array | undefined): { shortDescription?: string; categories: string[] } {
  let m: any;
  try {
    m = bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
  } catch {
    m = undefined;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { categories: [] };
  const sd = typeof m.shortDescription === 'string' ? m.shortDescription.trim().slice(0, MAX_SHORT_DESCRIPTION) : '';
  const categories = Array.isArray(m.categories)
    ? m.categories
      .filter((c: unknown): c is string => typeof c === 'string')
      .map((c: string) => c.trim())
      .filter((c: string) => c.length > 0 && c.length <= MAX_CATEGORY)
      .slice(0, MAX_CATEGORIES)
    : [];
  return { ...(sd ? { shortDescription: sd } : {}), categories };
}

/** Runs `f` over `items`, `limit` at a time, starting none after `deadline`; returns the items not started. */
async function eachUntil<T>(items: T[], limit: number, deadline: number, f: (x: T) => Promise<void>): Promise<T[]> {
  let i = 0;
  const worker = async () => {
    while (i < items.length && Date.now() <= deadline) await f(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return items.slice(i);
}

/** The cron body for the server: reads env, runs one pass, logs (redacted) instead of throwing. */
export async function runPackageIndex(env: Env, kv: KvLike, opts: { log?: (m: string) => void; fetch?: typeof fetch } = {}): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const url = env('RPC_URL_ARB');
  const secrets = url ? [url] : [];
  const uint = (k: string) => {
    const v = env(k);
    return v && /^\d+$/.test(v) ? BigInt(v) : undefined;
  };
  try {
    if (!url) return log('package-index: skipped: RPC_URL_ARB not set');
    const { controllers, fromBlock, errors } = packageIndexConfig(env);
    for (const e of errors) log(`package-index: ${e}`);
    const client = createPublicClient({ transport: http(url, { timeout: 30_000, retryCount: 2 }) });
    const { updated } = await refreshPackageIndex({
      kv,
      client,
      controllers,
      fromBlock,
      confirmations: uint('PACKAGE_INDEX_CONFIRMATIONS') ?? DEFAULT_CONFIRMATIONS,
      ipfs: { gateway: env('IPFS_GATEWAY') ?? DEFAULT_GATEWAY, fetch: opts.fetch, timeoutMs: 20_000 },
      log,
      secrets,
    });
    log(`package-index: ${updated} package(s) updated`);
  } catch (e) {
    log(`package-index: failed: ${redact(String((e as Error)?.message ?? e), secrets)}`);
  }
}

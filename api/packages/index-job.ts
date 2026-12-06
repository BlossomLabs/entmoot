// Package index (cron `package-index`): a KV cache of one card per package, built from the PackageController
// events of each namespace, plus the `latest` release's manifest and avatar read from IPFS with CID checks.
// Incremental: logs are read from a stored block cursor in chunks, and the cursor moves only after a chunk
// is fully applied and saved. Only a package whose `latest` release changed fetches its manifest again; an
// IPFS failure keeps the previous manifest fields and retries on later runs. A cache only: the UI labels it
// "from Entmoot's index", and verified facts come from ENS resolution in the browser.
import { type Address, type Hex, type PublicClient, createPublicClient, http, isAddress, parseAbi } from 'viem';
import { redact } from '../../gateway/app.ts';
import type { Env } from '../../gateway/rollup.ts';
import { DEFAULT_GATEWAY, type IpfsReadOptions, TooLargeError, fetchVerifiedFile, isPng, releaseCid } from '../ipfs.ts';
import { type KvKey, type KvLike, withLease } from '../kv.ts';

export type Ns = 'dnp' | 'public';
export const NAMESPACES: readonly Ns[] = ['dnp', 'public'];
export const CONTROLLER_ENV: Record<Ns, string> = { dnp: 'PACKAGE_CONTROLLER_DNP', public: 'PACKAGE_CONTROLLER_PUBLIC' };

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
/** `manifestFor`: the contenthash whose manifest the card's description, categories and avatar come from. */
export type StoredCard = { card: PackageCard; manifestFor?: Hex };

export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_AVATAR_BYTES = 1024 * 1024;
const MAX_SHORT_DESCRIPTION = 280;
const MAX_CATEGORIES = 10;
const MAX_CATEGORY = 40;
/** Failed manifest fetches of one release are retried on this many later runs, then left until `latest` moves. */
const MAX_ATTEMPTS = 6;

// Keys carry the controller address, so a redeployed controller starts a fresh index instead of mixing two.
const P = 'package-index';
export const PACKAGE_INDEX_LEASE: KvKey = [P, 'lease'];
const at = (ns: Ns, controller: Address) => [P, ns, controller.toLowerCase()] as const;
export const cursorKey = (ns: Ns, c: Address): KvKey => [...at(ns, c), 'cursor'];
export const namesKey = (ns: Ns, c: Address): KvKey => [...at(ns, c), 'names'];
export const cardKey = (ns: Ns, c: Address, name: string): KvKey => [...at(ns, c), 'card', name];
export const versionsKey = (ns: Ns, c: Address, name: string): KvKey => [...at(ns, c), 'versions', name];
const pendingKey = (ns: Ns, c: Address): KvKey => [...at(ns, c), 'pending'];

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
  /** Packages whose IPFS files are fetched at once. */
  concurrency?: number;
  /** Stop starting new chunks after this long; the next run continues from the cursor. */
  budgetMs?: number;
  leaseMs?: number;
  ipfs: IpfsReadOptions;
  log?: (msg: string) => void;
  /** Strings removed from logged errors (RPC URLs). */
  secrets?: string[];
};

const MAX_CHUNK = 50_000n;

/** Runs one index pass under the KV lease; `updated` counts packages whose card changed. */
export async function refreshPackageIndex(d: IndexDeps): Promise<{ updated: number }> {
  const log = d.log ?? (() => {});
  const res = await withLease(d.kv, PACKAGE_INDEX_LEASE, d.leaseMs ?? 9 * 60_000, async () => {
    const changed = new Set<string>();
    const deadline = Date.now() + (d.budgetMs ?? 8 * 60_000);
    for (const ns of NAMESPACES) {
      const controller = d.controllers[ns];
      if (!controller) {
        log(`package-index: ${ns} skipped: no controller address (${CONTROLLER_ENV[ns]})`);
        continue;
      }
      try {
        await indexNamespace(d, ns, controller, deadline, changed, log);
      } catch (e) {
        log(`package-index: ${ns} stopped: ${redact(String((e as Error)?.message ?? e), d.secrets ?? [])}`);
      }
    }
    return changed.size;
  });
  return { updated: res.ran ? res.value : 0 };
}

type Pending = Record<string, { contenthash: Hex; attempts: number }>;

async function indexNamespace(d: IndexDeps, ns: Ns, controller: Address, deadline: number, changed: Set<string>, log: (m: string) => void) {
  const { kv } = d;
  const chunk = d.chunkSize && d.chunkSize > 0n && d.chunkSize <= MAX_CHUNK ? d.chunkSize : MAX_CHUNK;
  const stored = (await kv.get<string>(cursorKey(ns, controller))).value;
  let next = stored != null ? BigInt(stored) : (d.fromBlock ?? 0n);
  const head = await d.client.getBlockNumber({ cacheTime: 0 });

  const names = new Set((await kv.get<string[]>(namesKey(ns, controller))).value ?? []);
  const pending: Pending = (await kv.get<Pending>(pendingKey(ns, controller))).value ?? {};
  const cards = new Map<string, StoredCard>();
  const versions = new Map<string, VersionEntry[]>();
  const tried = new Set<string>();

  const load = async (name: string) => {
    if (!cards.has(name)) {
      const c = (await kv.get<StoredCard>(cardKey(ns, controller, name))).value;
      cards.set(name, c ?? { card: { ns, name, categories: [], versions: 0 } });
      versions.set(name, (await kv.get<VersionEntry[]>(versionsKey(ns, controller, name))).value ?? []);
    }
    return { s: cards.get(name)!, v: versions.get(name)! };
  };

  // Fetches manifests of the given packages where `latest` points at a release other than the card's, then
  // saves those packages. A failure keeps the previous manifest fields and leaves the package pending.
  const refreshAndSave = async (touched: Set<string>, before: Map<string, string>) => {
    const pendingBefore = JSON.stringify(pending);
    const work = [...touched].filter((name) => {
      const { card, manifestFor } = cards.get(name)!;
      const ch = latestContenthash(card, versions.get(name)!);
      if (ch !== undefined && ch !== manifestFor) return true;
      delete pending[name];
      return false;
    });
    await eachLimit(work, d.concurrency ?? 4, async (name) => {
      const s = cards.get(name)!;
      const ch = latestContenthash(s.card, versions.get(name)!)!;
      tried.add(name);
      try {
        const m = await readManifest(ch, d.ipfs);
        s.card = { ...s.card, shortDescription: m.shortDescription, categories: m.categories, avatarCid: m.avatarCid };
        s.manifestFor = ch;
        delete pending[name];
      } catch (e) {
        const prev = pending[name];
        pending[name] = { contenthash: ch, attempts: prev?.contenthash === ch ? prev.attempts + 1 : 1 };
        log(`package-index: ${ns}/${name}: IPFS read failed, keeping the previous card: ${redact(String((e as Error)?.message ?? e), d.secrets ?? [])}`);
      }
    });
    for (const name of touched) {
      const s = cards.get(name)!;
      s.card = canonical({ ...s.card, versions: versions.get(name)!.length });
      if (JSON.stringify(s) === before.get(name)) continue;
      await kv.set(cardKey(ns, controller, name), s);
      await kv.set(versionsKey(ns, controller, name), versions.get(name));
      changed.add(`${ns}/${name}`);
    }
    if (JSON.stringify(pending) !== pendingBefore) await kv.set(pendingKey(ns, controller), pending);
    if ([...touched].some((n) => !names.has(n))) {
      for (const n of touched) names.add(n);
      await kv.set(namesKey(ns, controller), [...names].sort());
    }
  };

  while (next <= head) {
    if (Date.now() > deadline) {
      log(`package-index: ${ns} out of time at block ${next}, continuing next run`);
      return;
    }
    const to = next + chunk - 1n < head ? next + chunk - 1n : head;
    const logs = await d.client.getLogs({ address: controller, events: EVENTS, fromBlock: next, toBlock: to, strict: true });
    logs.sort((a, b) => (a.blockNumber! === b.blockNumber! ? a.logIndex! - b.logIndex! : a.blockNumber! < b.blockNumber! ? -1 : 1));

    const touched = new Set<string>();
    const before = new Map<string, string>();
    for (const l of logs as any[]) {
      const name: string = l.eventName === 'PackageCreated' ? l.args.name : l.args.pkg;
      const { s, v } = await load(name);
      if (!touched.has(name)) before.set(name, names.has(name) ? JSON.stringify(s) : '');
      touched.add(name);
      if (l.eventName === 'VersionPublished') {
        const entry: VersionEntry = { version: l.args.version, contenthash: l.args.contenthash, index: Number(l.args.index) };
        const i = v.findIndex((x) => x.index === entry.index);
        if (i >= 0) v[i] = entry;
        else {
          v.push(entry);
          v.sort((a, b) => a.index - b.index);
        }
      } else if (l.eventName === 'TagSet') {
        if (l.args.tag === 'latest') s.card.latest = l.args.version;
        else if (l.args.tag === 'quickbeam') s.card.quickbeam = l.args.version;
      }
    }
    await refreshAndSave(touched, before);
    await kv.set(cursorKey(ns, controller), String(to + 1n));
    next = to + 1n;
  }

  // retry earlier failures that this run did not already try
  const retry = new Set<string>();
  const before = new Map<string, string>();
  for (const [name, p] of Object.entries(pending)) {
    if (tried.has(name) || p.attempts >= MAX_ATTEMPTS) continue;
    const { s } = await load(name);
    before.set(name, JSON.stringify(s));
    retry.add(name);
  }
  if (retry.size) await refreshAndSave(retry, before);
}

/** Fixed key order and no undefined fields, so stored cards compare by JSON. */
const canonical = (c: PackageCard): PackageCard => {
  const out: PackageCard = { ns: c.ns, name: c.name, categories: c.categories, versions: c.versions };
  if (c.shortDescription) out.shortDescription = c.shortDescription;
  if (c.avatarCid) out.avatarCid = c.avatarCid;
  if (c.latest !== undefined) out.latest = c.latest;
  if (c.quickbeam !== undefined) out.quickbeam = c.quickbeam;
  return out;
};

const latestContenthash = (card: PackageCard, v: VersionEntry[]): Hex | undefined =>
  card.latest === undefined ? undefined : v.find((x) => x.version === card.latest)?.contenthash;

/**
 * The card fields from a release's `dappnode_package.json` and `avatar.png`. The manifest is untrusted input:
 * only `shortDescription` and `categories` are read, bounded. A missing, oversized or unparsable file gives
 * empty fields; a gateway failure throws.
 */
export async function readManifest(contenthash: Hex, o: IpfsReadOptions): Promise<{ shortDescription?: string; categories: string[]; avatarCid?: string }> {
  const root = releaseCid(contenthash);
  if (!root) return { categories: [] }; // not an IPFS directory (e.g. Swarm): nothing to read
  const capped = <T>(p: Promise<T>) => p.catch((e) => (e instanceof TooLargeError ? undefined : Promise.reject(e)));
  const file = await capped(fetchVerifiedFile(root, 'dappnode_package.json', MAX_MANIFEST_BYTES, o));
  const avatar = await capped(fetchVerifiedFile(root, 'avatar.png', MAX_AVATAR_BYTES, o));
  return { ...parseManifest(file?.bytes), ...(avatar && isPng(avatar.bytes) ? { avatarCid: avatar.cid.toString() } : {}) };
}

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

async function eachLimit<T>(items: T[], limit: number, f: (x: T) => Promise<void>) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await f(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
}

/** The cron body for the server: reads env, runs one pass, logs (redacted) instead of throwing. */
export async function runPackageIndex(env: Env, kv: KvLike, opts: { log?: (m: string) => void; fetch?: typeof fetch } = {}): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const url = env('RPC_URL_ARB');
  const secrets = url ? [url] : [];
  try {
    if (!url) return log('package-index: skipped: RPC_URL_ARB not set');
    const controllers: Partial<Record<Ns, Address>> = {};
    for (const ns of NAMESPACES) {
      const a = env(CONTROLLER_ENV[ns]);
      if (a && isAddress(a)) controllers[ns] = a;
      else if (a) log(`package-index: ${CONTROLLER_ENV[ns]} is not an address`);
    }
    const from = env('PACKAGE_INDEX_FROM_BLOCK');
    const fromBlock = from && /^\d+$/.test(from) ? BigInt(from) : 0n;
    const client = createPublicClient({ transport: http(url, { timeout: 30_000, retryCount: 2 }) });
    const { updated } = await refreshPackageIndex({
      kv,
      client,
      controllers,
      fromBlock,
      ipfs: { gateway: env('IPFS_GATEWAY') ?? DEFAULT_GATEWAY, fetch: opts.fetch, timeoutMs: 20_000 },
      log,
      secrets,
    });
    log(`package-index: ${updated} package(s) updated`);
  } catch (e) {
    log(`package-index: failed: ${redact(String((e as Error)?.message ?? e), secrets)}`);
  }
}

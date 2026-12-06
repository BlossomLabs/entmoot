// Package routes over the package index (a cache: the UI labels it "from Entmoot's index"), and avatars
// served only after their bytes are verified against the CID in the URL.
import { Hono } from 'hono';
import { CID } from 'multiformats/cid';
import { type Address, isAddress } from 'viem';
import { redact } from '../../gateway/app.ts';
import type { Env } from '../../gateway/rollup.ts';
import { DEFAULT_GATEWAY, TooLargeError, fetchVerifiedFile, isPng } from '../ipfs.ts';
import type { KvLike } from '../kv.ts';
import { CONTROLLER_ENV, MAX_AVATAR_BYTES, type Ns, type StoredCard, type VersionEntry, avatarKey, cardKey, cardsPrefix, versionsPrefix } from './index-job.ts';

export type PackageRoutesOptions = { kv?: KvLike; fetch?: typeof fetch; log?: boolean; ipfsTimeoutMs?: number };

const isNs = (x: string | undefined): x is Ns => x === 'dnp' || x === 'public';
const PACKAGE_NAME = /^[a-z0-9-]{1,63}$/;
const CID_STRING = /^[a-zA-Z0-9]{1,128}$/;
const SHA2_256 = 0x12;
const DAG_PB = 0x70;
const RAW = 0x55;
const AVATAR_HEADERS = { 'x-content-type-options': 'nosniff' };

export function packageRoutes(env: Env, opts: PackageRoutesOptions = {}): Hono {
  const app = new Hono();
  const controller = (ns: Ns): Address | undefined => {
    const a = env(CONTROLLER_ENV[ns]);
    return a && isAddress(a) ? a : undefined;
  };

  app.get('/packages', async (c) => {
    const ns = c.req.query('ns');
    if (!isNs(ns)) return c.json({ message: 'ns must be dnp or public' }, 400);
    if (!opts.kv) return c.json({ message: 'index unavailable' }, 503);
    const ctl = controller(ns);
    if (!ctl) return c.json([]);
    const cards = [];
    for await (const e of opts.kv.list<StoredCard>({ prefix: cardsPrefix(ns, ctl) })) cards.push(e.value.card);
    cards.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return c.json(cards);
  });

  app.get('/packages/:ns/:name', async (c) => {
    const { ns, name } = c.req.param();
    if (!isNs(ns)) return c.json({ message: 'ns must be dnp or public' }, 400);
    if (!PACKAGE_NAME.test(name)) return c.json({ message: 'not found' }, 404);
    if (!opts.kv) return c.json({ message: 'index unavailable' }, 503);
    const ctl = controller(ns);
    const stored = ctl ? (await opts.kv.get<StoredCard>(cardKey(ns, ctl, name))).value : null;
    if (!ctl || !stored) return c.json({ message: 'not found' }, 404);
    const versionsList: VersionEntry[] = [];
    for await (const e of opts.kv.list<VersionEntry>({ prefix: versionsPrefix(ns, ctl, name) })) versionsList.push(e.value);
    versionsList.sort((a, b) => a.index - b.index);
    return c.json({ ...stored.card, versionsList });
  });

  app.get('/avatar/:cid', async (c) => {
    const raw = c.req.param('cid');
    let cid: CID;
    try {
      if (!CID_STRING.test(raw)) throw new Error();
      cid = CID.parse(raw);
    } catch {
      return c.json({ message: 'invalid CID' }, 400, AVATAR_HEADERS);
    }
    if (cid.multihash.code !== SHA2_256 || (cid.code !== DAG_PB && cid.code !== RAW)) return c.json({ message: 'unsupported CID' }, 400, AVATAR_HEADERS);
    // only avatars the index has seen: this is not a general IPFS proxy
    if (!opts.kv || !(await opts.kv.get(avatarKey(cid))).value) return c.json({ message: 'not found' }, 404, AVATAR_HEADERS);
    let file: Awaited<ReturnType<typeof fetchVerifiedFile>>;
    try {
      file = await fetchVerifiedFile(cid, '', MAX_AVATAR_BYTES, {
        gateway: env('IPFS_GATEWAY') ?? DEFAULT_GATEWAY,
        fetch: opts.fetch,
        timeoutMs: opts.ipfsTimeoutMs ?? 15_000,
      });
    } catch (e) {
      if (e instanceof TooLargeError) return c.json({ message: 'image too large' }, 413, AVATAR_HEADERS);
      if (opts.log) console.error('avatar', redact(String((e as Error)?.message ?? e), []));
      return c.json({ message: 'could not fetch a verified image' }, 502, AVATAR_HEADERS);
    }
    if (file.kind === 'absent') return c.json({ message: 'not found' }, 404, AVATAR_HEADERS);
    if (!isPng(file.bytes)) return c.json({ message: 'not a PNG image' }, 415, AVATAR_HEADERS);
    return new Response(file.bytes, {
      headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, immutable', ...AVATAR_HEADERS },
    });
  });

  return app;
}

// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import * as dagPB from '@ipld/dag-pb';
import { UnixFS } from 'ipfs-unixfs';
import type { CID } from 'multiformats/cid';
import { Ipfs, bytes } from '../../test/app/ipfs-fixture.ts';
import { downloadFile, parseManifest, releaseFiles, releaseManifest } from './release.ts';

const enc = (o: unknown) => JSON.stringify(o);

/** A sink that records what it was given and how it ended. `delay` makes each write slow (backpressure). */
function sink(delay = 0) {
  const s = { chunks: [] as Uint8Array[], written: 0, closed: false, aborted: false as unknown, inWrite: 0, peakWrites: 0 };
  const stream = new WritableStream<Uint8Array>(
    {
      async write(c) {
        s.inWrite++;
        s.peakWrites = Math.max(s.peakWrites, s.inWrite);
        if (delay) await new Promise((r) => setTimeout(r, delay));
        s.chunks.push(c);
        s.written += c.length;
        s.inWrite--;
      },
      close() {
        s.closed = true;
      },
      abort(reason) {
        s.aborted = reason ?? true;
      },
    },
    { highWaterMark: 1 },
  );
  const joined = () => {
    const out = new Uint8Array(s.written);
    let at = 0;
    for (const c of s.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  return { s, stream, joined };
}

let ipfs: Ipfs;
beforeEach(() => {
  ipfs = new Ipfs();
});
const o = () => ({ fetch: ipfs.fetch, gateway: 'https://gw.test' });
const RAW = 0x55;

/** A hand-made UnixFS file node; `blockSizes` defaults to the children's real sizes. */
function fileNode(links: { cid: CID; size: number }[], blockSizes?: bigint[]): Uint8Array {
  return dagPB.encode({
    Data: new UnixFS({ type: 'file', blockSizes: blockSizes ?? links.map((l) => BigInt(l.size)) }).marshal(),
    Links: links.map((l) => ({ Hash: l.cid, Tsize: l.size })),
  });
}
/** A hand-made UnixFS directory node. */
function dirNode(entries: { name: string; cid: CID; size: number }[]): Uint8Array {
  return dagPB.encode(dagPB.prepare({ Data: new UnixFS({ type: 'directory' }).marshal(), Links: entries.map((e) => ({ Name: e.name, Hash: e.cid, Tsize: e.size })) }));
}
/** Downloads `cid` into a recording sink; resolves to the error (or undefined) and the sink state. */
async function download(cid: CID) {
  const { s, stream } = sink();
  const err = await downloadFile(cid.toString(), 'f.bin', () => {}, new AbortController().signal, { ...o(), sink: stream }).then(
    () => undefined,
    (e) => e as Error,
  );
  return { err, s };
}

describe('releaseFiles', () => {
  it('lists the files of the verified directory with their UnixFS sizes and CIDs', async () => {
    const r = await ipfs.release({ 'dappnode_package.json': enc({ name: 'prysm' }), 'image.tar.xz': bytes(300_000, 1), 'avatar.png': bytes(10, 2) });
    const files = await releaseFiles(r.dir.toString(), o());
    expect(files).toEqual([
      { name: 'avatar.png', size: 10, cid: r.files['avatar.png'].toString() },
      { name: 'dappnode_package.json', size: enc({ name: 'prysm' }).length, cid: r.files['dappnode_package.json'].toString() },
      { name: 'image.tar.xz', size: 300_000, cid: r.files['image.tar.xz'].toString() },
    ]);
  });

  it.each([
    ['a control character', 'bell\u0007.txt'],
    ['a C1 control character', 'x\u0085.txt'],
    ['a right-to-left override', 'image\u202Egnp.exe'],
    ['a bidi isolate', 'a\u2066b.txt'],
  ])('rejects a directory entry name with %s', async (_, name) => {
    const leaf = await ipfs.put(new TextEncoder().encode('x'), RAW);
    const dir = await ipfs.put(dirNode([{ name: 'ok.txt', cid: leaf, size: 1 }, { name, cid: leaf, size: 1 }]));
    await expect(releaseFiles(dir.toString(), o())).rejects.toThrow(/unsafe name/);
  });

  it('works for a CIDv0 directory', async () => {
    const r = await ipfs.release({ 'a.txt': 'hello' }, { rawLeaves: false });
    const v0 = r.dir.toV0().toString();
    expect((await releaseFiles(v0, o())).map((f) => f.name)).toEqual(['a.txt']);
  });

  it('rejects a directory block that does not match its CID', async () => {
    const r = await ipfs.release({ 'a.txt': 'hello' });
    ipfs.tampered.add(Ipfs.key(r.dir));
    await expect(releaseFiles(r.dir.toString(), o())).rejects.toThrow(/does not match its CID/);
  });

  it('rejects a file root block that does not match its CID (sizes come from verified blocks)', async () => {
    const r = await ipfs.release({ 'big.bin': bytes(600_000, 3) }, { rawLeaves: true });
    ipfs.tampered.add(Ipfs.key(r.files['big.bin']));
    await expect(releaseFiles(r.dir.toString(), o())).rejects.toThrow(/does not match its CID/);
  });

  it('rejects something that is not a CID', async () => {
    await expect(releaseFiles('not-a-cid', o())).rejects.toThrow();
  });
});

describe('releaseManifest', () => {
  it('reads only the allow-listed manifest fields, typed and capped', async () => {
    const manifest = {
      name: 'prysm.dnp.dappnode.eth',
      shortDescription: '  Prysm consensus client  ',
      description: 'x'.repeat(50_000),
      categories: ['Blockchain', 42, '', 'y'.repeat(500), 'ETH'],
      links: { homepage: 'https://prysm.example', ui: 'javascript:alert(1)', api: 'http://api.example', bad: 7 },
      upstreamVersion: 'v5.0.4',
      upstream: [{ repo: 'OffchainLabs/prysm', version: 'v5.0.4', arg: 'UPSTREAM_VERSION' }, { repo: 5 }, 'nope'],
      author: 'DAppNode Association <admin@dappnode.io>',
      license: 'GPL-3.0',
      backup: [{ name: 'x' }],
      __proto__x: 1,
    };
    const r = await ipfs.release({ 'dappnode_package.json': enc(manifest) });
    const m = await releaseManifest(r.dir.toString(), o());
    expect(Object.keys(m).sort()).toEqual(['author', 'categories', 'description', 'license', 'links', 'shortDescription', 'upstream', 'upstreamVersion']);
    expect(m.shortDescription).toBe('Prysm consensus client');
    expect(m.description!.length).toBeLessThanOrEqual(10_000);
    expect(m.categories).toEqual(['Blockchain', 'ETH']);
    expect(m.links).toEqual({ homepage: 'https://prysm.example/', api: 'http://api.example/' });
    expect(m.upstream).toEqual([{ repo: 'OffchainLabs/prysm', version: 'v5.0.4' }]);
    expect(m.upstreamVersion).toBe('v5.0.4');
    expect(m.license).toBe('GPL-3.0');
  });

  it('omits missing or wrongly typed fields', () => {
    expect(parseManifest(new TextEncoder().encode(enc({ shortDescription: 5, categories: 'x', links: [], author: {} })))).toEqual({});
  });

  it('rejects input that is not a JSON object', () => {
    expect(() => parseManifest(new TextEncoder().encode('[1,2]'))).toThrow();
    expect(() => parseManifest(new TextEncoder().encode('{'))).toThrow();
  });

  it('rejects a manifest whose blocks do not match their CIDs', async () => {
    const r = await ipfs.release({ 'dappnode_package.json': enc({ shortDescription: 'x' }) });
    ipfs.tampered.add(Ipfs.key(r.files['dappnode_package.json']));
    await expect(releaseManifest(r.dir.toString(), o())).rejects.toThrow(/does not match its CID/);
  });

  it('fails when the release has no dappnode_package.json', async () => {
    const r = await ipfs.release({ 'a.txt': 'x' });
    await expect(releaseManifest(r.dir.toString(), o())).rejects.toThrow(/dappnode_package\.json/);
  });
});

describe('downloadFile', () => {
  it('streams the verified file to the sink, with progress, then closes it', async () => {
    const data = bytes(1_000_000, 4);
    // small leaves so the file DAG has two levels of links
    const r = await ipfs.release({ 'image.tar.xz': data }, { chunk: 4096 });
    const { s, stream, joined } = sink();
    const progress: [number, number][] = [];
    await downloadFile(r.files['image.tar.xz'].toString(), 'image.tar.xz', (done, total) => progress.push([done, total]), new AbortController().signal, { ...o(), sink: stream });
    expect(s.closed).toBe(true);
    expect(joined()).toEqual(data);
    expect(progress.at(-1)).toEqual([data.length, data.length]);
    for (let i = 1; i < progress.length; i++) expect(progress[i][0]).toBeGreaterThan(progress[i - 1][0]);
  });

  it('works with dag-pb leaves and when the gateway omits duplicate blocks (dups=n)', async () => {
    const data = new Uint8Array(200_000); // all zeros: every leaf is the same block
    const r = await ipfs.release({ 'zeros.bin': data }, { chunk: 4096, rawLeaves: false });
    ipfs.dropDuplicates = true;
    const { s, stream, joined } = sink();
    await downloadFile(r.files['zeros.bin'].toString(), 'zeros.bin', () => {}, new AbortController().signal, { ...o(), sink: stream });
    expect(s.closed).toBe(true);
    expect(joined()).toEqual(data);
    // the omitted duplicates were fetched again as single raw blocks
    expect(ipfs.requests.filter((r) => r.includes('format=raw')).length).toBeGreaterThan(0);
  });

  it('a block that does not match its CID fails the download and aborts the sink (never closed)', async () => {
    const data = bytes(100_000, 5);
    const r = await ipfs.release({ 'f.bin': data }, { chunk: 4096 });
    // tamper the last leaf: earlier bytes already went to the sink, so the sink must be aborted, not closed
    const leaves = [...ipfs.blocks.values()].filter((b) => b.cid.code === 0x55 && b.bytes.length === 100_000 % 4096);
    expect(leaves).toHaveLength(1);
    ipfs.tampered.add(Ipfs.key(leaves[0].cid));
    const { s, stream } = sink();
    await expect(
      downloadFile(r.files['f.bin'].toString(), 'f.bin', () => {}, new AbortController().signal, { ...o(), sink: stream }),
    ).rejects.toThrow(/does not match its CID/);
    expect(s.closed).toBe(false);
    expect(s.aborted).toBeTruthy();
  });

  it('abort mid-stream stops promptly, never holding more than a few chunks in flight', async () => {
    const size = 4 * 1024 * 1024;
    const r = await ipfs.release({ 'image.tar.xz': bytes(size, 6) }, { chunk: 64 * 1024 });
    ipfs.chunkSize = 16 * 1024;
    const totalChunks = Math.ceil(size / ipfs.chunkSize);
    const { s, stream } = sink(1);
    const ac = new AbortController();
    // in flight: body chunks pulled from the gateway whose bytes have not reached the sink yet
    let peak = 0;
    ipfs.onPull = (n) => {
      peak = Math.max(peak, n - Math.floor(s.written / ipfs.chunkSize));
    };
    let abortedAt = 0;
    const p = downloadFile(
      r.files['image.tar.xz'].toString(),
      'image.tar.xz',
      (done) => {
        if (done >= size / 4 && !ac.signal.aborted) {
          ac.abort();
          abortedAt = ipfs.pulled;
        }
      },
      ac.signal,
      { ...o(), sink: stream },
    );
    const err = await p.catch((e) => e);
    expect(err?.name).toBe('AbortError');
    // prompt: at most one more chunk after the abort, body cancelled, sink aborted
    expect(ipfs.pulled - abortedAt).toBeLessThanOrEqual(1);
    expect(ipfs.pulled).toBeLessThan(totalChunks / 2);
    expect(ipfs.cancelled).toBeGreaterThanOrEqual(1);
    expect(s.closed).toBe(false);
    expect(s.aborted).toBeTruthy();
    // never buffered: a 64 KiB leaf is 4 body chunks; the peak stays near that, far below the file's 256 chunks
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(8);
    expect(s.peakWrites).toBe(1);
  });

  it('refuses a save name with control or bidi characters', async () => {
    const r = await ipfs.release({ 'f.bin': bytes(10, 7) });
    for (const name of ['a\u202Eexe.txt', 'a\nb', 'a\u2069b']) {
      const { s, stream } = sink();
      await expect(downloadFile(r.files['f.bin'].toString(), name, () => {}, new AbortController().signal, { ...o(), sink: stream })).rejects.toThrow(/unsafe file name/);
      expect(s.written).toBe(0);
    }
    expect(ipfs.requests).toEqual([]);
  });

  it('an already aborted signal does nothing', async () => {
    const r = await ipfs.release({ 'f.bin': bytes(10, 7) });
    const ac = new AbortController();
    ac.abort();
    const { s, stream } = sink();
    await expect(downloadFile(r.files['f.bin'].toString(), 'f.bin', () => {}, ac.signal, { ...o(), sink: stream })).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.written).toBe(0);
    expect(s.closed).toBe(false);
  });
});

describe('CAR verifier fails closed', () => {
  it('a block the walk did not expect yet (out of order, never seen) is refused', async () => {
    const r = await ipfs.release({ 'f.bin': bytes(20_000, 8) }, { chunk: 4096 });
    // swap the first two leaves: each is a valid block, but not the one the walk asks for
    ipfs.carBlocks = (b) => [b[0], b[2], b[1], ...b.slice(3)];
    const { err, s } = await download(r.files['f.bin']);
    expect(err?.message).toMatch(/where .* was expected/);
    expect(s.closed).toBe(false);
    expect(s.aborted).toBeTruthy();
  });

  it('a truncated CAR is refused and the sink aborted', async () => {
    const r = await ipfs.release({ 'f.bin': bytes(100_000, 9) }, { chunk: 4096 });
    ipfs.truncateCar = 100;
    const { err, s } = await download(r.files['f.bin']);
    expect(err).toBeInstanceOf(Error);
    expect(s.closed).toBe(false);
    expect(s.aborted).toBeTruthy();
  });

  it('a CAR missing its last block is refused', async () => {
    const r = await ipfs.release({ 'f.bin': bytes(100_000, 10) }, { chunk: 4096 });
    ipfs.carBlocks = (b) => b.slice(0, -1);
    const { err, s } = await download(r.files['f.bin']);
    expect(err?.message).toMatch(/missing from the gateway response/);
    expect(s.closed).toBe(false);
  });

  it('a root that declares more bytes than its leaves hold is refused', async () => {
    const a = await ipfs.put(bytes(10, 1), RAW);
    const b = await ipfs.put(bytes(10, 2), RAW);
    const root = await ipfs.put(fileNode([{ cid: a, size: 10 }, { cid: b, size: 10 }], [10n, 20n]));
    const { err, s } = await download(root);
    expect(err?.message).toMatch(/does not match its UnixFS size/);
    expect(s.closed).toBe(false);
    expect(s.aborted).toBeTruthy();
  });

  it('a root that declares fewer bytes than its leaves hold is refused', async () => {
    const a = await ipfs.put(bytes(10, 3), RAW);
    const b = await ipfs.put(bytes(10, 4), RAW);
    const root = await ipfs.put(fileNode([{ cid: a, size: 10 }, { cid: b, size: 10 }], [10n, 5n]));
    const { err, s } = await download(root);
    expect(err?.message).toMatch(/larger than its UnixFS size/);
    expect(s.closed).toBe(false);
  });

  it('a file DAG nested deeper than 8 is refused', async () => {
    let cid = await ipfs.put(bytes(10, 5), RAW);
    for (let i = 0; i < 10; i++) cid = await ipfs.put(fileNode([{ cid, size: 10 }]));
    const { err } = await download(cid);
    expect(err?.message).toMatch(/deeper than 8/);
  });

  it('a repeated zero-data subtree cannot make the walk run away (block cap)', async () => {
    const empty = await ipfs.put(new Uint8Array(0), RAW);
    const x = await ipfs.put(fileNode(Array.from({ length: 40 }, () => ({ cid: empty, size: 0 }))));
    const root = await ipfs.put(fileNode(Array.from({ length: 40 }, () => ({ cid: x, size: 0 }))));
    // fileSize 0, so at most ~1024 blocks may be walked; this DAG has 1 + 40 + 1600
    const { err, s } = await download(root);
    expect(err?.message).toMatch(/more than \d+ blocks/);
    expect(s.closed).toBe(false);
  });

  it('a CAR section over the block cap is refused before it is read', async () => {
    const big = await ipfs.put(new Uint8Array(5 * 1024 * 1024), RAW);
    const { err } = await download(big);
    expect(err).toBeInstanceOf(Error);
    // a 64 KiB body chunk at a time: reading the 5 MiB section would take 80 pulls
    expect(ipfs.pulled).toBeLessThanOrEqual(4);
  });
});

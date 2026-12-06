// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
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

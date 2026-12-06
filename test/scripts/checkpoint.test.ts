import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BEACON_URL, fetchCheckpoint, runCheckpoint, writeCheckpoint } from '../../scripts/checkpoint';

const ROOT = '0x4232db57354ddacec40adda0a502f7732ede19ba0687482a1e15ad20e5e7d1e7';

function beacon(body: unknown, status = 200) {
  return vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify(body), { status }));
}

const finality = {
  data: {
    previous_justified: { epoch: '100', root: '0x' + '11'.repeat(32) },
    current_justified: { epoch: '101', root: '0x' + '22'.repeat(32) },
    finalized: { epoch: '100', root: ROOT },
  },
};

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('fetchCheckpoint', () => {
  it('reads the finalized checkpoint root and its slot from the beacon API', async () => {
    const f = beacon(finality);
    const cp = await fetchCheckpoint('https://beacon.test/', f, () => new Date('2026-12-06T12:00:00Z'));
    expect(cp).toEqual({ root: ROOT, slot: 3200, fetchedAt: '2026-12-06T12:00:00.000Z' });
    expect(String(f.mock.calls[0]![0])).toBe('https://beacon.test/eth/v1/beacon/states/head/finality_checkpoints');
  });

  it('keeps the query string of the beacon URL (M1)', async () => {
    const f = beacon(finality);
    await fetchCheckpoint('https://beacon.test/base?key=secret', f);
    expect(String(f.mock.calls[0]![0])).toBe('https://beacon.test/base/eth/v1/beacon/states/head/finality_checkpoints?key=secret');
    await fetchCheckpoint('https://beacon.test/base/?key=secret', f);
    expect(String(f.mock.calls[1]![0])).toBe('https://beacon.test/base/eth/v1/beacon/states/head/finality_checkpoints?key=secret');
  });

  it('rejects an HTTP error without echoing the URL', async () => {
    const err = await fetchCheckpoint('https://beacon.test/?key=secret', beacon({}, 503)).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('503');
    expect((err as Error).message).not.toContain('secret');
  });

  it.each([
    ['a malformed root', { data: { finalized: { epoch: '100', root: '0x1234' } } }],
    ['a zero root', { data: { finalized: { epoch: '0', root: '0x' + '00'.repeat(32) } } }],
    ['a missing epoch', { data: { finalized: { root: ROOT } } }],
  ])('rejects %s', async (_name, body) => {
    await expect(fetchCheckpoint('https://beacon.test', beacon(body))).rejects.toThrow(/checkpoint/i);
  });
});

describe('writeCheckpoint', () => {
  it('writes the JSON with the root and slot', () => {
    dir = mkdtempSync(join(tmpdir(), 'checkpoint-'));
    const file = join(dir, 'generated', 'checkpoint.json');
    writeCheckpoint(file, { root: ROOT, slot: 3200, fetchedAt: '2026-12-06T12:00:00.000Z' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ root: ROOT, slot: 3200, fetchedAt: '2026-12-06T12:00:00.000Z' });
  });
});

describe('runCheckpoint', () => {
  function run(env: Record<string, string | undefined>) {
    dir = mkdtempSync(join(tmpdir(), 'checkpoint-'));
    const file = join(dir, 'checkpoint.json');
    const f = beacon(finality);
    const lines: string[] = [];
    return runCheckpoint({ env, fetchFn: f, file, log: (l) => lines.push(l) }).then(() => ({ f, lines, file }));
  }

  it('defaults to a public checkpoint-sync provider and says so', async () => {
    const { f, lines, file } = await run({});
    expect(DEFAULT_BEACON_URL).toBe('https://sync-mainnet.beaconcha.in');
    expect(String(f.mock.calls[0]![0]).startsWith(DEFAULT_BEACON_URL + '/eth/v1/')).toBe(true);
    expect(lines.join('\n')).toMatch(/default public provider.*sync-mainnet\.beaconcha\.in/);
    expect(JSON.parse(readFileSync(file, 'utf8')).root).toBe(ROOT);
  });

  it('uses CHECKPOINT_BEACON_URL when set and never prints it', async () => {
    const { f, lines } = await run({ CHECKPOINT_BEACON_URL: 'https://beacon.test/?key=secret' });
    expect(String(f.mock.calls[0]![0]).startsWith('https://beacon.test/')).toBe(true);
    const out = lines.join('\n');
    expect(out).toMatch(/CHECKPOINT_BEACON_URL/);
    expect(out).not.toContain('secret');
    expect(out).not.toContain('beacon.test');
  });

  it('treats an empty CHECKPOINT_BEACON_URL as unset', async () => {
    const { f } = await run({ CHECKPOINT_BEACON_URL: '' });
    expect(String(f.mock.calls[0]![0]).startsWith(DEFAULT_BEACON_URL)).toBe(true);
  });
});

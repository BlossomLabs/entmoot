import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchReviewsBatch } from './reviews-api';

afterEach(() => vi.unstubAllGlobals());

describe('fetchReviewsBatch', () => {
  it('asks for all contenthashes in one request', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ '0xaa': { reviews: 1, covered: true, openClaims: 0 } })));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchReviewsBatch(['0xAA', '0xbb'])).toEqual({ '0xaa': { reviews: 1, covered: true, openClaims: 0 } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe('/api/reviews?ch=0xaa&ch=0xbb');
  });

  it('splits many contenthashes into requests of at most 50 and about 4 KB each, and merges the answers', async () => {
    const chs = Array.from({ length: 120 }, (_, i) => `0xe30101701220${i.toString(16).padStart(64, '0')}`);
    const fetch = vi.fn(async (url: string) => {
      const asked = new URL(url, 'http://x').searchParams.getAll('ch');
      return new Response(JSON.stringify(Object.fromEntries(asked.map((c) => [c, { reviews: 1, covered: false, openClaims: 0 }]))));
    });
    vi.stubGlobal('fetch', fetch);
    const out = await fetchReviewsBatch(chs);
    expect(Object.keys(out).sort()).toEqual([...chs].sort());
    expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const [url] of fetch.mock.calls as unknown as [string][]) {
      expect(url.length).toBeLessThanOrEqual(4096);
      expect(new URL(url, 'http://x').searchParams.getAll('ch').length).toBeLessThanOrEqual(50);
    }
  });
});

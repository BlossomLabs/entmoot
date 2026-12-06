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
});

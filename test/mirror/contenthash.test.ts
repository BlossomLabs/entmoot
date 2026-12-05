import { CID } from 'multiformats/cid';
import { bytesToHex } from 'viem';
import { describe, expect, test } from 'vitest';
import { contentURIToContenthash } from '../../mirror/contenthash';

const V0 = 'QmRAQB6YaCyidP37UdDnjFY5vQuiBrcqdyoW1CuDgwxkD4';
const EXPECT = '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f';

describe('contentURIToContenthash', () => {
  test('CIDv0 in all accepted forms', () => {
    expect(contentURIToContenthash(`/ipfs/${V0}`)).toBe(EXPECT);
    expect(contentURIToContenthash(`ipfs://${V0}`)).toBe(EXPECT);
    expect(contentURIToContenthash(V0)).toBe(EXPECT);
  });
  test('CIDv1', () => {
    const v1 = CID.parse(V0).toV1();
    expect(contentURIToContenthash(`/ipfs/${v1.toString()}`)).toBe('0xe301' + bytesToHex(v1.bytes).slice(2));
  });
  test('swarm', () => {
    const h = 'ab'.repeat(32);
    expect(contentURIToContenthash(`/bzz/${h}`)).toBe(`0xe40101fa011b20${h}`);
  });
  test.each([
    '/ipfs/QmPnJBoKy2NiLk9dNsFSmDh7CN46i',
    '/ipfs/QmUsr5QakLqxmmjAC88Xg2UfWPMBydQKEtADjWAhgqsVn',
    `/ipfs/${V0}ª`,
    '',
    '/bzz/abcd',
  ])('invalid %j', (u) => {
    expect(contentURIToContenthash(u)).toBeNull();
  });
});

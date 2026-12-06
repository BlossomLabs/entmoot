// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkpointAgeWarning, parseCheckpoint } from './checkpoint';

const ROOT = '0x4232db57354ddacec40adda0a502f7732ede19ba0687482a1e15ad20e5e7d1e7';
const cp = (fetchedAt: string) => ({ root: ROOT, slot: 3200, fetchedAt }) as const;

describe('parseCheckpoint (I1)', () => {
  it('accepts a well-formed checkpoint', () => {
    expect(parseCheckpoint(cp('2026-12-06T00:00:00.000Z'))).toEqual(cp('2026-12-06T00:00:00.000Z'));
  });
  it.each([
    ['an empty root', { ...cp('2026-12-06T00:00:00.000Z'), root: '' }],
    ['a malformed root', { ...cp('2026-12-06T00:00:00.000Z'), root: '0x1234' }],
    ['a zero root', { ...cp('2026-12-06T00:00:00.000Z'), root: '0x' + '00'.repeat(32) }],
    ['a bad slot', { ...cp('2026-12-06T00:00:00.000Z'), slot: -1 }],
    ['a bad date', cp('yesterday')],
    ['no object', null],
  ])('rejects %s', (_n, value) => {
    expect(() => parseCheckpoint(value)).toThrow(/checkpoint/i);
  });
});

describe('checkpointAgeWarning (M4)', () => {
  const now = new Date('2026-12-20T00:00:00.000Z');
  it('is silent for a checkpoint up to 14 days old', () => {
    expect(checkpointAgeWarning(cp('2026-12-06T00:00:00.000Z'), now)).toBeUndefined();
  });
  it('warns for an older one', () => {
    expect(checkpointAgeWarning(cp('2026-12-05T23:59:59.000Z'), now)).toMatch(/14 days/);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, stringToBytes } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { reportHash, runReportHash } from '../../scripts/report-hash';

const dirs: string[] = [];
const file = (bytes: Uint8Array | string) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-hash-'));
  dirs.push(dir);
  const p = join(dir, 'report.md');
  writeFileSync(p, bytes);
  return p;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('report-hash', () => {
  it('hashes the raw bytes, trailing newlines included', () => {
    expect(reportHash(file('report\n\n'))).toBe(keccak256(stringToBytes('report\n\n')));
  });

  it('hashes a file that starts with "0x" as text, never as hex', () => {
    // cast keccak < file would parse this content as the two bytes 0xabcd
    expect(reportHash(file('0xabcd'))).toBe(keccak256(stringToBytes('0xabcd')));
    expect(reportHash(file('0xabcd'))).not.toBe(keccak256('0xabcd'));
  });

  it('hashes binary and large files', () => {
    const big = new Uint8Array(200 * 1024).map((_, i) => i % 251);
    expect(reportHash(file(big))).toBe(keccak256(big));
  });

  it('prints the hash for one file argument and refuses anything else', () => {
    const out: string[] = [];
    const p = file('x');
    expect(runReportHash([p], (l) => out.push(l))).toBe(0);
    expect(out).toEqual([keccak256(stringToBytes('x'))]);
    const err: string[] = [];
    expect(runReportHash([], () => {}, (l) => err.push(l))).toBe(2);
    expect(err.join('\n')).toMatch(/usage/i);
  });
});

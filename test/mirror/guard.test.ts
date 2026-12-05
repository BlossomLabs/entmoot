import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { assertLiveAllowed } from '../../mirror/sync';

const full = { MIRROR_KEY: '0x01', REGISTRY_DNP: '0x01', REGISTRY_PUBLIC: '0x02' } as Record<string, string>;
const cli = join(import.meta.dirname, '../../mirror/cli.ts');
// fake env values and unroutable RPCs: a refusal must happen before any network access
const run = (args: string[], env: Record<string, string>) =>
  spawnSync('bun', [cli, ...args], { env: { PATH: process.env.PATH!, RPC_URL_MAINNET: 'http://127.0.0.1:1', RPC_URL_ARB: 'http://127.0.0.1:1', ...env }, encoding: 'utf8', timeout: 20_000 });

describe('live guard', () => {
  test('assertLiveAllowed', () => {
    expect(() => assertLiveAllowed((k) => full[k], false)).toThrow(/--yes/);
    expect(() => assertLiveAllowed((k) => ({ ...full, REGISTRY_PUBLIC: '' })[k], true)).toThrow(/REGISTRY_PUBLIC/);
    expect(() => assertLiveAllowed((k) => full[k], true)).not.toThrow();
  });
  for (const args of [['sync'], ['import', '--live']]) {
    test(`cli ${args.join(' ')} without --yes refuses`, () => {
      const r = run(args, full);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('refused to broadcast');
    });
    test(`cli ${args.join(' ')} without env refuses`, () => {
      const r = run([...args, '--yes'], {});
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('missing: MIRROR_KEY, REGISTRY_DNP, REGISTRY_PUBLIC');
    });
  }
});

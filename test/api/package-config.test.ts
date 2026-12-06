// M4: the package index and its API default to the recorded Arbitrum One controllers, like the review index.
import { describe, expect, it } from 'vitest';
import arbitrum from '../../contracts/deployments/arbitrum.json' with { type: 'json' };
import { createServer } from '../../api/app.ts';
import { cardKey, packageIndexConfig } from '../../api/packages/index-job.ts';
import { memoryKv } from './memory-kv.ts';

const none = (_k: string): string | undefined => undefined;
const OTHER = '0x00000000000000000000000000000000000000d1';

describe('package index configuration (M4)', () => {
  it('defaults both controllers and the start block to contracts/deployments/arbitrum.json', () => {
    const c = packageIndexConfig(none);
    expect(c.controllers).toEqual({ dnp: arbitrum.dnpController, public: arbitrum.publicController });
    expect(c.fromBlock).toBe(BigInt(arbitrum.fromBlock));
  });

  it('env overrides win; with an overridden controller the start block defaults to 0', () => {
    const c = packageIndexConfig((k) => ({ PACKAGE_CONTROLLER_DNP: OTHER })[k]);
    expect(c.controllers).toEqual({ dnp: OTHER, public: arbitrum.publicController });
    expect(c.fromBlock).toBe(0n);
    expect(packageIndexConfig((k) => ({ PACKAGE_CONTROLLER_DNP: OTHER, PACKAGE_INDEX_FROM_BLOCK: '42' })[k]).fromBlock).toBe(42n);
    expect(packageIndexConfig((k) => ({ PACKAGE_INDEX_FROM_BLOCK: '7' })[k]).fromBlock).toBe(7n);
  });

  it('an env value that is not an address leaves that namespace out and says so', () => {
    const c = packageIndexConfig((k) => ({ PACKAGE_CONTROLLER_PUBLIC: 'nope' })[k]);
    expect(c.controllers).toEqual({ dnp: arbitrum.dnpController });
    expect(c.errors.join('\n')).toMatch(/PACKAGE_CONTROLLER_PUBLIC is not an address/);
  });

  it('GET /api/packages reads the default controller\'s cards when PACKAGE_CONTROLLER_* are unset', async () => {
    const kv = memoryKv();
    const card = { ns: 'dnp', name: 'prysm', categories: [], versions: 1 };
    await kv.set(cardKey('dnp', arbitrum.dnpController as `0x${string}`, 'prysm'), { card });
    const server = createServer(none, { kv });
    const res = await server.request('/api/packages?ns=dnp');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([card]);
    expect((await server.request('/api/packages/dnp/prysm')).status).toBe(200);
  });
});

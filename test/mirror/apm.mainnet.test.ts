import { createPublicClient, http, isAddressEqual } from 'viem';
import { mainnet } from 'viem/chains';
import { describe, expect, test } from 'vitest';
import { readApm } from '../../mirror/apm';

const RPC = process.env.RPC_URL_MAINNET;

describe.skipIf(!RPC)('readApm (mainnet)', () => {
  test('prysm and livepeer', async () => {
    if (!RPC) return console.log('skipped: RPC_URL_MAINNET not set');
    const client = createPublicClient({ chain: mainnet, transport: http(RPC) });
    const { packages: pkgs } = await readApm(client, { only: ['prysm', 'livepeer'] });
    const prysm = pkgs.find((p) => p.namespace === 'dnp' && p.name === 'prysm')!;
    expect(prysm.versions.length).toBeGreaterThanOrEqual(58);
    expect(prysm.versions[0].version).toBe('1.0.0');
    expect(prysm.versions[0].contenthash).toMatch(/^0xe301/);
    const lp = pkgs.find((p) => p.name === 'livepeer' && p.namespace === 'dnp')!;
    const ens = await client.getEnsAddress({ name: 'livepeer.dnp.dappnode.eth' });
    expect(isAddressEqual(lp.repo, ens!)).toBe(true);
  });
});

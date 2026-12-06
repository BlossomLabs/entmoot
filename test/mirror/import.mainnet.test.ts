// The mirror's fork dry run against real APM data: reads a few real packages from APM on Ethereum mainnet,
// imports them into PackageControllers deployed on an anvil fork of Arbitrum One (same topology as
// contracts/script/DeployL2Names.s.sol) and verifies every contenthash byte for byte against APM.
// Needs RPC_URL_MAINNET and RPC_URL_ARB (environment or the git-ignored .env); skips without them.
// Nothing is broadcast to a live network: the only writes go to the local anvil fork.
import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';
import { describe, expect, test } from 'vitest';
import { importOnFork } from '../../mirror/fork';

const RPC_L1 = process.env.RPC_URL_MAINNET;
const RPC_L2 = process.env.RPC_URL_ARB;
const NAMES = ['prysm', 'livepeer', 'geth'];

const suite = RPC_L1 && RPC_L2 ? describe : describe.skip;
const title = 'mirror import --fork on real APM data';

suite(RPC_L1 && RPC_L2 ? title : `${title} — skipped: set RPC_URL_MAINNET and RPC_URL_ARB`, () => {
  test(`imports ${NAMES.join(', ')} into the package controllers and verifies byte for byte`, async () => {
    const client = createPublicClient({ chain: mainnet, transport: http(RPC_L1) });
    const r = await importOnFork({ mainnet: client, forkUrl: RPC_L2!, chunk: 64, only: NAMES, log: () => {} });
    const imported = r.packages.filter((p) => NAMES.includes(p.name));
    expect(imported.length).toBeGreaterThanOrEqual(NAMES.length);
    const prysm = imported.find((p) => p.namespace === 'dnp' && p.name === 'prysm')!;
    expect(prysm.versions.length).toBeGreaterThanOrEqual(58);
    expect(r.versionsWritten).toBeGreaterThanOrEqual(58);
    // every APM contenthash and `latest` read back from the package resolvers, byte for byte
    expect(r.mismatches).toEqual([]);
    expect(r.verified.versions).toBeGreaterThanOrEqual(58);
    expect(r.verified.packages).toBeGreaterThanOrEqual(NAMES.length);
    // the bot's next pass has nothing to do
    expect(r.replan).toEqual([]);
  }, 600_000);
});

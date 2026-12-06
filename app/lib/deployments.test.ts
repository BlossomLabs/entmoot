// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import arbitrum from '../../contracts/deployments/arbitrum.json';
import mainnetApp from '../../contracts/deployments/mainnet.app.json';
import { loadDeployment } from './deployments';

const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

const local = {
  universalResolver: a(1),
  ensResolver: a(2),
  dnpController: a(3),
  publicController: a(4),
  reviewRegistry: a(5),
  bountyPool: a(6),
  reputation: a(7),
  identity: a(8),
  usdc: a(9),
  fromBlock: 1234,
};

describe('loadDeployment', () => {
  it('builds the local profile from local.json', () => {
    const d = loadDeployment('local', { local });
    expect(d).toEqual({
      l1: { universalResolver: a(1), ensResolver: a(2) },
      l2: {
        dnpController: a(3),
        publicController: a(4),
        reviewRegistry: a(5),
        bountyPool: a(6),
        reputation: a(7),
        identity: a(8),
        usdc: a(9),
        fromBlock: 1234n,
      },
      names: { dnp: 'dnp.dappnode.blossomlabs.eth', public: 'public.dappnode.blossomlabs.eth' },
    });
  });

  it('builds the mainnet profile from mainnet.app.json (L1) and arbitrum.json (L2)', () => {
    const { universalResolver, ensResolver, ...l2 } = local;
    const d = loadDeployment('mainnet', { 'mainnet.app': { chainId: 1, universalResolver, ensResolver }, arbitrum: l2 });
    expect(d.l1.ensResolver).toBe(a(2));
    expect(d.l2.usdc).toBe(a(9));
  });

  it('builds the mainnet profile from the recorded deployment files', () => {
    const d = loadDeployment('mainnet', { 'mainnet.app': mainnetApp, arbitrum });
    expect(d.l1).toEqual({ universalResolver: getAddress(mainnetApp.universalResolver), ensResolver: getAddress(mainnetApp.ensResolver) });
    expect(d.l2.bountyPool).toBe(getAddress(arbitrum.bountyPool));
    expect(d.l2.fromBlock).toBe(BigInt(arbitrum.fromBlock));
    expect(mainnetApp.gatewayUrl).toBe('https://entmoot.blossom.deno.net/arb');
    expect(mainnetApp.name).toBe('dappnode.blossomlabs.eth');
  });

  it('refuses an L1 file recorded for another chain', () => {
    const { universalResolver, ensResolver, ...l2 } = local;
    expect(() => loadDeployment('mainnet', { 'mainnet.app': { chainId: 11155111, universalResolver, ensResolver }, arbitrum: l2 })).toThrow(
      /mainnet\.app\.json.*chainId 11155111.*expected 1/,
    );
  });

  it('has no default Universal Resolver: a missing one is an error naming the profile', () => {
    const { universalResolver: _, ...rest } = local;
    expect(() => loadDeployment('local', { local: rest })).toThrow(/universalResolver.*profile "local"/);
  });

  it('names the profile and the missing file when a deployment does not exist yet', () => {
    const { universalResolver, ensResolver } = local;
    expect(() => loadDeployment('mainnet', { 'mainnet.app': { universalResolver, ensResolver } })).toThrow(
      /"mainnet".*contracts\/deployments\/arbitrum\.json/,
    );
    expect(() => loadDeployment('local', {})).toThrow(/"local".*contracts\/deployments\/local\.json/);
  });

  it('rejects an unknown profile', () => {
    expect(() => loadDeployment('sepolia' as never, { local })).toThrow(/sepolia/);
  });

  it('rejects a missing or malformed address, naming the field', () => {
    expect(() => loadDeployment('local', { local: { ...local, bountyPool: '0x12' } })).toThrow(/bountyPool/);
    const { usdc: _, ...noUsdc } = local;
    expect(() => loadDeployment('local', { local: noUsdc })).toThrow(/usdc/);
  });
});

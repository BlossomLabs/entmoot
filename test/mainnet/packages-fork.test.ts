// Packages on the new L2 stack: an anvil fork of Ethereum mainnet (real ENSv2, real UniversalResolverV2)
// and an anvil fork of Arbitrum One with the package tree deployed on it (test/mainnet/forks.ts): root R
// with `dnp` and `public`, one PackageController each. dappnode.blossomlabs.eth is configured by
// impersonating the real blossomlabs.eth owner (read from ENSv2, never hard-coded), and packages
// (prysm; mev-boost in both namespaces) resolve through the real UniversalResolverV2. Nothing is
// broadcast.
//
// Wiring note: the fork points blossomlabs.eth itself at our resolver and configures
// dappnode.blossomlabs.eth there (the owner of blossomlabs.eth can redirect its descendants). The
// production wiring (a subregistry with `dappnode` registered) is a runbook step.
//
// Package data are fixtures: the real APM import onto the new stack is the mirror's (Task 8).
// Needs RPC_URL_MAINNET and RPC_URL_ARB. Skipped otherwise.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type Address, type Hex, isAddressEqual, parseAbi, zeroAddress } from 'viem';
import { type PackageTree, abis, deployPackageTree, dnsEncode } from '../e2e/setup';
import { ENS, forkDescribe, startForks } from './forks';

const ROOT = 'dappnode.blossomlabs.eth';
const DNP = `dnp.${ROOT}`;
const PUBLIC = `public.${ROOT}`;
const CH = {
  prysm100: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f',
  prysm101: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f20',
  mevDnp: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f21',
  mevPublic: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f22',
} as const satisfies Record<string, Hex>;

const urAbi = parseAbi(['function findResolver(bytes name) view returns (address, bytes32, uint256)']);

forkDescribe('packages: mainnet fork + package tree on an Arbitrum One fork', () => {
  let f: Awaited<ReturnType<typeof startForks>>;
  let tree: PackageTree;

  beforeAll(async () => {
    f = await startForks();
    const admin = await f.freshAccount('namespace-admin');
    const pkgAdmin = await f.freshAccount('prysm-admin');
    tree = await deployPackageTree(f.l2.ops, f.factory, ROOT, ['dnp', 'public'], admin);
    const pc = (ns: 'dnp' | 'public', functionName: string, args: unknown[], account = admin) =>
      f.l2.send({ address: tree.controllers[ns], abi: abis.packages, functionName, args, account });

    await pc('dnp', 'createPackage', ['prysm', pkgAdmin, []]);
    await pc('dnp', 'publishBatch', ['prysm', [
      { version: '1.0.0', contenthash: CH.prysm100 },
      { version: '1.0.1', contenthash: CH.prysm101 },
    ]], pkgAdmin);
    await pc('dnp', 'setTag', ['prysm', 'latest', '1.0.1'], pkgAdmin);
    await pc('dnp', 'setText', ['prysm', 'agent-endpoint[mcp]', 'https://prysm.example/mcp'], pkgAdmin);
    for (const [ns, ch] of [['dnp', CH.mevDnp], ['public', CH.mevPublic]] as const) {
      await pc(ns, 'createPackage', ['mev-boost', admin, []]);
      await pc(ns, 'publish', ['mev-boost', '1.0.0', ch]);
      await pc(ns, 'setTag', ['mev-boost', 'latest', '1.0.0']);
    }
    await pc('dnp', 'setNamespaceText', ['agent-context', 'DAppNode packages']);

    const owner = await f.takeEthName('blossomlabs');
    await f.setConfig(owner, ROOT, tree.root, zeroAddress);
  }, 600_000);

  afterAll(async () => {
    await f?.shutdown();
  });

  test('UniversalResolverV2 finds our resolver for the package names', async () => {
    const [found] = (await f.l1.client.readContract({
      address: ENS.universalResolver,
      abi: urAbi,
      functionName: 'findResolver',
      args: [dnsEncode(`prysm.${DNP}`)],
    })) as [Address, Hex, bigint];
    expect(isAddressEqual(found, f.resolver)).toBe(true);
  });

  for (const [pkg, ns, ch] of [['prysm', DNP, CH.prysm101], ['mev-boost', DNP, CH.mevDnp], ['mev-boost', PUBLIC, CH.mevPublic]] as const) {
    test(`${pkg}.${ns}: version name, latest and bare package name return the same contenthash`, async () => {
      const version = pkg === 'prysm' ? 'v1-0-1' : 'v1-0-0';
      expect(await f.contenthash(`${version}.${pkg}.${ns}`)).toBe(ch);
      expect(await f.contenthash(`latest.${pkg}.${ns}`)).toBe(ch);
      expect(await f.contenthash(`${pkg}.${ns}`)).toBe(ch);
    }, 300_000);
  }

  test('older versions stay addressable', async () => {
    expect(await f.contenthash(`v1-0-0.prysm.${DNP}`)).toBe(CH.prysm100);
  }, 300_000);

  test('text records: ENSIP-26 on the package name, namespace text', async () => {
    expect(await f.text(`prysm.${DNP}`, 'agent-endpoint[mcp]')).toBe('https://prysm.example/mcp');
    expect(await f.text(DNP, 'agent-context')).toBe('DAppNode packages');
    expect(await f.text(`latest.prysm.${DNP}`, 'version')).toBe('1.0.1');
  }, 300_000);

  test('unknown package resolves empty', async () => {
    expect(await f.contenthash(`not-a-real-package.${DNP}`)).toBe('0x');
  }, 300_000);
});

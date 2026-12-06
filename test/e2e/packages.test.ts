import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type Address, type Hex, decodeFunctionResult, encodeFunctionData, parseAbi, stringToHex, zeroAddress } from 'viem';
import { namehash } from 'viem/ens';
import { BATCH_GATEWAY, type Env, type PackageTree, WINDOW, abis, dnsEncode, expectRevert, launch } from './setup';

const profiles = parseAbi([
  'function contenthash(bytes32) view returns (bytes)',
  'function text(bytes32, string) view returns (string)',
]);
const gatewayAbi = parseAbi(['function proveRequest(bytes context, (bytes ops) req) returns (bytes)']);
const verifierAbi = parseAbi(['function getLatestContext() view returns (bytes)']);
const CH = {
  prysm100: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f',
  prysm101: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f20',
  mevDnp: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f21',
  mevPublic: '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f22',
} as const satisfies Record<string, Hex>;

const ROOT = 'dappnode.blossomlabs.eth';
const DNP = `dnp.${ROOT}`;
const PUBLIC = `public.${ROOT}`;

let env: Env;
let tree: PackageTree;

/** PackageController call by `account` (the namespace admin unless given), committed on L2. */
async function pc(ns: 'dnp' | 'public', functionName: string, args: unknown[], account?: Address) {
  await env.send({
    address: tree.controllers[ns],
    abi: abis.packages,
    functionName,
    args,
    account: account ?? env.accounts.alice,
  } as any);
  await env.commitL2();
}

beforeAll(async () => {
  env = await launch();
  const { alice, bob } = env.accounts;
  // L2: root R with `dnp` and `public` (namespace registries + namespace resolvers), one controller each,
  // alice namespace admin; bob is prysm's package admin. L1: dappnode.blossomlabs.eth serves R.
  tree = await env.newPackageTree(ROOT, ['dnp', 'public'], alice);
  await pc('dnp', 'createPackage', ['prysm', bob, []]);
  await pc('dnp', 'publishBatch', ['prysm', [
    { version: '1.0.0', contenthash: CH.prysm100 },
    { version: '1.0.1', contenthash: CH.prysm101 },
  ]], bob);
  await pc('dnp', 'setTag', ['prysm', 'latest', '1.0.1'], bob);
  await pc('dnp', 'setText', ['prysm', 'description', 'Prysm'], bob);
  for (const [ns, ch] of [['dnp', CH.mevDnp], ['public', CH.mevPublic]] as const) {
    await pc(ns, 'createPackage', ['mev-boost', alice, []]);
    await pc(ns, 'publish', ['mev-boost', '1.0.0', ch]);
    await pc(ns, 'setTag', ['mev-boost', 'latest', '1.0.0']);
  }
  await pc('dnp', 'setNamespaceText', ['agent-context', 'dnp agent context']);
  await env.registerEthSub('blossomlabs', 'dappnode', alice);
  await env.send({
    address: env.resolver,
    abi: abis.resolver,
    functionName: 'setConfig',
    args: [dnsEncode(ROOT), 0n, tree.root, zeroAddress, dnsEncode(ROOT), true, zeroAddress],
    account: alice,
  });
}, 120_000);
afterAll(async () => {
  await env?.shutdown();
});

async function contenthash(name: string): Promise<Hex> {
  const data = encodeFunctionData({ abi: profiles, functionName: 'contenthash', args: [namehash(name)] });
  const [result] = (await env.client.readContract({
    address: env.ur, abi: abis.ur, functionName: 'resolveWithGateways',
    args: [dnsEncode(name), data, [BATCH_GATEWAY]],
  })) as [Hex, Address];
  return decodeFunctionResult({ abi: profiles, functionName: 'contenthash', data: result }) as Hex;
}
const text = (name: string, key: string) =>
  env.client.getEnsText({ name, key, universalResolverAddress: env.ur, strict: true });

describe('package resolution through storage proofs (ENSv2 package tree on L2)', () => {
  test('exact version', async () => {
    expect(await contenthash(`v1-0-0.prysm.${DNP}`)).toBe(CH.prysm100);
    expect(await contenthash(`v1-0-1.prysm.${DNP}`)).toBe(CH.prysm101);
  });

  test('version name, latest and bare package name return the same contenthash, and follow setTag', async () => {
    expect(await contenthash(`v1-0-1.prysm.${DNP}`)).toBe(CH.prysm101);
    expect(await contenthash(`latest.prysm.${DNP}`)).toBe(CH.prysm101);
    expect(await contenthash(`prysm.${DNP}`)).toBe(CH.prysm101);
    await pc('dnp', 'setTag', ['prysm', 'latest', '1.0.0'], env.accounts.bob);
    expect(await contenthash(`latest.prysm.${DNP}`)).toBe(CH.prysm100);
    expect(await contenthash(`prysm.${DNP}`)).toBe(CH.prysm100);
    // the version itself never moves
    expect(await contenthash(`v1-0-1.prysm.${DNP}`)).toBe(CH.prysm101);
    await pc('dnp', 'setTag', ['prysm', 'latest', '1.0.1'], env.accounts.bob);
    expect(await contenthash(`prysm.${DNP}`)).toBe(CH.prysm101);
  });

  test('other tags (quickbeam) resolve like latest without moving the package name', async () => {
    await pc('dnp', 'setTag', ['prysm', 'quickbeam', '1.0.0'], env.accounts.bob);
    expect(await contenthash(`quickbeam.prysm.${DNP}`)).toBe(CH.prysm100);
    expect(await text(`quickbeam.prysm.${DNP}`, 'version')).toBe('1.0.0');
    expect(await contenthash(`prysm.${DNP}`)).toBe(CH.prysm101);
  });

  test('same package name differs per namespace', async () => {
    expect(await contenthash(`mev-boost.${DNP}`)).toBe(CH.mevDnp);
    expect(await contenthash(`mev-boost.${PUBLIC}`)).toBe(CH.mevPublic);
    expect(await contenthash(`v1-0-0.mev-boost.${PUBLIC}`)).toBe(CH.mevPublic);
  });

  test('text records: package and namespace', async () => {
    expect(await text(`prysm.${DNP}`, 'description')).toBe('Prysm');
    expect(await text(DNP, 'agent-context')).toBe('dnp agent context');
    expect(await text(PUBLIC, 'agent-context')).toBeNull();
  });

  test('ENSIP-26 agent text records on the package name', async () => {
    const { bob } = env.accounts;
    await pc('dnp', 'setText', ['prysm', 'agent-context', 'Ethereum consensus client'], bob);
    await pc('dnp', 'setText', ['prysm', 'agent-endpoint[mcp]', 'https://prysm.example/mcp'], bob);
    await pc('dnp', 'setText', ['prysm', 'agent-endpoint[a2a]', 'https://prysm.example/a2a'], bob);
    expect(await text(`prysm.${DNP}`, 'agent-context')).toBe('Ethereum consensus client');
    expect(await text(`prysm.${DNP}`, 'agent-endpoint[mcp]')).toBe('https://prysm.example/mcp');
    expect(await text(`prysm.${DNP}`, 'agent-endpoint[a2a]')).toBe('https://prysm.example/a2a');
    expect(await text(`prysm.${DNP}`, 'agent-endpoint[web]')).toBeNull();
  });

  test('version and tag text records', async () => {
    const { bob } = env.accounts;
    await pc('dnp', 'setVersionText', ['prysm', '1.0.0', 'notes', 'first release'], bob);
    await pc('dnp', 'setVersionText', ['prysm', '1.0.1', 'security', 'audited by agent 7'], bob);
    expect(await text(`v1-0-0.prysm.${DNP}`, 'notes')).toBe('first release');
    expect(await text(`v1-0-1.prysm.${DNP}`, 'security')).toBe('audited by agent 7');
    expect(await text(`v1-0-0.prysm.${DNP}`, 'security')).toBeNull();
    // a tag name carries its own records: `version` (maintained by setTag) points at the version name
    expect(await text(`latest.prysm.${DNP}`, 'version')).toBe('1.0.1');
    await pc('dnp', 'setTagText', ['prysm', 'latest', 'notes', 'stable channel'], bob);
    expect(await text(`latest.prysm.${DNP}`, 'notes')).toBe('stable channel');
    expect(await text(`v9-9-9.prysm.${DNP}`, 'notes')).toBeNull();
    expect(await text(`nightly.prysm.${DNP}`, 'notes')).toBeNull();
  });

  test('unknown package or version resolves empty', async () => {
    expect(await contenthash(`nope.${DNP}`)).toBe('0x');
    expect(await contenthash(`v9-9-9.prysm.${DNP}`)).toBe('0x');
    expect(await text(`nope.${DNP}`, 'description')).toBeNull();
  });

  test('recovery: lookups unchanged; the new admin can holder-override, the old one cannot', async () => {
    const { alice, bob, carol } = env.accounts;
    const PRYSM = `prysm.${DNP}`;
    const before = await Promise.all([
      contenthash(PRYSM),
      contenthash(`latest.prysm.${DNP}`),
      contenthash(`v1-0-0.prysm.${DNP}`),
      text(PRYSM, 'description'),
    ]);
    await pc('dnp', 'recoverPackage', ['prysm', carol], alice);
    await env.mine(WINDOW + 1n); // proofs of the old token can't be used any more
    const after = await Promise.all([
      contenthash(PRYSM),
      contenthash(`latest.prysm.${DNP}`),
      contenthash(`v1-0-0.prysm.${DNP}`),
      text(PRYSM, 'description'),
    ]);
    expect(after).toEqual(before);
    expect(after).toEqual([CH.prysm101, CH.prysm101, CH.prysm100, 'Prysm']);

    const [verifier, req, urls] = (await env.client.readContract({
      address: env.resolver, abi: abis.resolver, functionName: 'holderRequest', args: [dnsEncode(PRYSM)],
    })) as [Address, { ops: Hex }, string[]];
    const context = await env.client.readContract({ address: verifier, abi: verifierAbi, functionName: 'getLatestContext' });
    const res = await fetch(urls[0], {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sender: env.resolver, data: encodeFunctionData({ abi: gatewayAbi, functionName: 'proveRequest', args: [context, req] }) }),
    });
    const { data: proof } = (await res.json()) as { data: Hex };
    const write = async (account: Address, value: string) =>
      env.send({
        address: env.resolver,
        abi: abis.resolver,
        functionName: 'setOverridesAsHolder',
        args: [dnsEncode(PRYSM), [{ record: { kind: 1, coinType: 0n, key: 'url' }, value: stringToHex(value) }], (await env.now()) + 3600n, proof],
        account,
      });
    await expectRevert(write(bob, 'old-admin'), 'NotHolder', [carol]);
    await write(carol, 'https://new-admin.example');
    expect(await text(PRYSM, 'url')).toBe('https://new-admin.example');
  });
});

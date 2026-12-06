import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type Address, type Hex, decodeFunctionResult, encodeFunctionData, keccak256, parseAbi, stringToBytes, zeroAddress } from 'viem';
import { namehash } from 'viem/ens';
import { BATCH_GATEWAY, type Env, OWNER_TOKEN_ROLES, abis, dnsEncode, launch } from './setup';

const profiles = parseAbi([
  'function contenthash(bytes32) view returns (bytes)',
  'function text(bytes32, string) view returns (string)',
]);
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
let prysmRepo: Address;

beforeAll(async () => {
  env = await launch();
  const { alice } = env.accounts;
  const factory = await env.deploy('PackageRegistryFactory');

  async function deployRegistry(name: string) {
    const args = [name, alice, alice] as const;
    const { result } = await env.client.simulateContract({
      address: factory, abi: abis.pkgFactory, functionName: 'deployRegistry', args, account: alice,
    });
    await env.send({ address: factory, abi: abis.pkgFactory, functionName: 'deployRegistry', args, account: alice });
    return result as Address;
  }
  const dnp = await deployRegistry(DNP);
  const pub = await deployRegistry(PUBLIC);

  async function newPackage(registry: Address, name: string, versions: { version: string; contenthash: Hex }[], latest: string) {
    await env.send({
      address: registry, abi: abis.pkgRegistry, functionName: 'newPackageWithVersions',
      args: [name, alice, alice, 0n, versions, latest], account: alice,
    });
    return (await env.client.readContract({
      address: registry, abi: abis.pkgRegistry, functionName: 'repoByLabel',
      args: [keccak256(stringToBytes(name))],
    })) as Address;
  }
  prysmRepo = await newPackage(dnp, 'prysm', [
    { version: '1.0.0', contenthash: CH.prysm100 },
    { version: '1.0.1', contenthash: CH.prysm101 },
  ], '1.0.1');
  await env.send({ address: prysmRepo, abi: abis.pkgRepo, functionName: 'setText', args: ['description', 'Prysm'], account: alice });
  await env.send({ address: prysmRepo, abi: abis.pkgRepo, functionName: 'setText', args: ['agent-endpoint[mcp]', 'https://prysm.example/mcp'], account: alice });
  await newPackage(dnp, 'mev-boost', [{ version: '1.0.0', contenthash: CH.mevDnp }], '1.0.0');
  await newPackage(pub, 'mev-boost', [{ version: '1.0.0', contenthash: CH.mevPublic }], '1.0.0');
  await env.send({ address: dnp, abi: abis.pkgRegistry, functionName: 'setText', args: ['agent-context', 'dnp agent context'], account: alice });

  const pkgResolver = await env.deploy('UnruggablePackageResolver', [
    env.verifier,
    [{ label: 'dnp', registry: dnp }, { label: 'public', registry: pub }],
  ]);
  // blossomlabs.eth -> user registry; register `dappnode` there with the package resolver
  const userRegistry = await env.registerEth('blossomlabs', alice);
  await env.send({
    address: userRegistry, abi: abis.permissioned, functionName: 'register',
    args: ['dappnode', alice, zeroAddress, pkgResolver, OWNER_TOKEN_ROLES, (await env.now()) + 365n * 24n * 3600n],
    account: alice,
  });
  await env.commitL2();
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

describe('package resolution through storage proofs', () => {
  test('exact version', async () => {
    expect(await contenthash(`v1-0-0.prysm.${DNP}`)).toBe(CH.prysm100);
    expect(await contenthash(`v1-0-1.prysm.${DNP}`)).toBe(CH.prysm101);
  });

  test('latest tag and bare package follow setTag', async () => {
    expect(await contenthash(`latest.prysm.${DNP}`)).toBe(CH.prysm101);
    expect(await contenthash(`prysm.${DNP}`)).toBe(CH.prysm101);
    await env.send({ address: prysmRepo, abi: abis.pkgRepo, functionName: 'setTag', args: ['latest', '1.0.0'], account: env.accounts.alice });
    await env.commitL2();
    expect(await contenthash(`latest.prysm.${DNP}`)).toBe(CH.prysm100);
    expect(await contenthash(`prysm.${DNP}`)).toBe(CH.prysm100);
  });

  test('same package name differs per namespace', async () => {
    const a = await contenthash(`mev-boost.${DNP}`);
    const b = await contenthash(`mev-boost.${PUBLIC}`);
    expect(a).toBe(CH.mevDnp);
    expect(b).toBe(CH.mevPublic);
  });

  test('text records: package, namespace, agent endpoint', async () => {
    expect(await text(`prysm.${DNP}`, 'description')).toBe('Prysm');
    expect(await text(DNP, 'agent-context')).toBe('dnp agent context');
    expect(await text(`prysm.${DNP}`, 'agent-endpoint[mcp]')).toBe('https://prysm.example/mcp');
  });

  test('version text records: by version name and through a tag', async () => {
    const { alice } = env.accounts;
    await env.send({ address: prysmRepo, abi: abis.pkgRepo, functionName: 'setVersionText', args: ['1.0.0', 'notes', 'first release'], account: alice });
    await env.send({ address: prysmRepo, abi: abis.pkgRepo, functionName: 'setVersionText', args: ['1.0.1', 'security', 'audited by agent 7'], account: alice });
    await env.commitL2();
    expect(await text(`v1-0-0.prysm.${DNP}`, 'notes')).toBe('first release');
    expect(await text(`v1-0-1.prysm.${DNP}`, 'security')).toBe('audited by agent 7');
    expect(await text(`v1-0-0.prysm.${DNP}`, 'security')).toBeNull();
    // `latest` points at 1.0.0 after the setTag above; move it to 1.0.1 and read through the tag
    await env.send({ address: prysmRepo, abi: abis.pkgRepo, functionName: 'setTag', args: ['latest', '1.0.1'], account: alice });
    await env.commitL2();
    expect(await text(`latest.prysm.${DNP}`, 'security')).toBe('audited by agent 7');
    expect(await text(`latest.prysm.${DNP}`, 'notes')).toBeNull();
    expect(await text(`v9-9-9.prysm.${DNP}`, 'notes')).toBeNull();
    expect(await text(`nightly.prysm.${DNP}`, 'notes')).toBeNull();
  });

  test('unknown package or version resolves empty', async () => {
    expect(await contenthash(`nope.${DNP}`)).toBe('0x');
    expect(await contenthash(`v9-9-9.prysm.${DNP}`)).toBe('0x');
    expect(await text(`nope.${DNP}`, 'description')).toBeNull();
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type Address,
  type Hex,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  zeroAddress,
} from 'viem';
import { namehash } from 'viem/ens';
import { BATCH_GATEWAY, type Env, abis, dnsEncode, expectRevert, launch } from './setup';

const profiles = parseAbi([
  'function addr(bytes32) view returns (address)',
  'function addr(bytes32, uint256) view returns (bytes)',
  'function text(bytes32, string) view returns (string)',
  'function contenthash(bytes32) view returns (bytes)',
  'function multicall(bytes[]) view returns (bytes[])',
]);

const BOB = 'bob.example.eth';
const URL = 'https://bob.example';
const CONTENTHASH: Hex = '0xe301017012201234567890abcdef1234567890abcdef1234567890abcdef1234567890ab';

let env: Env;

beforeAll(async () => {
  env = await launch();
}, 120_000);
afterAll(async () => {
  await env?.shutdown();
});

function textCall(name: string, key: string): Hex {
  return encodeFunctionData({ abi: profiles, functionName: 'text', args: [namehash(name), key] });
}
function addrCall(name: string): Hex {
  return encodeFunctionData({ abi: profiles, functionName: 'addr', args: [namehash(name)] });
}
function contenthashCall(name: string): Hex {
  return encodeFunctionData({ abi: profiles, functionName: 'contenthash', args: [namehash(name)] });
}

/** UniversalResolverV2.resolveWithGateways(name, data, [local batch gateway]) -> raw result. */
async function urResolve(name: string, data: Hex): Promise<Hex> {
  const [result] = (await env.client.readContract({
    address: env.ur,
    abi: abis.ur,
    functionName: 'resolveWithGateways',
    args: [dnsEncode(name), data, [BATCH_GATEWAY]],
  })) as [Hex, Address];
  return result;
}

/** resolver.resolve(name, data) directly, CCIP-Read followed by viem. */
async function directResolve(name: string, data: Hex): Promise<Hex> {
  return (await env.client.readContract({
    address: env.resolver,
    abi: abis.resolver,
    functionName: 'resolve',
    args: [dnsEncode(name), data],
  })) as Hex;
}

async function l2(functionName: string, args: unknown[], account: Address = env.accounts.alice, address: Address = env.l2Registry) {
  await env.send({ address, abi: abis.l2Registry, functionName, args, account } as any);
  await env.commitL2();
}

async function setBobRecords() {
  const node = namehash(BOB);
  await l2('setText', [node, 'url', URL]);
  await l2('setAddr', [node, env.accounts.bob]);
  await l2('setContenthash', [node, CONTENTHASH]);
}

describe('resolution through storage proofs', () => {
  test('text/addr/contenthash from L2 through UniversalResolverV2', async () => {
    await setBobRecords();
    const { client, ur } = env;
    expect(await client.getEnsText({ name: BOB, key: 'url', universalResolverAddress: ur })).toBe(URL);
    expect(await client.getEnsAddress({ name: BOB, universalResolverAddress: ur })).toBe(env.accounts.bob);
    const ch = await urResolve(BOB, contenthashCall(BOB));
    expect(decodeFunctionResult({ abi: profiles, functionName: 'contenthash', data: ch })).toBe(CONTENTHASH);
  });

  test('single profiles go direct (ERC-7996), no batch gateway needed', async () => {
    await setBobRecords();
    const [result] = (await env.client.readContract({
      address: env.ur,
      abi: abis.ur,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(BOB), textCall(BOB, 'url'), []],
    })) as [Hex, Address];
    expect(decodeFunctionResult({ abi: profiles, functionName: 'text', data: result })).toBe(URL);
  });

  test('record version bump clears records', async () => {
    await setBobRecords();
    await l2('clearRecords', [namehash(BOB)]);
    const { client, ur } = env;
    // strict paths: a revert must throw, not read as "no record"
    const text = await urResolve(BOB, textCall(BOB, 'url'));
    expect(decodeFunctionResult({ abi: profiles, functionName: 'text', data: text })).toBe('');
    const addr = await urResolve(BOB, addrCall(BOB));
    expect(decodeFunctionResult({ abi: profiles, functionName: 'addr', args: [namehash(BOB)], data: addr })).toBe(
      zeroAddress,
    );
    expect(await client.getEnsText({ name: BOB, key: 'url', universalResolverAddress: ur, strict: true })).toBeNull();
    expect(await client.getEnsAddress({ name: BOB, universalResolverAddress: ur, strict: true })).toBeNull();
    const ch = await urResolve(BOB, contenthashCall(BOB));
    expect(decodeFunctionResult({ abi: profiles, functionName: 'contenthash', data: ch })).toBe('0x');
  });

  test('multicall mixes override and L2 in order', async () => {
    await setBobRecords();
    const node = namehash(BOB);
    await l2('setText', [node, 'avatar', 'l2-avatar']);
    // alice (ENSv2 owner of example.eth) overrides `url` only
    await env.send({
      address: env.resolver,
      abi: abis.resolver,
      functionName: 'setOverrides',
      args: [
        dnsEncode(BOB),
        [{ record: { kind: 1, coinType: 0n, key: 'url' }, value: '0x' + Buffer.from('https://override').toString('hex') }],
        (await env.now()) + 3600n,
      ],
      account: env.accounts.alice,
    });
    const calls = [textCall(BOB, 'avatar'), textCall(BOB, 'url'), addrCall(BOB), contenthashCall(BOB)];
    const expected = ['l2-avatar', 'https://override', env.accounts.bob, CONTENTHASH];
    const decodeAll = (results: readonly Hex[]) => [
      decodeAbiParameters([{ type: 'string' }], results[0])[0],
      decodeAbiParameters([{ type: 'string' }], results[1])[0],
      decodeAbiParameters([{ type: 'address' }], results[2])[0],
      decodeAbiParameters([{ type: 'bytes' }], results[3])[0],
    ];
    const multicall = encodeFunctionData({ abi: profiles, functionName: 'multicall', args: [calls] });

    // the resolver's own multicall handling (one proof for the L2 records, override merged in)
    const direct = await directResolve(BOB, multicall);
    const [directResults] = decodeAbiParameters([{ type: 'bytes[]' }], direct);
    expect(decodeAll(directResults)).toEqual(expected);

    // and through UniversalResolverV2 (which splits the multicall: the resolver advertises
    // ERC-7996 without RESOLVE_MULTICALL, so single calls go direct, multicalls via batch gateway)
    const viaUr = await urResolve(BOB, multicall);
    const [urResults] = decodeAbiParameters([{ type: 'bytes[]' }], viaUr);
    expect(decodeAll(urResults)).toEqual(expected);
  });

  test('unrelated baseNode reverts', async () => {
    const { alice } = env.accounts;
    await env.registerEth('other', alice);
    // a registry deployed for an unrelated name: its baseNode is namehash("foo.eth")
    const foreign = await env.deployL2Registry('foo.eth', alice);
    await env.send({
      address: env.resolver,
      abi: abis.resolver,
      functionName: 'setConfig',
      args: [dnsEncode('other.eth'), 0n, foreign, true, zeroAddress],
      account: alice,
    });
    await expectRevert(
      env.client.getEnsText({ name: 'x.other.eth', key: 'url', universalResolverAddress: env.ur, strict: true }),
      'BaseNodeMismatch',
      [namehash('foo.eth')],
    );
    await expectRevert(directResolve('x.other.eth', textCall('x.other.eth', 'url')), 'BaseNodeMismatch', [
      namehash('foo.eth'),
    ]);
  });

  test('this-name-only config does not answer descendants', async () => {
    const { alice } = env.accounts;
    await env.registerEth('solo', alice);
    const reg = await env.deployL2Registry('solo.eth', alice);
    await l2('setText', [namehash('solo.eth'), 'url', 'solo-url'], alice, reg);
    await l2('createSubnode', [namehash('solo.eth'), 'sub', env.accounts.bob, []], alice, reg);
    await l2('setText', [namehash('sub.solo.eth'), 'url', 'sub-url'], alice, reg);
    await env.send({
      address: env.resolver,
      abi: abis.resolver,
      functionName: 'setConfig',
      args: [dnsEncode('solo.eth'), 0n, reg, false, zeroAddress],
      account: alice,
    });
    const { client, ur } = env;
    expect(await client.getEnsText({ name: 'solo.eth', key: 'url', universalResolverAddress: ur })).toBe('solo-url');
    // descendant is uncovered: the resolver answers the empty encoding itself (no revert, no
    // OffchainLookup) — checked with a raw eth_call, which cannot follow CCIP-Read
    const subText = textCall('sub.solo.eth', 'url');
    const raw = (await client.request({
      method: 'eth_call',
      params: [
        {
          to: env.resolver,
          data: encodeFunctionData({
            abi: abis.resolver,
            functionName: 'resolve',
            args: [dnsEncode('sub.solo.eth'), subText],
          }),
        },
        'latest',
      ],
    })) as Hex;
    const [inner] = decodeAbiParameters([{ type: 'bytes' }], raw);
    expect(decodeFunctionResult({ abi: profiles, functionName: 'text', data: inner })).toBe('');
    // and through URv2 on strict paths
    const viaUr = await urResolve('sub.solo.eth', subText);
    expect(decodeFunctionResult({ abi: profiles, functionName: 'text', data: viaUr })).toBe('');
    expect(
      await client.getEnsText({ name: 'sub.solo.eth', key: 'url', universalResolverAddress: ur, strict: true }),
    ).toBeNull();
  });
});

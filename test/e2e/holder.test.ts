import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type Address, type Hex, encodeFunctionData, parseAbi, stringToHex } from 'viem';
import { labelhash, namehash } from 'viem/ens';
import { type Env, WINDOW, abis, dnsEncode, expectRevert, launch } from './setup';

const BOB = 'bob.example.eth';
const gatewayAbi = parseAbi(['function proveRequest(bytes context, (bytes ops) req) returns (bytes)']);
const verifierAbi = parseAbi(['function getLatestContext() view returns (bytes)']);

let env: Env;

beforeAll(async () => {
  env = await launch();
}, 120_000);
afterAll(async () => {
  await env?.shutdown();
});

/** What a dapp does for the holder path: holderRequest -> gateway proveRequest(latest context). */
async function fetchHolderProof(name: string): Promise<Hex> {
  const [verifier, req, urls] = (await env.client.readContract({
    address: env.resolver,
    abi: abis.resolver,
    functionName: 'holderRequest',
    args: [dnsEncode(name)],
  })) as [Address, { ops: Hex }, string[]];
  expect(urls).toEqual([env.gatewayUrl]);
  const context = await env.client.readContract({ address: verifier, abi: verifierAbi, functionName: 'getLatestContext' });
  const data = encodeFunctionData({ abi: gatewayAbi, functionName: 'proveRequest', args: [context, req] });
  const res = await fetch(urls[0], {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sender: env.resolver, data }),
  });
  if (!res.ok) throw new Error(`gateway ${res.status}: ${await res.text()}`);
  const { data: proof } = (await res.json()) as { data: Hex };
  return proof;
}

function urlWrite(value: string) {
  return [{ record: { kind: 1, coinType: 0n, key: 'url' }, value: stringToHex(value) }];
}

async function setAsHolder(account: Address, value: string, proof: Hex, name = BOB) {
  return env.send({
    address: env.resolver,
    abi: abis.resolver,
    functionName: 'setOverridesAsHolder',
    args: [dnsEncode(name), urlWrite(value), (await env.now()) + 3600n, proof],
    account,
  });
}

async function bobUrl() {
  return env.client.getEnsText({ name: BOB, key: 'url', universalResolverAddress: env.ur, strict: true });
}

async function tokenId(label: string): Promise<bigint> {
  return (await env.client.readContract({
    address: env.example.registry,
    abi: abis.permissioned,
    functionName: 'getTokenId',
    args: [BigInt(labelhash(label))],
  })) as bigint;
}

async function holderOf(label: string): Promise<Address> {
  return (await env.client.readContract({
    address: env.example.registry,
    abi: abis.permissioned,
    functionName: 'ownerOf',
    args: [await tokenId(label)],
  })) as Address;
}

describe('holder overrides with real proofs (ENSv2 token holder on L2)', () => {
  test('holder overrides with a real proof', async () => {
    await env.send({
      address: env.example.bobResolver,
      abi: abis.fpr,
      functionName: 'setText',
      args: [namehash(BOB), 'url', 'l2-url'],
      account: env.accounts.bob,
    });
    await env.commitL2();
    expect(await bobUrl()).toBe('l2-url');
    const proof = await fetchHolderProof(BOB);
    await setAsHolder(env.accounts.bob, 'holder-url', proof);
    expect(await bobUrl()).toBe('holder-url');
  });

  test('a proof fetched a while before the write still authorises it (write-time L1 clock)', async () => {
    // holderRequest embeds the L1 time at request time; setOverridesAsHolder re-builds the request
    // with the L1 time of the write block. The proof covers the same storage reads, so it verifies.
    const proof = await fetchHolderProof(BOB);
    const before = await env.now();
    await env.client.increaseTime({ seconds: 45 });
    await env.mine(3n); // still inside the verifier window
    expect((await env.now()) - before).toBeGreaterThanOrEqual(45n);
    await setAsHolder(env.accounts.bob, 'later-url', proof);
    expect(await bobUrl()).toBe('later-url');
  });

  test('former holder rejected after transfer', async () => {
    const { bob, carol } = env.accounts;
    await env.send({
      address: env.example.registry,
      abi: abis.permissioned,
      functionName: 'safeTransferFrom',
      args: [bob, carol, await tokenId('bob'), 1n, '0x'],
      account: bob,
    });
    await env.mine(WINDOW + 1n);
    const proof = await fetchHolderProof(BOB);
    await expectRevert(setAsHolder(bob, 'stale-bob', proof), 'NotHolder', [carol]);
    // the new holder can use the same kind of proof
    await setAsHolder(carol, 'carol-url', await fetchHolderProof(BOB));
    expect(await bobUrl()).toBe('carol-url');
  });

  test('holder proof older than window is rejected', async () => {
    const owner = await holderOf('bob');
    const proof = await fetchHolderProof(BOB);
    await env.mine(WINDOW + 1n);
    await expectRevert(setAsHolder(owner, 'too-old', proof), 'CommitTooOld');
  });

  test('after recovery: lookups unchanged, old holder rejected, new holder overrides', async () => {
    const { alice, dave } = env.accounts;
    const old = await holderOf('bob');
    const node = namehash(BOB);
    // the app writes bob's record while the name is connected
    await env.send({
      address: env.example.controller,
      abi: abis.names,
      functionName: 'setRecordsAsApp',
      args: ['bob', [encodeFunctionData({ abi: abis.fpr, functionName: 'setText', args: [node, 'description', 'kept across recovery'] })]],
      account: alice,
    });
    await env.commitL2();
    const description = () =>
      env.client.getEnsText({ name: BOB, key: 'description', universalResolverAddress: env.ur, strict: true });
    expect(await description()).toBe('kept across recovery');

    // the app (alice) recovers bob.example.eth to dave: fresh token, same resolver clone
    await env.send({
      address: env.example.controller,
      abi: abis.names,
      functionName: 'recoverName',
      args: ['bob', dave],
      account: alice,
    });
    await env.mine(WINDOW + 1n); // proofs of the old token can't be used any more
    expect(await holderOf('bob')).toBe(dave);
    expect(await description()).toBe('kept across recovery');

    const proof = await fetchHolderProof(BOB);
    await expectRevert(setAsHolder(old, 'old-holder', proof), 'NotHolder', [dave]);
    await setAsHolder(dave, 'dave-url', proof);
    expect(await bobUrl()).toBe('dave-url');
  });
});

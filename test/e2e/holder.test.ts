import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type Address, type Hex, encodeFunctionData, parseAbi, stringToHex } from 'viem';
import { namehash } from 'viem/ens';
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

async function setAsHolder(account: Address, value: string, proof: Hex) {
  return env.send({
    address: env.resolver,
    abi: abis.resolver,
    functionName: 'setOverridesAsHolder',
    args: [dnsEncode(BOB), urlWrite(value), (await env.now()) + 3600n, proof],
    account,
  });
}

async function bobUrl() {
  return env.client.getEnsText({ name: BOB, key: 'url', universalResolverAddress: env.ur, strict: true });
}

describe('holder overrides with real proofs', () => {
  test('holder overrides with a real proof', async () => {
    await env.send({
      address: env.l2Registry,
      abi: abis.l2Registry,
      functionName: 'setText',
      args: [namehash(BOB), 'url', 'l2-url'],
      account: env.accounts.alice,
    });
    await env.commitL2();
    expect(await bobUrl()).toBe('l2-url');
    const proof = await fetchHolderProof(BOB);
    await setAsHolder(env.accounts.bob, 'holder-url', proof);
    expect(await bobUrl()).toBe('holder-url');
  });

  test('former holder rejected after transfer', async () => {
    const { bob, carol } = env.accounts;
    await env.send({
      address: env.l2Registry,
      abi: abis.l2Registry,
      functionName: 'transferFrom',
      args: [bob, carol, BigInt(namehash(BOB))],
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
    const owner = (await env.client.readContract({
      address: env.l2Registry,
      abi: abis.l2Registry,
      functionName: 'ownerOf',
      args: [BigInt(namehash(BOB))],
    })) as Address;
    const proof = await fetchHolderProof(BOB);
    await env.mine(WINDOW + 1n);
    await expectRevert(setAsHolder(owner, 'too-old', proof), 'CommitTooOld');
  });
});

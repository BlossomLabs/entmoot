// The runbooks' `cast` commands, executed: the shell snippets are read from docs/packages-runbook.md (step 8.3,
// setConfig with the DNS-encoded name) and docs/reviews-runbook.md (step 6.1, the security-contact apex resolver
// with its role bitmap; 7.1, the seeded test release), turned from `cast send` into `cast calldata` (placeholders filled, signing flags
// dropped), run in bash, and the resulting calldata is sent on the local e2e harness (L1 ENSv2 + L2 tree on one
// anvil, proofs through the self-rollup gateway). If a runbook command changes, this test runs the new one.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CID } from 'multiformats/cid';
import { type Address, type Hex, decodeEventLog, decodeFunctionResult, encodeFunctionData, hexToBytes, parseAbi, toHex, zeroAddress } from 'viem';
import { namehash } from 'viem/ens';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { BATCH_GATEWAY, type Env, type PackageTree, abis, dnsEncode, launch } from './setup';

const ROOT = 'dappnode.blossomlabs.eth';
const CONTACT = 'mailto:security@example.org';
const CH: Hex = '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f';
/** ENSv2 PermissionedResolverLib: ROLE_SET_TEXT = 1 << 4, its admin bit 128 places higher. */
const ROLE_SET_TEXT = 1n << 4n;
const ROLE_SET_TEXT_ADMIN = ROLE_SET_TEXT << 128n;
const DOCS = join(import.meta.dirname, '../../docs');

/** The first ```sh block of `file` containing `marker`, as one shell script (line continuations joined). */
function snippet(file: string, marker: string): string {
  const md = readFileSync(join(DOCS, file), 'utf8');
  const blocks = [...md.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]);
  const b = blocks.find((x) => x.includes(marker));
  if (!b) throw new Error(`${file}: no sh block with ${marker}`);
  return b.replace(/\\\n\s*/g, '').replace(/^\s+/gm, '');
}

/** `cast send <target> …` -> `cast calldata …`, placeholders filled, signing flags dropped; runs it in bash. */
function calldata(script: string, fill: Record<string, string>): Hex {
  let s = script.replace(/cast send <[^>]+> /, 'cast calldata ').replace(/\s--(account|rpc-url) \S+/g, '');
  for (const [k, v] of Object.entries(fill)) s = s.replaceAll(k, v);
  expect(s, 'unfilled placeholder').not.toMatch(/<[^>]*>/);
  return execFileSync('bash', ['-c', s], { encoding: 'utf8' }).trim().split('\n').at(-1) as Hex;
}

let env: Env;
let tree: PackageTree;

beforeAll(async () => {
  env = await launch();
  const { alice } = env.accounts;
  // alice: the Safe (namespace admin) and the owner of dappnode.blossomlabs.eth (runbook step 8.1/8.2)
  tree = await env.newPackageTree(ROOT, ['dnp', 'public'], alice);
  for (const [functionName, args] of [
    ['createPackage', ['prysm', alice, []]],
    ['publish', ['prysm', '1.0.0', CH]],
    ['setTag', ['prysm', 'latest', '1.0.0']],
  ] as const) {
    await env.send({ address: tree.controllers.dnp, abi: abis.packages, functionName, args, account: alice } as any);
  }
  await env.registerEthSub('blossomlabs', 'dappnode', alice);
  await env.commitL2();
}, 120_000);
afterAll(async () => {
  await env?.shutdown();
});

const send = async (to: Address, data: Hex, account: Address) => {
  const r = await env.client.waitForTransactionReceipt({ hash: await env.client.sendTransaction({ to, data, account, chain: null } as any) });
  expect(r.status).toBe('success');
  return r;
};
const text = (name: string, key: string) => env.client.getEnsText({ name, key, universalResolverAddress: env.ur, strict: true });

describe('runbook cast commands', () => {
  test('the constants: N is dnsEncode(dappnode.blossomlabs.eth); the bitmap is ROLE_SET_TEXT | ROLE_SET_TEXT_ADMIN', () => {
    const n = snippet('packages-runbook.md', 'setConfig(').match(/^N=(0x[0-9a-f]+)/m)?.[1];
    expect(n).toBe(dnsEncode(ROOT));
    const bitmap = snippet('reviews-runbook.md', 'newResolver(').match(/<Safe> (0x[0-9a-f]+)/)?.[1];
    expect(BigInt(bitmap!)).toBe(ROLE_SET_TEXT | ROLE_SET_TEXT_ADMIN);
    expect(bitmap).toBe(toHex(ROLE_SET_TEXT | ROLE_SET_TEXT_ADMIN));
  });

  test('security-contact apex resolver (reviews-runbook 6.1) + setConfig (packages-runbook 8.3) resolve on L1', async () => {
    const { alice, bob } = env.accounts;
    // reviews-runbook 6.1: newResolver with the Safe as admin and the security-contact setter
    const r1 = await send(env.factory, calldata(snippet('reviews-runbook.md', 'newResolver('), { '<Safe>': alice, "'<contact, e.g. mailto:security@…>'": `'${CONTACT}'` }), bob);
    const created = r1.logs
      .map((l) => {
        try {
          return decodeEventLog({ abi: abis.factory, data: l.data, topics: l.topics }) as any;
        } catch {
          return undefined;
        }
      })
      .find((e) => e?.eventName === 'ResolverCreated');
    const apex = created.args.resolver as Address;
    const resolverAbi = parseAbi(['function text(bytes32 node, string key) view returns (string)', 'function setText(bytes32 node, string key, string value)']);
    expect(await env.client.readContract({ address: apex, abi: resolverAbi, functionName: 'text', args: [namehash(ROOT), 'security-contact'] })).toBe(CONTACT);

    // packages-runbook 8.3: setConfig from the owner of dappnode.blossomlabs.eth
    await send(env.resolver, calldata(snippet('packages-runbook.md', 'setConfig('), { '<root from arbitrum.l2names.json>': tree.root, '<apex resolver or 0x0000000000000000000000000000000000000000>': apex }), alice);
    await env.commitL2();
    expect(await text(ROOT, 'security-contact')).toBe(CONTACT);
    expect(await env.client.getEnsText({ name: `latest.prysm.dnp.${ROOT}`, key: 'version', universalResolverAddress: env.ur })).toBe('1.0.0');

    // the bitmap lets the Safe change the record later, and nobody else
    await env.send({ address: apex, abi: resolverAbi, functionName: 'setText', args: [namehash(ROOT), 'security-contact', 'mailto:new@example.org'], account: alice });
    await env.commitL2();
    expect(await text(ROOT, 'security-contact')).toBe('mailto:new@example.org');
    await expect(env.send({ address: apex, abi: resolverAbi, functionName: 'setText', args: [namehash(ROOT), 'security-contact', 'x'], account: bob })).rejects.toThrow();
  });

  test('reviews-runbook 7.1: the contenthash snippet and the Safe seeding `public/seeded` with publishers = []', async () => {
    const { alice } = env.accounts;
    const md = readFileSync(join(DOCS, 'reviews-runbook.md'), 'utf8');
    // the CIDv0 -> ENSIP-7 contenthash one-liner, run as written
    const cidV0 = CID.decode(hexToBytes(`0x${CH.slice(6)}`)).toV0().toString();
    const cmd = snippet('reviews-runbook.md', 'CID=<release CID>').replace('<release CID>', cidV0);
    expect(execFileSync('bash', ['-c', cmd], { encoding: 'utf8', cwd: join(import.meta.dirname, '../..') }).trim()).toBe(CH);
    // the three Safe calls, in the runbook's order, from the Safe (namespace admin and package admin), no publisher listed
    const line = md.split('\n').find((l) => l.includes('createPackage("seeded"'))!;
    const calls = [...line.matchAll(/`(createPackage|publish|setTag)\(([^`]*)\)`/g)].map((m) => [m[1], JSON.parse(`[${m[2].replace('<Safe>', `"${alice}"`).replace('<contenthash>', `"${CH}"`)}]`)] as const);
    expect(calls.map((c) => c[0])).toEqual(['createPackage', 'publish', 'setTag']);
    for (const [functionName, args] of calls) await env.send({ address: tree.controllers.public, abi: abis.packages, functionName, args, account: alice } as any);
    await env.commitL2();
    const name = md.match(/The name is `([^`]+)`/)![1];
    expect(name).toBe(`v0-1-0.seeded.public.${ROOT}`);
    const profiles = parseAbi(['function contenthash(bytes32) view returns (bytes)']);
    const [result] = (await env.client.readContract({
      address: env.ur,
      abi: abis.ur,
      functionName: 'resolveWithGateways',
      args: [dnsEncode(name), encodeFunctionData({ abi: profiles, functionName: 'contenthash', args: [namehash(name)] }), [BATCH_GATEWAY]],
    })) as [Hex, Address];
    expect(decodeFunctionResult({ abi: profiles, functionName: 'contenthash', data: result })).toBe(CH);
    expect(await env.client.getEnsText({ name: `latest.seeded.public.${ROOT}`, key: 'version', universalResolverAddress: env.ur })).toBe('0.1.0');
  });

  test('setConfig with apex 0 (the runbook default) leaves the name without records of its own', async () => {
    await send(env.resolver, calldata(snippet('packages-runbook.md', 'setConfig('), { '<root from arbitrum.l2names.json>': tree.root, '<apex resolver or 0x0000000000000000000000000000000000000000>': zeroAddress }), env.accounts.alice);
    await env.commitL2();
    expect(await text(ROOT, 'security-contact')).toBeNull();
  });
});

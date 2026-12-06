// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  type Address,
  type Hex,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  parseAbi,
  zeroAddress,
} from 'viem';
import { mainnet } from 'viem/chains';
import { UnverifiedError } from './colibri.ts';
import { ReleaseError, type VerifyStep, resolveRelease, versionName } from './packages.ts';

const UR = '0x00000000000000000000000000000000000000aa' as Address;
const RESOLVER = '0x00000000000000000000000000000000000000bb' as Address;
const urAbi = parseAbi([
  'function resolveWithGateways(bytes name, bytes data, string[] gateways) view returns (bytes, address)',
  'error ResolverError(bytes errorData)',
]);
const profile = parseAbi([
  'function contenthash(bytes32) view returns (bytes)',
  'function text(bytes32, string) view returns (string)',
]);
const proofErrors = parseAbi(['error InvalidProof()']);
// a CIDv1 dag-pb sha2-256 directory
const CONTENTHASH = '0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f' as Hex;

const status = (steps: VerifyStep[]) => Object.fromEntries(steps.map((s) => [s.id, s.status]));

/** A client whose eth_call answers come from `answer` (inner resolver calldata in, inner result or a throw out). */
function client(answer: (inner: Hex) => Hex | Promise<Hex>) {
  return createPublicClient({
    chain: mainnet,
    transport: custom({
      async request({ method, params }: { method: string; params?: any }) {
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        const { args } = decodeFunctionData({ abi: urAbi, data: params[0].data });
        const inner = await answer(args[1] as Hex);
        return encodeFunctionResult({ abi: urAbi, functionName: 'resolveWithGateways', result: [inner, RESOLVER] });
      },
    }),
  });
}

function records(contenthash: Hex, texts: Record<string, string>) {
  return (inner: Hex): Hex => {
    const call = decodeFunctionData({ abi: profile, data: inner });
    if (call.functionName === 'contenthash') return encodeFunctionResult({ abi: profile, functionName: 'contenthash', result: contenthash });
    return encodeFunctionResult({ abi: profile, functionName: 'text', result: texts[call.args[1] as string] ?? '' });
  };
}

describe('versionName', () => {
  it('maps versions to v<major>-<minor>-<patch> labels under the package', () => {
    expect(versionName('dnp', 'prysm', '3.0.29')).toBe('v3-0-29.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('public', 'mev-boost', '1.0.0-rc.1')).toBe('v1-0-0-rc-1.mev-boost.public.dappnode.blossomlabs.eth');
  });

  it('keeps tags as they are, and the bare package name without one', () => {
    expect(versionName('dnp', 'prysm', 'quickbeam')).toBe('quickbeam.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('dnp', 'prysm', 'latest')).toBe('latest.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('dnp', 'prysm')).toBe('prysm.dnp.dappnode.blossomlabs.eth');
  });

  it.each([
    ['unknown namespace', 'foo', 'prysm', '1.0.0'],
    ['upper-case name', 'dnp', 'Prysm', '1.0.0'],
    ['name with a dot', 'dnp', 'prysm.x', '1.0.0'],
    ['empty name', 'dnp', '', '1.0.0'],
    ['name over 63', 'dnp', 'a'.repeat(64), '1.0.0'],
    ['name with -- at 2-3', 'dnp', 'xn--abc', '1.0.0'],
    ['empty version or tag', 'dnp', 'prysm', ''],
    ['upper-case version', 'dnp', 'prysm', '1.0.0-RC1'],
    ['version with a slash', 'dnp', 'prysm', '1.0/0'],
    ['version over 60', 'dnp', 'prysm', '1' + '.0'.repeat(30)],
    ['version label with -- at 2-3', 'dnp', 'prysm', '1.-a'],
    ['tag reserved for versions', 'dnp', 'prysm', 'v3'],
    ['tag over 32', 'dnp', 'prysm', 'a'.repeat(33)],
    ['tag with a dot', 'dnp', 'prysm', 'beta.1'],
  ])('rejects %s', (_, ns, name, v) => {
    expect(() => versionName(ns as any, name, v)).toThrow();
  });
});

describe('resolveRelease', () => {
  it('reads contenthash and the release text records; colibri and proof ok, ipfs pending', async () => {
    const c = client(records(CONTENTHASH, { version: '3.0.29', security: 'audited', description: 'Prysm', other: 'x' }));
    const r = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR });
    expect(r.contenthash).toBe(CONTENTHASH);
    expect(r.cid).toBe('bafybeibj6lixxzqtsb45ysdjnupvqkufgdvzqbnvmhw2kf7cfkesy7r7d4');
    expect(r.texts).toEqual({ version: '3.0.29', security: 'audited', description: 'Prysm' });
    expect(status(r.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
  });

  it('rejects when Colibri cannot verify the call: colibri failed, later steps pending', async () => {
    const c = client(() => {
      throw new UnverifiedError('eth_call');
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
    expect(err.steps[0].detail).toMatch(/Colibri could not verify/);
  });

  it('an UnverifiedError deep in the cause chain (the CCIP-Read callback) is a colibri failure', async () => {
    const c = createPublicClient({
      chain: mainnet,
      transport: custom({
        async request() {
          throw new Error('offchain lookup failed', { cause: new UnverifiedError('eth_call') });
        },
      }),
    });
    const err = await resolveRelease('dnp', 'prysm', 'latest', { client: c, universalResolver: UR }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
  });

  it('one unverified call among reverts still fails the colibri step', async () => {
    let n = 0;
    const c = createPublicClient({
      chain: mainnet,
      transport: custom({
        async request() {
          // the first call reverts at once; a later one is unverified, after a delay
          if (n++ === 0) throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });
          await new Promise((r) => setTimeout(r, 10));
          throw new UnverifiedError('eth_call');
        },
      }),
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
  });

  it('a verified revert (the resolver refused the proof) is a proof failure', async () => {
    const c = createPublicClient({
      chain: mainnet,
      transport: custom({
        async request() {
          const data = encodeErrorResult({
            abi: urAbi,
            errorName: 'ResolverError',
            args: [encodeErrorResult({ abi: proofErrors, errorName: 'InvalidProof' })],
          });
          throw Object.assign(new Error('execution reverted'), { code: 3, data });
        },
      }),
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
  });

  it('an empty contenthash is "no such release" after both checks passed (absence is proven)', async () => {
    const c = client(records('0x', {}));
    const err = await resolveRelease('dnp', 'prysm', '9.9.9', { client: c, universalResolver: UR }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(err.message).toMatch(/no release/i);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
  });

  it('a contenthash that is not an IPFS directory fails the ipfs step', async () => {
    const swarm = ('0xe40101fa011b20' + '11'.repeat(32)) as Hex;
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: client(records(swarm, {})), universalResolver: UR }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'failed' });
  });

  it('rejects an invalid name before any call', async () => {
    let calls = 0;
    const c = client(() => {
      calls++;
      return '0x';
    });
    await expect(resolveRelease('dnp', 'Prysm', '1.0.0', { client: c, universalResolver: UR })).rejects.toThrow();
    expect(calls).toBe(0);
  });
});

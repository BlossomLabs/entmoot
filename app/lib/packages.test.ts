// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  type Address,
  type Hex,
  HttpRequestError,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  parseAbi,
} from 'viem';
import { mainnet } from 'viem/chains';
import { UnverifiedError } from './colibri.ts';
import { deployment } from './deployments.ts';
import { InvalidNameError, ROOT_NAME, ReleaseError, type VerifyStep, readRootText, resolveRelease, versionName } from './packages.ts';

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

/** The verified head the mock transports hand out. */
const HEAD = '0x10';

/**
 * A client on a mock transport: eth_blockNumber answers HEAD (counted in `seen.heads`), every eth_call's block
 * parameter goes into `seen.blocks`, and eth_call itself is answered by `onCall`.
 */
function mock(onCall: (params: any) => unknown, seen = { heads: 0, blocks: [] as unknown[] }) {
  return createPublicClient({
    chain: mainnet,
    transport: custom({
      async request({ method, params }: { method: string; params?: any }) {
        if (method === 'eth_blockNumber') {
          seen.heads++;
          return HEAD;
        }
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        seen.blocks.push(params[1]);
        return onCall(params);
      },
    }),
  });
}

/** A mock client whose eth_call answers come from `answer` (inner resolver calldata in, inner result or a throw out). */
function client(answer: (inner: Hex) => Hex | Promise<Hex>, seen?: { heads: number; blocks: unknown[] }, resolverOf: (inner: Hex) => Address = () => RESOLVER) {
  return mock(async (params) => {
    const { args } = decodeFunctionData({ abi: urAbi, data: params[0].data });
    const inner = await answer(args[1] as Hex);
    return encodeFunctionResult({ abi: urAbi, functionName: 'resolveWithGateways', result: [inner, resolverOf(args[1] as Hex)] });
  }, seen);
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
    expect(versionName('public', 'mev-boost', '1.0.0-rc.1', 'version')).toBe('v1-0-0-rc-1.mev-boost.public.dappnode.blossomlabs.eth');
  });

  it('infers "version" only for x.y.z; a tag may start with a digit', () => {
    expect(versionName('dnp', 'prysm', '2024')).toBe('2024.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('dnp', 'prysm', '2024', 'tag')).toBe('2024.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('dnp', 'prysm', '2024', 'version')).toBe('v2024.prysm.dnp.dappnode.blossomlabs.eth');
    // not x.y.z, so read as a tag, and a tag has no dots
    expect(() => versionName('dnp', 'prysm', '1.0.0-rc.1')).toThrow(InvalidNameError);
    expect(() => versionName('dnp', 'prysm', '3.0.29', 'tag')).toThrow(InvalidNameError);
    expect(() => versionName('dnp', 'prysm', 'latest', 'version')).toThrow(InvalidNameError);
  });

  it('keeps tags as they are, and the bare package name without one', () => {
    expect(versionName('dnp', 'prysm', 'quickbeam')).toBe('quickbeam.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('dnp', 'prysm', 'latest')).toBe('latest.prysm.dnp.dappnode.blossomlabs.eth');
    expect(versionName('dnp', 'prysm')).toBe('prysm.dnp.dappnode.blossomlabs.eth');
  });

  it.each([
    ['unknown namespace', 'foo', 'prysm', '1.0.0', undefined],
    ['upper-case name', 'dnp', 'Prysm', '1.0.0', undefined],
    ['name with a dot', 'dnp', 'prysm.x', '1.0.0', undefined],
    ['empty name', 'dnp', '', '1.0.0', undefined],
    ['name over 63', 'dnp', 'a'.repeat(64), '1.0.0', undefined],
    ['name with -- at 2-3', 'dnp', 'xn--abc', '1.0.0', undefined],
    ['empty tag', 'dnp', 'prysm', '', undefined],
    ['empty version', 'dnp', 'prysm', '', 'version'],
    ['upper-case version', 'dnp', 'prysm', '1.0.0-RC1', 'version'],
    ['version with a slash', 'dnp', 'prysm', '1.0/0', 'version'],
    ['version over 60', 'dnp', 'prysm', '1' + '.0'.repeat(30), 'version'],
    ['version label with -- at 2-3', 'dnp', 'prysm', '1.-a', 'version'],
    ['tag reserved for versions', 'dnp', 'prysm', 'v3', undefined],
    ['tag over 32', 'dnp', 'prysm', 'a'.repeat(33), undefined],
    ['tag with a dot', 'dnp', 'prysm', 'beta.1', undefined],
    ['unknown kind', 'dnp', 'prysm', 'latest', 'channel'],
  ])('rejects %s with InvalidNameError', (_, ns, name, v, kind) => {
    expect(() => versionName(ns as any, name, v, kind as any)).toThrow(InvalidNameError);
  });
});

describe('resolveRelease', () => {
  it('explains a failed gateway request without claiming that Ethereum rejected a proof or exposing request data', async () => {
    const c = mock(() => {
      throw new HttpRequestError({ url: 'https://gateway.example/SECRET_KEY', status: 503, body: { data: 'SECRET_CALLDATA' } });
    });
    const err = await resolveRelease('dnp', 'geth', '0.1.51', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
    expect(err.steps[1].detail).toContain('proof gateway request failed (HTTP 503)');
    expect(err.steps[1].detail).toContain('could not be checked');
    expect(err.message).not.toContain('SECRET');
  });

  it('reads contenthash and the release text records; colibri and proof ok, ipfs pending', async () => {
    const c = client(records(CONTENTHASH, { version: '3.0.29', security: 'audited', description: 'Prysm', other: 'x' }));
    const r = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER });
    expect(r.contenthash).toBe(CONTENTHASH);
    expect(r.cid).toBe('bafybeibj6lixxzqtsb45ysdjnupvqkufgdvzqbnvmhw2kf7cfkesy7r7d4');
    expect(r.texts).toEqual({ version: '3.0.29', security: 'audited', description: 'Prysm' });
    expect(status(r.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
  });

  it('rejects when Colibri cannot verify the call: colibri failed, later steps pending', async () => {
    const c = client(() => {
      throw new UnverifiedError('eth_call');
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
    expect(err.steps[0].detail).toMatch(/Colibri could not verify/);
  });

  it('an UnverifiedError deep in the cause chain (the CCIP-Read callback) is a colibri failure', async () => {
    const c = mock(() => {
      throw new Error('offchain lookup failed', { cause: new UnverifiedError('eth_call') });
    });
    const err = await resolveRelease('dnp', 'prysm', 'latest', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
  });

  it('one unverified call among reverts still fails the colibri step', async () => {
    let n = 0;
    const c = mock(async () => {
      // the first call reverts at once; a later one is unverified, after a delay
      if (n++ === 0) throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });
      await new Promise((r) => setTimeout(r, 10));
      throw new UnverifiedError('eth_call');
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
  });

  it('a verified revert (the resolver refused the proof) is a proof failure', async () => {
    const c = mock(() => {
      const data = encodeErrorResult({
        abi: urAbi,
        errorName: 'ResolverError',
        args: [encodeErrorResult({ abi: proofErrors, errorName: 'InvalidProof' })],
      });
      throw Object.assign(new Error('execution reverted'), { code: 3, data });
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
  });

  it('an empty contenthash is "no such release" after both checks passed (absence is proven)', async () => {
    const c = client(records('0x', {}));
    const err = await resolveRelease('dnp', 'prysm', '9.9.9', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(err.message).toMatch(/no release/i);
    expect(err.message).toContain('in the verified Arbitrum snapshot');
    expect(err.message).toContain('recent publication may not be provable');
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
  });

  it('a contenthash that is not an IPFS directory fails the ipfs step', async () => {
    const swarm = ('0xe40101fa011b20' + '11'.repeat(32)) as Hex;
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: client(records(swarm, {})), universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'failed' });
  });

  it('rejects an invalid name before any call', async () => {
    let calls = 0;
    const c = client(() => {
      calls++;
      return '0x';
    });
    await expect(resolveRelease('dnp', 'Prysm', '1.0.0', { client: c, universalResolver: UR, ensResolver: RESOLVER })).rejects.toThrow(InvalidNameError);
    expect(calls).toBe(0);
  });

  it('reads the head once and pins all five calls to it', async () => {
    const seen = { heads: 0, blocks: [] as unknown[] };
    await resolveRelease('dnp', 'prysm', '3.0.29', { client: client(records(CONTENTHASH, {}), seen), universalResolver: UR, ensResolver: RESOLVER });
    expect(seen.heads).toBe(1);
    expect(seen.blocks).toEqual([HEAD, HEAD, HEAD, HEAD, HEAD]);
  });

  it('an unverifiable head is a colibri failure, and no call is made', async () => {
    const seen = { heads: 0, blocks: [] as unknown[] };
    const c = createPublicClient({
      chain: mainnet,
      transport: custom({
        async request({ method }: { method: string }) {
          if (method === 'eth_call') seen.blocks.push('called');
          throw new UnverifiedError(method);
        },
      }),
    });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'failed', proof: 'pending', ipfs: 'pending' });
    expect(seen.blocks).toEqual([]);
  });

  it('times out: the pending step fails with detail "timeout", later steps stay pending', async () => {
    const c = client(() => new Promise<Hex>(() => {}));
    const t0 = Date.now();
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER, timeoutMs: 50 }).catch((e) => e);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(err.steps).toEqual([
      { id: 'colibri', status: 'failed', detail: 'timeout' },
      { id: 'proof', status: 'pending' },
      { id: 'ipfs', status: 'pending' },
    ]);
  });

  it('defaults to a 30 s timeout', async () => {
    vi.useFakeTimers();
    try {
      const p = resolveRelease('dnp', 'prysm', '3.0.29', { client: client(() => new Promise<Hex>(() => {})), universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(29_000);
      let settled = false;
      void p.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      const err = await p;
      expect(err.steps[0]).toEqual({ id: 'colibri', status: 'failed', detail: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an abort rejects with the signal reason and marks nothing ok', async () => {
    const ac = new AbortController();
    const c = client(() => new Promise<Hex>(() => {}));
    const p = resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER, signal: ac.signal }).catch((e) => e);
    setTimeout(() => ac.abort(), 10);
    const err = await p;
    expect(err.name).toBe('AbortError');
  });

  it('an already aborted signal makes no call', async () => {
    const seen = { heads: 0, blocks: [] as unknown[] };
    const ac = new AbortController();
    ac.abort();
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: client(records(CONTENTHASH, {}), seen), universalResolver: UR, ensResolver: RESOLVER, signal: ac.signal }).catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(seen).toEqual({ heads: 0, blocks: [] });
  });

  it('kind: a tag that starts with a digit resolves as a tag', async () => {
    const names: string[] = [];
    const c = mock(async (params) => {
      const { args } = decodeFunctionData({ abi: urAbi, data: params[0].data });
      names.push(args[0] as string);
      return encodeFunctionResult({ abi: urAbi, functionName: 'resolveWithGateways', result: [encodeFunctionResult({ abi: profile, functionName: 'contenthash', result: CONTENTHASH }), RESOLVER] });
    });
    await resolveRelease('dnp', 'prysm', '2024', { client: c, universalResolver: UR, ensResolver: RESOLVER, kind: 'tag' }).catch(() => {});
    // DNS-encoded name starts with the label "2024"
    expect(names[0].startsWith('0x04' + Buffer.from('2024').toString('hex'))).toBe(true);
  });
});

describe('readRootText', () => {
  it('reads a text record of dappnode.blossomlabs.eth pinned to the verified head', async () => {
    const seen = { heads: 0, blocks: [] as unknown[] };
    const names: string[] = [];
    const c = mock(async (params) => {
      const { args } = decodeFunctionData({ abi: urAbi, data: params[0].data });
      names.push(args[0] as string);
      const inner = records('0x', { 'security-contact': 'mailto:security@blossom.example' })(args[1] as Hex);
      return encodeFunctionResult({ abi: urAbi, functionName: 'resolveWithGateways', result: [inner, RESOLVER] });
    }, seen);
    await expect(readRootText('security-contact', { client: c as any, universalResolver: UR, ensResolver: RESOLVER })).resolves.toBe('mailto:security@blossom.example');
    expect(seen.heads).toBe(1);
    expect(seen.blocks).toEqual([HEAD]);
    expect(names[0]).toContain(Buffer.from('dappnode').toString('hex'));
    expect(ROOT_NAME).toBe('dappnode.blossomlabs.eth');
  });

  it('answers null for an unset record and rejects when Colibri cannot verify', async () => {
    await expect(readRootText('security-contact', { client: client(records('0x', {})) as any, universalResolver: UR, ensResolver: RESOLVER })).resolves.toBeNull();
    const bad = mock(() => {
      throw new UnverifiedError('eth_call');
    });
    await expect(readRootText('security-contact', { client: bad as any, universalResolver: UR, ensResolver: RESOLVER })).rejects.toThrow();
  });
});

describe('our resolver only (I2)', () => {
  const OTHER = '0x00000000000000000000000000000000000000cc' as Address;
  const isText = (inner: Hex) => decodeFunctionData({ abi: profile, data: inner }).functionName === 'text';

  it('fails the proof step when a different, non-zero resolver answered the contenthash', async () => {
    const c = client(records(CONTENTHASH, { version: '3.0.29' }), undefined, () => OTHER);
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
    expect(err.steps.find((x: VerifyStep) => x.id === 'proof').detail).toMatch(/resolver/i);
  });

  it('fails the proof step when a different resolver answered a text record', async () => {
    const c = client(records(CONTENTHASH, { version: '3.0.29' }), undefined, (inner) => (isText(inner) ? OTHER : RESOLVER));
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: c, universalResolver: UR, ensResolver: RESOLVER }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
  });

  it('defaults to deployment().l1.ensResolver', async () => {
    const ours = deployment().l1.ensResolver;
    const good = await resolveRelease('dnp', 'prysm', '3.0.29', { client: client(records(CONTENTHASH, {}), undefined, () => ours.toLowerCase() as Address), universalResolver: UR });
    expect(status(good.steps)).toEqual({ colibri: 'ok', proof: 'ok', ipfs: 'pending' });
    const err = await resolveRelease('dnp', 'prysm', '3.0.29', { client: client(records(CONTENTHASH, {})), universalResolver: UR }).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseError);
    expect(status(err.steps)).toEqual({ colibri: 'ok', proof: 'failed', ipfs: 'pending' });
  });

  it('readRootText rejects an answer from a different resolver', async () => {
    const c = client(records('0x', { 'security-contact': 'mailto:evil@example' }), undefined, () => OTHER);
    await expect(readRootText('security-contact', { client: c as any, universalResolver: UR, ensResolver: RESOLVER })).rejects.toThrow(/resolver/i);
  });
});

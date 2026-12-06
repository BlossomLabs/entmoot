// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BaseError,
  createPublicClient,
  encodeAbiParameters,
  encodeErrorResult,
  parseAbi,
  type Hex,
} from 'viem';
import { mainnet } from 'viem/chains';

// --- Colibri mock --------------------------------------------------------------------------
type Req = { method: string; params?: unknown[] };
type Handler = (req: Req) => Promise<unknown>;

const colibri = vi.hoisted(() => {
  const VerifiedOnly = () => 'verified-only';
  const WarningWithFallback = () => 'warning-with-fallback';
  const state = {
    instances: [] as { config: Record<string, unknown> }[],
    requests: [] as Req[],
    handler: (async () => {
      throw new Error('no handler');
    }) as (req: { method: string; params?: unknown[] }) => Promise<unknown>,
    support: (() => 1) as (method: string) => number,
    // the storage Colibri was last given (register_storage is process-wide, like the real one)
    storage: undefined as undefined | { get(k: string): Uint8Array | null; set(k: string, v: Uint8Array): void },
    resets: 0,
  };
  class FakeColibri {
    static async register_storage(s: typeof state.storage) {
      state.storage = s;
    }
    static async reset_caches() {
      state.resets++;
    }
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      state.instances.push(this);
    }
    async request(req: { method: string; params?: unknown[] }) {
      state.requests.push(req);
      return state.handler(req);
    }
    async getMethodSupport(method: string) {
      return state.support(method);
    }
  }
  return { state, FakeColibri, Strategy: { VerifiedOnly, WarningWithFallback, VerifyIfPossible: () => 'x' } };
});

vi.mock('@corpus-core/colibri-stateless', () => ({
  default: colibri.FakeColibri,
  Strategy: colibri.Strategy,
  MethodType: { PROOFABLE: 1, UNPROOFABLE: 2, NOT_SUPPORTED: 3, LOCAL: 4 },
}));

const BAKED_ROOT = '0x4232db57354ddacec40adda0a502f7732ede19ba0687482a1e15ad20e5e7d1e7';
vi.mock('./checkpoint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./checkpoint')>()),
  bakedCheckpoint: () => ({ root: BAKED_ROOT, slot: 123, fetchedAt: '2026-12-06T00:00:00.000Z' }),
}));

import { colibriTransport, l1Client, UnverifiedError } from './colibri';
import { memoryStateStore, stateNamespace } from './colibri-state';

// A revert the way Colibri reports it: EIP-1193 code 3 with the revert data.
function revert(data: Hex) {
  return Object.assign(new Error('execution reverted'), { code: 3, data });
}

const CHECKPOINT: Hex = '0x' + 'ab'.repeat(32) as Hex;
const VERIFIED_HEAD = '0x1234';
const TO = '0x00000000000000000000000000000000000000aa';

function client() {
  return createPublicClient({ chain: mainnet, transport: colibriTransport({ checkpoint: CHECKPOINT }) });
}

beforeEach(() => {
  colibri.state.instances = [];
  colibri.state.requests = [];
  colibri.state.support = () => 1;
  colibri.state.storage = undefined;
  colibri.state.resets = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('colibriTransport config', () => {
  it('uses VerifiedOnly and the given trusted checkpoint on mainnet', () => {
    client();
    expect(colibri.state.instances).toHaveLength(1);
    const cfg = colibri.state.instances[0]!.config;
    expect(cfg.proofStrategy).toBe(colibri.Strategy.VerifiedOnly);
    expect(cfg.trusted_checkpoint).toBe(CHECKPOINT);
    expect(cfg.chainId).toBe(1);
    expect(cfg.verify).toBeUndefined();
    expect(cfg.fallback_provider).toBeUndefined();
  });

  it('passes a custom prover', () => {
    createPublicClient({ chain: mainnet, transport: colibriTransport({ checkpoint: CHECKPOINT, prover: 'https://prover.test' }) });
    expect(colibri.state.instances[0]!.config.prover).toEqual(['https://prover.test']);
  });

  it('l1Client uses the checkpoint root baked at build time', () => {
    const c = l1Client();
    expect(c.chain?.id).toBe(1);
    const cfg = colibri.state.instances.at(-1)!.config;
    expect(cfg.trusted_checkpoint).toBe(BAKED_ROOT);
    expect(cfg.proofStrategy).toBe(colibri.Strategy.VerifiedOnly);
  });
});

describe('block pinning', () => {
  beforeEach(() => {
    colibri.state.handler = async (req) => {
      if (req.method === 'eth_blockNumber') return VERIFIED_HEAD;
      if (req.method === 'eth_call') return '0x01';
      if (req.method === 'eth_getStorageAt') return '0x' + '00'.repeat(32);
      if (req.method === 'eth_getBalance') return '0x5';
      throw new Error('unexpected ' + req.method);
    };
  });

  it('sends eth_call at "latest" with the verified block number', async () => {
    await client().call({ to: TO, data: '0x12345678' });
    const call = colibri.state.requests.find((r) => r.method === 'eth_call')!;
    expect(call.params![1]).toBe(VERIFIED_HEAD);
  });

  it.each(['latest', 'pending', 'safe'] as const)('rewrites the %s tag for eth_call, eth_getStorageAt and eth_getBalance', async (tag) => {
    const transport = colibriTransport({ checkpoint: CHECKPOINT })({ chain: mainnet });
    await transport.request({ method: 'eth_call', params: [{ to: TO, data: '0x' }, tag] });
    await transport.request({ method: 'eth_getStorageAt', params: [TO, '0x0', tag] });
    await transport.request({ method: 'eth_getBalance', params: [TO, tag] });
    const byMethod = Object.fromEntries(colibri.state.requests.map((r) => [r.method, r.params]));
    expect(byMethod.eth_call![1]).toBe(VERIFIED_HEAD);
    expect(byMethod.eth_getStorageAt![2]).toBe(VERIFIED_HEAD);
    expect(byMethod.eth_getBalance![1]).toBe(VERIFIED_HEAD);
  });

  it('leaves an explicit block number alone', async () => {
    const transport = colibriTransport({ checkpoint: CHECKPOINT })({ chain: mainnet });
    await transport.request({ method: 'eth_call', params: [{ to: TO, data: '0x' }, '0x10'] });
    expect(colibri.state.requests.map((r) => r.method)).toEqual(['eth_call']);
    expect(colibri.state.requests[0]!.params![1]).toBe('0x10');
  });

  it('reuses the verified head within a slot and refreshes it after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const transport = colibriTransport({ checkpoint: CHECKPOINT })({ chain: mainnet });
    const call = () => transport.request({ method: 'eth_call', params: [{ to: TO, data: '0x' }, 'latest'] });
    await call();
    await call();
    expect(colibri.state.requests.filter((r) => r.method === 'eth_blockNumber')).toHaveLength(1);
    vi.advanceTimersByTime(13_000);
    await call();
    expect(colibri.state.requests.filter((r) => r.method === 'eth_blockNumber')).toHaveLength(2);
  });
});

describe('verification failures never fall back', () => {
  it('a Colibri verification error surfaces as UnverifiedError', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    colibri.state.handler = async (req) => {
      if (req.method === 'eth_blockNumber') return VERIFIED_HEAD;
      throw Object.assign(new Error('invalid account proof on execution layer!'), { code: -32603 });
    };
    const err = await client().call({ to: TO, data: '0x12345678' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BaseError);
    expect((err as BaseError).walk((e) => e instanceof UnverifiedError)).toBeInstanceOf(UnverifiedError);
    expect(fetchSpy).not.toHaveBeenCalled();
    // one head lookup and one eth_call: nothing retried, nothing sent elsewhere
    expect(colibri.state.requests.map((r) => r.method)).toEqual(['eth_blockNumber', 'eth_call']);
  });

  it('a failing head lookup is an UnverifiedError and the call is never sent', async () => {
    colibri.state.handler = async () => {
      throw Object.assign(new Error('HTTP error! status: 500'), { code: 4900 });
    };
    const transport = colibriTransport({ checkpoint: CHECKPOINT })({ chain: mainnet });
    await expect(transport.request({ method: 'eth_call', params: [{ to: TO, data: '0x' }, 'latest'] })).rejects.toBeInstanceOf(UnverifiedError);
    // the first lookup is the init: it is retried once on fresh state, then given up
    expect(colibri.state.requests.map((r) => r.method)).toEqual(['eth_blockNumber', 'eth_blockNumber']);
  });

  it('refuses methods Colibri cannot prove without sending them', async () => {
    colibri.state.support = (m) => (m === 'eth_estimateGas' ? 2 : 1);
    const transport = colibriTransport({ checkpoint: CHECKPOINT })({ chain: mainnet });
    await expect(transport.request({ method: 'eth_estimateGas', params: [{ to: TO }] })).rejects.toBeInstanceOf(UnverifiedError);
    expect(colibri.state.requests).toHaveLength(0);
  });
});

describe('CCIP-Read', () => {
  const abi = parseAbi([
    'error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)',
  ]);
  const CALLBACK = '0xef46c0b8';

  it('passes a verified OffchainLookup revert to viem, which runs the gateway round trip; the callback is verified too', async () => {
    const lookup = encodeErrorResult({
      abi,
      errorName: 'OffchainLookup',
      args: [TO, ['https://gateway.test/{sender}/{data}.json'], '0xc0ffee', CALLBACK, '0xee'],
    });
    const gateway = vi.fn(async () => new Response(JSON.stringify({ data: '0xbeef' }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', gateway);
    const answer = encodeAbiParameters([{ type: 'uint256' }], [42n]);
    colibri.state.handler = async (req) => {
      if (req.method === 'eth_blockNumber') return VERIFIED_HEAD;
      const [tx] = req.params as [{ data: Hex }];
      if (tx.data.startsWith(CALLBACK)) return answer;
      throw revert(lookup);
    };

    const res = await client().call({ to: TO, data: '0x12345678' });

    expect(res.data).toBe(answer);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String((gateway.mock.calls[0] as unknown[])[0])).toContain('https://gateway.test/');
    const calls = colibri.state.requests.filter((r) => r.method === 'eth_call');
    expect(calls).toHaveLength(2);
    const callback = calls[1]!;
    expect((callback.params![0] as { data: Hex }).data.startsWith(CALLBACK)).toBe(true);
    // the callback went through Colibri pinned to the verified head, like the first call
    expect(callback.params![1]).toBe(VERIFIED_HEAD);
    expect(calls[0]!.params![1]).toBe(VERIFIED_HEAD);
  });
});

describe('saved light-client state', () => {
  const OTHER: Hex = ('0x' + 'cd'.repeat(32)) as Hex;
  const STALE = new Uint8Array([0xde, 0xad]);
  const head = (t: ReturnType<typeof colibriTransport>) => t({ chain: mainnet }).request({ method: 'eth_blockNumber' });

  it('is kept per checkpoint: a new checkpoint never sees the old state', async () => {
    const store = memoryStateStore();
    const seen: (Uint8Array | null)[] = [];
    colibri.state.handler = async () => {
      seen.push(colibri.state.storage!.get('states_1'));
      colibri.state.storage!.set('states_1', STALE);
      return VERIFIED_HEAD;
    };
    await head(colibriTransport({ checkpoint: CHECKPOINT, store }));
    await head(colibriTransport({ checkpoint: OTHER, store }));
    await head(colibriTransport({ checkpoint: CHECKPOINT, store }));
    // first run starts empty, the new checkpoint starts empty, the same checkpoint again reuses its state
    expect(seen).toEqual([null, null, STALE]);
    expect(stateNamespace(CHECKPOINT)).not.toBe(stateNamespace(OTHER));
  });

  it('a failed init clears this checkpoint\'s state and retries once', async () => {
    const store = memoryStateStore();
    (await store.open(stateNamespace(CHECKPOINT))).set('states_1', STALE);
    colibri.state.handler = async () => {
      if (colibri.state.storage!.get('states_1')) throw Object.assign(new Error('invalid sync committee'), { code: -32603 });
      return VERIFIED_HEAD;
    };
    await expect(head(colibriTransport({ checkpoint: CHECKPOINT, store }))).resolves.toBe(VERIFIED_HEAD);
    expect(colibri.state.requests).toHaveLength(2);
    expect(colibri.state.resets).toBe(1);
    expect((await store.open(stateNamespace(CHECKPOINT))).get('states_1')).toBeNull();
  });

  it('gives up after the one retry', async () => {
    colibri.state.handler = async () => {
      throw Object.assign(new Error('invalid sync committee'), { code: -32603 });
    };
    const t = colibriTransport({ checkpoint: CHECKPOINT, store: memoryStateStore() });
    await expect(head(t)).rejects.toBeInstanceOf(UnverifiedError);
    expect(colibri.state.requests).toHaveLength(2);
  });

  it('is not cleared once initialised', async () => {
    const store = memoryStateStore();
    colibri.state.handler = async (req) => {
      if (req.method === 'eth_blockNumber') {
        colibri.state.storage!.set('states_1', STALE);
        return VERIFIED_HEAD;
      }
      throw Object.assign(new Error('invalid account proof'), { code: -32603 });
    };
    const t = colibriTransport({ checkpoint: CHECKPOINT, store })({ chain: mainnet });
    await t.request({ method: 'eth_blockNumber' });
    await expect(t.request({ method: 'eth_call', params: [{ to: TO, data: '0x' }, '0x10'] })).rejects.toBeInstanceOf(UnverifiedError);
    expect(colibri.state.requests.map((r) => r.method)).toEqual(['eth_blockNumber', 'eth_call']);
    expect(colibri.state.resets).toBe(0);
    expect((await store.open(stateNamespace(CHECKPOINT))).get('states_1')).toEqual(STALE);
  });
});

describe('fails closed without a valid checkpoint (I1)', () => {
  it.each([
    ['empty', ''],
    ['malformed', '0x1234'],
    ['not hex', '0x' + 'zz'.repeat(32)],
    ['zero', '0x' + '00'.repeat(32)],
  ])('refuses a %s checkpoint and never constructs Colibri', (_n, checkpoint) => {
    expect(() => colibriTransport({ checkpoint: checkpoint as Hex })).toThrow(/checkpoint/i);
    expect(colibri.state.instances).toHaveLength(0);
  });
});

describe('every block parameter is pinned or refused (I2)', () => {
  const transport = () => colibriTransport({ checkpoint: CHECKPOINT, store: memoryStateStore() })({ chain: mainnet });
  beforeEach(() => {
    colibri.state.handler = async (req) => (req.method === 'eth_blockNumber' ? VERIFIED_HEAD : '0x0');
  });
  const sent = (m: string) => colibri.state.requests.find((r) => r.method === m)!.params!;

  it.each([
    ['eth_getCode', [TO, 'latest'], 1],
    ['eth_getTransactionCount', [TO, 'pending'], 1],
    ['eth_getProof', [TO, [], 'safe'], 2],
    ['eth_getBlockByNumber', ['latest', false], 0],
    ['eth_getBlockHeader', ['latest'], 0],
  ] as const)('%s is pinned to the verified head', async (method, params, at) => {
    await transport().request({ method, params: [...params] } as never);
    expect(sent(method)[at]).toBe(VERIFIED_HEAD);
  });

  it.each(['eth_getLogs', 'eth_newFilter'])('%s pins head tags in fromBlock and toBlock', async (method) => {
    await transport().request({ method, params: [{ address: TO, fromBlock: '0x10', toBlock: 'latest' }] } as never);
    expect(sent(method)[0]).toEqual({ address: TO, fromBlock: '0x10', toBlock: VERIFIED_HEAD });
    colibri.state.requests = [];
    await transport().request({ method, params: [{ address: TO }] } as never);
    expect(sent(method)[0]).toEqual({ address: TO, fromBlock: VERIFIED_HEAD, toBlock: VERIFIED_HEAD });
  });

  it('leaves a blockHash filter alone', async () => {
    const filter = { address: TO, blockHash: '0x' + '11'.repeat(32) };
    await transport().request({ method: 'eth_getLogs', params: [filter] } as never);
    expect(sent('eth_getLogs')[0]).toEqual(filter);
  });

  it.each([
    ['eth_getBlockTransactionCountByNumber', ['latest']],
    ['eth_feeHistory', ['0x4', 'pending', []]],
    ['eth_getUncleCountByBlockNumber', ['safe']],
    ['eth_call', [{ to: TO, data: '0x' }, 'finalized']],
    ['eth_getLogs', [{ address: TO, toBlock: 'finalized' }]],
  ])('refuses %s with a head tag it cannot pin', async (method, params) => {
    await expect(transport().request({ method, params } as never)).rejects.toBeInstanceOf(UnverifiedError);
    expect(colibri.state.requests).toHaveLength(0);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonRpcProvider } from 'ethers';
import { ProofRpcProvider, ProofStateUnavailableError } from '../../gateway/provider.ts';

const params = ['0x0000000000000000000000000000000000000001', ['0x01'], '0x1234'];
const missing = { error: { code: -32000, message: 'missing trie node abc (path ) state abc is not available, not found' } };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('historical proof RPC', () => {
  it('recovers from a pruned replica without changing the address, slots or pinned block', async () => {
    vi.useFakeTimers();
    const proof = { accountProof: ['0x1234'], storageProof: [] };
    const send = vi.spyOn(JsonRpcProvider.prototype, 'send').mockRejectedValueOnce(missing).mockResolvedValue(proof);
    const provider = new ProofRpcProvider('http://localhost:1', 42161, { staticNetwork: true });
    try {
      const result = provider.send('eth_getProof', params);
      await vi.runAllTimersAsync();
      expect(await result).toBe(proof);
      expect(send.mock.calls).toEqual([['eth_getProof', params], ['eth_getProof', params]]);
    } finally { provider.destroy(); }
  });

  it('stops after four attempts and preserves the upstream error as a cause', async () => {
    vi.useFakeTimers();
    const send = vi.spyOn(JsonRpcProvider.prototype, 'send').mockRejectedValue(missing);
    const provider = new ProofRpcProvider('http://localhost:1', 42161, { staticNetwork: true });
    try {
      const result = provider.send('eth_getProof', params).catch((e) => e);
      await vi.runAllTimersAsync();
      expect(await result).toBeInstanceOf(ProofStateUnavailableError);
      expect((await result).cause).toBe(missing);
      expect(send).toHaveBeenCalledTimes(4);
    } finally { provider.destroy(); }
  });

  it.each([
    ['eth_call', missing],
    ['eth_getProof', { error: { code: -32602, message: 'invalid params' } }],
    ['eth_getProof', { error: { code: -32000, message: 'invalid proof' } }],
  ])('does not retry unrelated failures (%s)', async (method, error) => {
    const send = vi.spyOn(JsonRpcProvider.prototype, 'send').mockRejectedValue(error);
    const provider = new ProofRpcProvider('http://localhost:1', 42161, { staticNetwork: true });
    try {
      await expect(provider.send(method, params)).rejects.toBe(error);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { provider.destroy(); }
  });
});

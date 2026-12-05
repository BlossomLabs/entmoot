import { type Hex, TimeoutError, createPublicClient, custom, encodeAbiParameters, encodeEventTopics, http, keccak256, parseAbiItem, stringToBytes } from 'viem';
import { mainnet } from 'viem/chains';
import { expect, test } from 'vitest';
import { REGISTRIES, isTransportError, readApm } from '../../mirror/apm';

test('readApm errors never leak the RPC URL', async () => {
  const client = createPublicClient({ chain: mainnet, transport: http('http://127.0.0.1:1/?dkey=SECRET', { retryCount: 0 }) });
  const err = await readApm(client).then(() => null, (e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).not.toMatch(/https?:\/\/|dkey|SECRET|127\.0\.0\.1/i);
});

// A fake mainnet: one NewRepo log, and every eth_call (the ENS lookup) fails with `callError`.
const NEW_REPO = parseAbiItem('event NewRepo(bytes32 id, string name, address repo)');
const fake = (callError: () => Error) =>
  createPublicClient({
    chain: mainnet,
    transport: custom(
      {
        async request({ method, params }: { method: string; params: any }) {
          if (method === 'eth_chainId') return '0x1';
          if (method === 'eth_blockNumber') return '0x10';
          if (method === 'eth_getLogs') {
            if (params[0].address.toLowerCase() !== REGISTRIES.dnp.toLowerCase()) return [];
            return [{
              address: REGISTRIES.dnp, blockHash: `0x${'11'.repeat(32)}`, blockNumber: '0x1', logIndex: '0x0', removed: false,
              transactionHash: `0x${'22'.repeat(32)}`, transactionIndex: '0x0', topics: encodeEventTopics({ abi: [NEW_REPO], eventName: 'NewRepo' }),
              data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }, { type: 'address' }], [keccak256(stringToBytes('prysm')), 'prysm', `0x${'33'.repeat(20)}`]) as Hex,
            }];
          }
          if (method === 'eth_call') throw callError();
          throw new Error(`unexpected ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });

test('ENS transport timeout aborts the read (redacted), it is not a skip', async () => {
  const url = 'https://rpc.example/?dkey=SECRET';
  const client = fake(() => new TimeoutError({ body: { method: 'eth_call' }, url }));
  const err = await readApm(client as any).then(() => null, (e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).toMatch(/^readApm failed:/);
  expect(err!.message).not.toMatch(/dkey|SECRET|rpc\.example/i);
});

test('a per-name ENS failure is a skip', async () => {
  const client = fake(() => new Error('resolver exploded'));
  const { packages, skips } = await readApm(client as any);
  expect(packages).toEqual([]);
  expect(skips).toHaveLength(1);
  expect(skips[0]).toMatchObject({ ns: 'dnp', name: 'prysm' });
  expect(skips[0].reason).toMatch(/^ENS resolution failed/);
});

test('isTransportError walks cause', () => {
  const inner = new TimeoutError({ body: {}, url: 'http://x' });
  expect(isTransportError(new Error('outer', { cause: new Error('mid', { cause: inner }) }))).toBe(true);
  expect(isTransportError(new Error('plain'))).toBe(false);
});

import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';
import { expect, test } from 'vitest';
import { readApm } from '../../mirror/apm';

test('readApm errors never leak the RPC URL', async () => {
  const client = createPublicClient({ chain: mainnet, transport: http('http://127.0.0.1:1/?dkey=SECRET', { retryCount: 0 }) });
  const err = await readApm(client).then(() => null, (e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).not.toMatch(/https?:\/\/|dkey|SECRET|127\.0\.0\.1/i);
});

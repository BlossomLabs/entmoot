import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// RPC_URL_MAINNET / RPC_URL_ARB from the git-ignored .env (tests skip without them)
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    include: ['test/mainnet/**/*.test.ts', 'test/mirror/*.mainnet.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});

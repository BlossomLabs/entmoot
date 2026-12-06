import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// RPC_URL_ARB from the git-ignored .env for the Arbitrum-fork e2e (skipped without it)
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: { include: ['test/reviews/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 120_000, fileParallelism: false },
});

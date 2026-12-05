import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/e2e/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // each file launches its own anvil + gateway; run files one at a time for determinism
    fileParallelism: false,
  },
});

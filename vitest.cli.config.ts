import { defineConfig } from 'vitest/config';

// `entmoot pull` against the e2e fork harness (anvil + gateway), like test/e2e.
export default defineConfig({
  test: {
    include: ['test/cli/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});

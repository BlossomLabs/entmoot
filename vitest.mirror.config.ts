import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/mirror/**/*.test.ts'], exclude: ['**/*.mainnet.test.ts', '**/node_modules/**'] },
});

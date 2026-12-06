import { defineConfig } from 'vitest/config';

// Component tests (jsdom). Deliberately without the reactRouter() plugin: tests render components directly.
export default defineConfig({
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/app/setup.ts'],
    include: ['app/**/*.test.ts', 'app/**/*.test.tsx'],
  },
});

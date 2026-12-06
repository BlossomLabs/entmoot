import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

// The API and the gateway the dev server forwards to (server.ts / `deno task dev:api`).
const target = process.env.API_PROXY || 'http://localhost:8000';

export default defineConfig({
  plugins: [tailwindcss(), reactRouter()],
  server: {
    port: 5173,
    strictPort: true,
    // API, gateway and site share one origin in production; mirror that in dev.
    proxy: { '/api': target, '/arb': target },
  },
  resolve: { tsconfigPaths: true },
  build: { target: 'es2022' },
});

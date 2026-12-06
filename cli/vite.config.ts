// Builds the `entmoot` CLI into one ESM file, cli/dist/entmoot.js (git-ignored build output).
// Everything is bundled except Node built-ins and Colibri, whose Node build loads a native addon or WASM
// from its own package directory; it is a runtime dependency in cli/package.json.
// The baked checkpoint (app/generated/checkpoint.json) and the mainnet deployment are inlined at build time.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')) as { version: string };

export default defineConfig({
  root: join(here, '..'),
  publicDir: false,
  define: {
    'import.meta.env.VITE_DEPLOYMENT': JSON.stringify('mainnet'),
    __ENTMOOT_VERSION__: JSON.stringify(pkg.version),
  },
  ssr: { noExternal: true, external: ['@corpus-core/colibri-stateless'], target: 'node' },
  build: {
    ssr: join(here, 'src', 'main.ts'),
    outDir: join(here, 'dist'),
    emptyOutDir: true,
    target: 'node20',
    minify: false,
    rollupOptions: {
      external: ['@corpus-core/colibri-stateless', /^node:/],
      output: { format: 'es', entryFileNames: 'entmoot.js', codeSplitting: false },
    },
  },
});

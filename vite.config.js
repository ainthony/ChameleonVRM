import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// base './' lets the build work from any GitHub Pages sub-path.
// The texture painter (src/studio) is a lazily loaded chunk: it is only downloaded the first time it is opened.
export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(version) },
  build: { target: 'es2022', outDir: 'dist' },
});

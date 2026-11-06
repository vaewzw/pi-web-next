import { defineConfig } from 'vite';
export default defineConfig({
  root: 'web',
  base: './',
  build: { outDir: '../dist/web', emptyOutDir: true, target: 'chrome74' },
  esbuild: { jsx: 'automatic' },
  server: {
    host: '127.0.0.1',
    proxy: { '/api': { target: 'http://127.0.0.1:5951', ws: true } },
  },
});

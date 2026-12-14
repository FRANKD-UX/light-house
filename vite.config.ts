import { defineConfig } from 'vite';
export default defineConfig({
  root: 'static/app',
  base: './',
  publicDir: '../public',
  build: { outDir: '../../dist/ui', emptyOutDir: true },
});

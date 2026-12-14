import { defineConfig } from 'vite';
export default defineConfig({
  root: 'static/issue-context',
  base: './',
  publicDir: '../public',
  build: { outDir: '../../dist/issue-ui', emptyOutDir: true },
});

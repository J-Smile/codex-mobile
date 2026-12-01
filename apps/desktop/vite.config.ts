import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root,
  plugins: [vue()],
  publicDir: path.resolve(root, '../../shared/public'),
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: '127.0.0.1' },
  build: { outDir: path.resolve(root, '../../dist/desktop'), emptyOutDir: true, target: 'es2022' },
});

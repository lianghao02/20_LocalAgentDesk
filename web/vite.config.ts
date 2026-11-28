import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const sharedEntry = path.resolve(currentDir, '../shared/src/index.ts');

/**
 * 純本機 Vite 建置與開發設定：
 * - 嚴格僅綁定 127.0.0.1:5173，禁止暴露至 0.0.0.0 區網。
 * - 打包輸出至 web/dist，直接由本機 Node 伺服器靜態伺服，零外部 CDN 依賴。
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@local-agent-desk/shared': sharedEntry,
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2023',
    sourcemap: false,
  },
});

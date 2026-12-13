import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The SPA lives in web/ and builds into dist/, which the Worker serves as static assets.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  // Safari 16 and later (iOS 16 is still common on phones): syntax newer than that is rewritten at build time, and a
  // regular expression it cannot parse (a lookbehind before 16.4) becomes a RegExp built at run time, so one such
  // literal cannot stop the whole file from loading.
  build: { outDir: '../dist', emptyOutDir: true, target: ['es2022', 'safari16', 'chrome100', 'firefox100', 'edge100'] },
  server: { proxy: { '/api': 'http://localhost:8787', '/mcp': 'http://localhost:8787' } },
});

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const server = 'http://localhost:8080';
export default defineConfig({
  plugins: [react()],
  // Nothing inline: the content security policy allows only files from this origin.
  build: { assetsInlineLimit: 0, modulePreload: { polyfill: false }, chunkSizeWarningLimit: 700 },
  server: { port: 5173, proxy: { '/api': server, '/mcp': server, '/oauth/token': server, '/oauth/register': server, '/.well-known': server } },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'] },
});

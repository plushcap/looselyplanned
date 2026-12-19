import { defineConfig } from 'vitest/config';
import { loadEnvFile } from 'node:process';
loadEnvFile(new URL('.env.test', import.meta.url).pathname);
export default defineConfig({ test: { include: ['src/**/*.test.ts'], fileParallelism: false, testTimeout: 30_000, hookTimeout: 60_000 } });

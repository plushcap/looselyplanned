import { defineConfig } from 'vitest/config';
import { loadEnvFile } from 'node:process';
loadEnvFile(new URL('.env.test', import.meta.url).pathname);
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      include: ['src/**/*.ts'],
      exclude: [
        'src/test/**',
        'src/**/*.test.ts',
        'src/scripts/**',
        'src/main.ts',
        'src/worker.ts',
        'src/db/schema.generated.ts',
      ],
      reporter: ['text-summary', 'json-summary', 'lcov'],
      reportOnFailure: true,
      thresholds: { statements: 74, branches: 62, functions: 68, lines: 77 },
    },
  },
});

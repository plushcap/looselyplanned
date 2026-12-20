import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  outputDir: 'e2e/results/traces',
  fullyParallel: true,
  workers: process.env['CI'] ? 4 : 10,
  timeout: 45_000,
  reporter: [['list']],
  use: {
    actionTimeout: 10_000,
    baseURL: 'http://localhost:8090',
    trace: 'retain-on-failure',
    timezoneId: 'America/New_York',
  },
  projects: [
    { name: 'setup', testMatch: 'setup.spec.ts' },
    { name: 'pages', testMatch: /(pages|use)\.spec\.ts/, dependencies: ['setup'] },
    { name: 'last', testMatch: 'last.spec.ts', dependencies: ['pages'] },
  ],
  webServer: {
    command: 'scripts/e2e-server.sh',
    url: 'http://localhost:8090/health',
    reuseExistingServer: false,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});

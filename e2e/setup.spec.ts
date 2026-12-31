import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seed } from './seed.ts';

const PASSWORD = 'correct horse battery staple';
let context: BrowserContext, page: Page;
const problems: string[] = [];
test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ browser }) => {
  await mkdir('e2e/results', { recursive: true });
  context = await browser.newContext({ baseURL: 'http://localhost:8090', timezoneId: 'America/New_York' });
  page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`${page.url()}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`${page.url()}: ${m.text()}`);
  });
});
test.afterAll(() => context.close());

test('sets up a household, then requires a passkey', async () => {
  // A real authenticator, in software: Chromium signs with it as it would with a security key.
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const code = execFileSync('node', ['--env-file=.env.test', 'src/scripts/setup-code.ts'], {
    cwd: 'server',
    encoding: 'utf8',
  }).trim();
  await page.goto('/');
  await page.getByLabel('Setup code').fill(code);
  await page.getByLabel('Household name').fill('The Alders');
  await page.getByLabel('Your first name').fill('Alex');
  await page.getByLabel('Username').fill('alex');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Set it up' }).click();
  await expect(page.getByRole('heading', { name: 'One more step' })).toBeVisible();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByLabel('Name it').fill('Test key');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Alex/ })).toBeVisible();
});
test('signs out, and in again with the passkey', async () => {
  // It also makes everything the other tests look at.
  test.setTimeout(120_000);
  await page.goto('/settings/account');
  await page.getByRole('button', { name: 'Sign out' }).last().click();
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Alex/ })).toBeVisible();
  const { today } = await page.evaluate(async () => (await fetch('/api/session')).json());
  await writeFile('e2e/results/ids.json', JSON.stringify(await seed(page, today)));
  await context.storageState({ path: 'e2e/results/state.json' });
});

test('nothing failed in the browser', () => {
  expect(problems).toEqual([]);
});

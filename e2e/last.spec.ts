import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { act } from './seed.ts';

test.use({ storageState: 'e2e/results/state.json', viewport: { width: 1440, height: 900 } });
test('a long list goes on past the first hundred', async ({ page }) => {
  await page.goto('/purchases');
  await page.evaluate(async () => {
    const { csrf } = await (await fetch('/api/session')).json() as { csrf: string };
    await Promise.all(Array.from({ length: 105 }, (_, i) => fetch('/api/actions/purchases.create', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ item: `Shelf ${i}` }) })));
  });
  await page.reload();
  await expect(page.locator('tbody tr')).toHaveCount(100);
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect.poll(() => page.locator('tbody tr').count()).toBeGreaterThan(104);
  await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
});
test('a backup is made, checked and restored with a key the server never sees', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', (r) => { const b = r.postData(); if (b) sent.push(b); });
  await page.goto('/settings/backups');
  await page.getByRole('button', { name: 'Make a key' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save the private key' }).first().click()]);
  const keyFile = await download.path(), key = readFileSync(keyFile, 'utf8').match(/AGE-SECRET-KEY-\S+/)![0];
  await page.getByLabel('Name this key').fill('In the safe');
  await page.getByRole('button', { name: 'Add this key' }).click();
  await expect(page.getByText('Post-quantum')).toBeVisible();
  await page.getByRole('button', { name: 'Back up now' }).click();
  await page.getByRole('button', { name: 'Check', exact: true }).click({ timeout: 60_000 });
  await page.getByLabel('Private key file').setInputFiles(keyFile);
  await page.getByRole('button', { name: 'Check it' }).click();
  await expect(page.getByText(/This backup is good/)).toBeVisible({ timeout: 60_000 });
  await act(page, 'tasks.create', { title: 'Made after the backup' });
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await page.getByLabel('Private key file').setInputFiles(keyFile);
  await page.getByLabel('Type RESTORE to confirm').fill('RESTORE');
  await page.getByRole('button', { name: 'Replace everything with this backup' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible({ timeout: 60_000 });
  expect(sent.some((b) => b.includes(key))).toBe(false);
});

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

test.use({ storageState: 'e2e/results/state.json', viewport: { width: 1440, height: 900 } });
test('a long list goes on past the first hundred', async ({ page }) => {
  await page.goto('/purchases');
  await page.evaluate(async () => {
    const { csrf } = (await (await fetch('/api/session')).json()) as { csrf: string };
    await Promise.all(
      Array.from({ length: 105 }, (_, i) =>
        fetch('/api/actions/purchases.create', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ item: `Shelf ${i}` }),
        }),
      ),
    );
  });
  await page.reload();
  const rows = page.locator('main .pane-list a.line');
  await expect(rows).toHaveCount(100);
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect.poll(() => rows.count()).toBeGreaterThan(104);
  await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
  // A table is sorted here, so it has all of them.
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await page.reload();
  await expect.poll(() => page.locator('tbody tr').count()).toBeGreaterThan(104);
});
test('a backup is made by the worker and checked with a key the server never sees', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', (r) => {
    const b = r.postData();
    if (b) sent.push(b);
  });
  await page.goto('/settings/backups');
  await page.getByRole('button', { name: 'Make a key' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save the private key' }).first().click(),
  ]);
  const keyFile = await download.path(),
    key = readFileSync(keyFile, 'utf8').match(/AGE-SECRET-KEY-\S+/)![0];
  await page.getByLabel('Name this key').fill('In the safe');
  await page.getByRole('button', { name: 'Add this key' }).click();
  await expect(page.getByText('Post-quantum')).toBeVisible();
  // The worker makes the day's own backup a minute after it starts, which can be now. Only one runs at a time, so ours
  // is refused meanwhile, and asked for again.
  await expect(async () => {
    await page.getByRole('button', { name: 'Back up now' }).click({ timeout: 5000 });
    await expect(page.getByText('Backup made').last()).toBeVisible({ timeout: 12_000 });
  }).toPass();
  await page.getByRole('button', { name: 'Check', exact: true }).first().click();
  await page.getByLabel('Private key file').setInputFiles(keyFile);
  await expect(async () => {
    await page.getByRole('button', { name: 'Check it' }).click({ timeout: 5000 });
    await expect(page.getByText(/This backup is good/)).toBeVisible({ timeout: 12_000 });
  }).toPass();
  // Restoring is a command on the server, never a button: the app doesn't hold the owner's password.
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0);
  expect(sent.some((b) => b.includes(key))).toBe(false);
});

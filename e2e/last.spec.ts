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
test('a contact is chosen by searching, however many there are', async ({ page }) => {
  await page.goto('/purchases');
  await page.evaluate(async () => {
    const { csrf } = (await (await fetch('/api/session')).json()) as { csrf: string };
    for (let i = 0; i < 230; i += 10)
      await Promise.all(
        Array.from({ length: 10 }, (_, n) =>
          fetch('/api/actions/contacts.create', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({
              kind: 'organization',
              displayName: `Repair shop ${String(i + n).padStart(3, '0')}`,
              phone: `843-555-${String(1000 + i + n)}`,
            }),
          }),
        ),
      );
  });
  await page.goto('/purchases');
  await page
    .getByRole('link', { name: /Dishwasher/ })
    .first()
    .click();
  await page.getByRole('button', { name: 'Add warranty' }).click();
  const form = page.getByRole('dialog', { name: 'Add a warranty' }),
    field = form.getByRole('button', { name: 'Who to call for a claim: ' }),
    window = page.getByRole('dialog', { name: 'Who to call for a claim' }),
    search = window.getByRole('combobox'),
    found = window.getByRole('option');
  await form.getByLabel('Coverage').fill('Parts');
  await form.getByLabel('Length in months').fill('12');
  // Escape closes only the search.
  await field.click();
  await expect(search).toBeFocused();
  await expect.poll(() => found.count()).toBeGreaterThan(40);
  await search.press('Escape');
  await expect(window).toBeHidden();
  await expect(field).toBeFocused();
  await expect(form.getByLabel('Coverage')).toHaveValue('Parts');
  // One far past the first two hundred, by name and then by phone number.
  await field.click();
  await search.fill('shop 229');
  await expect(found).toHaveCount(1);
  await search.fill('555-1228');
  await expect(found).toHaveText([/Repair shop 228/]);
  // The keyboard alone: arrows move, and Enter takes it without sending the form.
  await search.fill('Repair shop');
  await expect.poll(() => found.count()).toBe(50);
  await window.getByRole('button', { name: 'Show more' }).click();
  await expect.poll(() => found.count()).toBe(100);
  await search.fill('Repair shop 22');
  await expect(found).toHaveCount(10);
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(window).toBeHidden();
  await expect(form.getByRole('button', { name: 'Who to call for a claim: Repair shop 221' })).toBeFocused();
  await form.getByRole('button', { name: 'Add warranty' }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText('Claims: Repair shop 221')).toBeVisible();
  // It is named when the form opens again. It isn't on the first page of results, so Enter there changes nothing.
  await page.getByRole('button', { name: 'Edit Parts' }).click();
  await page.getByRole('button', { name: 'Who to call for a claim: Repair shop 221' }).click();
  await search.press('Enter');
  await expect.poll(() => found.count()).toBeGreaterThan(40);
  await search.press('Enter');
  await search.press('Escape');
  await page.getByRole('button', { name: 'Who to call for a claim: Repair shop 221' }).click();
  await window.getByRole('option', { name: 'Nobody yet' }).click();
  await expect(page.getByRole('button', { name: 'Who to call for a claim: Nobody yet' })).toBeVisible();
});
/** Both make backups and look at the one list of them, so one follows the other. */
test.describe.serial('backups', () => {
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
  test('backups are copied to S3 once the stack’s outputs are pasted in', async ({ page, request }) => {
    const templateFrom = async (button: string): Promise<string> => {
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: button, exact: true }).click(),
      ]);
      expect(download.suggestedFilename()).toBe('looselyplanned-backups-s3.yaml');
      return readFileSync(await download.path(), 'utf8');
    };
    // What CloudFormation does with a template: AWS trusts the server, and the stack has four outputs.
    const runStack = async (template: string) =>
      (await (await request.post('http://127.0.0.1:8092', { data: template })).json()) as Record<string, string>;
    await page.goto('/settings/backups');
    const old = await templateFrom('Download the template');
    expect(old).not.toContain('PRIVATE KEY');
    // Again gives the same certificate: the stack may already trust it.
    expect(await templateFrom('Download the template again')).toBe(old);
    const outputs = await runStack(old);
    const fill = async (o: Record<string, string>) => {
      for (const [name, value] of Object.entries(o)) await page.getByLabel(name).fill(value);
      await page.getByRole('button', { name: 'Connect to S3' }).click();
    };
    await fill({ ...outputs, BucketName: 'another-bucket' });
    await expect(page.getByText('There is no S3 bucket with that name.')).toBeVisible();
    await fill(outputs);
    await expect(page.getByText('Copied to S3').first()).toBeVisible();
    await expect(page.getByText('Not in S3')).toHaveCount(0);
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText(/^S3 answers: [1-9]/)).toBeVisible();
    // The certificate is replaced: AWS still trusts the old one, so nothing can be checked, which isn’t “not there”.
    await page.getByRole('button', { name: 'New certificate' }).click();
    const renewed = await templateFrom('Make a new certificate');
    expect(renewed).not.toBe(old);
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText('Couldn’t check S3')).toBeVisible();
    await expect(page.getByText('Copied to S3')).toHaveCount(0);
    await expect(page.getByText('Not in S3')).toHaveCount(0);
    await page.getByRole('button', { name: 'Copy now' }).click();
    await expect(page.getByText('Backups were not copied')).toBeVisible();
    await runStack(renewed);
    await page.getByRole('button', { name: 'Copy now' }).click();
    await expect(page.getByText('Copied to S3').first()).toBeVisible();
    await expect(page.getByText('Backups were not copied')).toHaveCount(0);
    await page.getByRole('link', { name: 'step-by-step guide' }).first().click();
    await expect(page.getByRole('heading', { name: 'If the server is stolen' })).toBeVisible();
    await page.getByRole('main').getByRole('link', { name: 'Backups', exact: true }).first().click();
    await page
      .locator('section', { hasText: 'Copies in Amazon S3' })
      .getByRole('button', { name: 'Disconnect' })
      .click();
    await page.getByRole('dialog').getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByRole('button', { name: 'Download the template', exact: true })).toBeVisible();
  });
});

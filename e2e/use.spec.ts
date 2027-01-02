import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { addDays, type DayValue } from '@lp/shared';
import { act, pick } from './seed.ts';
const { TOTP } = createRequire(new URL('../server/package.json', import.meta.url))(
  'otpauth',
) as typeof import('otpauth');

test.use({ storageState: 'e2e/results/state.json', viewport: { width: 1440, height: 900 } });
const order = (page: Page) => page.locator('main .pane-list .task-line .title').allInnerTexts();

test('a task: add it, rank it by keyboard and by dragging, finish it and take that back', async ({ page }) => {
  await page.goto('/tasks');
  // The list is in due order until it's asked for by rank, which is the only one that can be dragged.
  await expect(page.locator('main .handle')).toHaveCount(0);
  await page.getByLabel('Sort').selectOption('rank');
  const rows = page.locator('main .pane-list .task-line');
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('dialog').getByLabel('Task', { exact: true }).fill('Order firewood');
  await page.getByRole('dialog').getByRole('button', { name: 'Add task' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(rows.filter({ hasText: 'Order firewood' })).toBeVisible();
  const before = await order(page),
    at = before.findIndex((t) => t.includes('Order firewood')),
    handles = rows.locator('.handle');
  const up = at > 0 ? -1 : 1;
  await handles.nth(at).press(up < 0 ? 'ArrowUp' : 'ArrowDown');
  await expect.poll(async () => (await order(page)).findIndex((t) => t.includes('Order firewood'))).toBe(at + up);
  // The key moved a row near the end, and the page went down to it: hovering brings the first back into reach.
  await handles.nth(0).hover();
  const now = await order(page),
    from = (await handles.nth(0).boundingBox())!,
    to = (await rows.nth(2).boundingBox())!;
  await page.mouse.move(from.x + 8, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(to.x + 60, to.y + to.height / 2, { steps: 6 });
  await page.mouse.move(to.x + 60, to.y + to.height - 4, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await order(page))[2]).toBe(now[0]);
  await page.reload();
  await expect.poll(async () => (await order(page))[2]).toBe(now[0]);
  await rows.filter({ hasText: 'Order firewood' }).locator('button.check').click();
  await expect(rows.filter({ hasText: 'Order firewood' })).toBeHidden();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(rows.filter({ hasText: 'Order firewood' })).toBeVisible();
});
test('the menu goes in a person’s own order, on a phone too, and back', async ({ page }) => {
  await page.goto('/settings/account');
  const menu = page.locator('nav.sidebar a:not(.home)'),
    dialog = page.getByRole('dialog'),
    rows = dialog.locator('.line');
  await expect(menu.first()).toHaveText('Home');
  const usual = await menu.allInnerTexts();
  await page.getByRole('button', { name: 'Change the order' }).click();
  // Three places up with the keyboard, which stays on the page being moved, either way.
  await dialog.getByRole('button', { name: 'Move Trips.' }).focus();
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowUp'])
    await page.keyboard.press(key);
  await expect(rows).toHaveText(['Home', 'Trips', ...usual.filter((n) => !['Home', 'Trips'].includes(n))]);
  const from = (await rows.filter({ hasText: 'Healthcare' }).locator('.handle').boundingBox())!,
    to = (await rows.first().boundingBox())!;
  await page.mouse.move(from.x + 8, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(to.x + 60, to.y + to.height / 2, { steps: 6 });
  await page.mouse.move(to.x + 60, to.y + 4, { steps: 3 });
  await page.mouse.up();
  await expect(rows.first()).toHaveText('Healthcare');
  expect(await menu.allInnerTexts()).toEqual(usual);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const mine = ['Healthcare', 'Home', 'Trips', ...usual.filter((n) => !['Healthcare', 'Home', 'Trips'].includes(n))];
  await expect(menu).toHaveText(mine);
  await page.reload();
  await expect(menu).toHaveText(mine);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('nav.tabs a')).toHaveText(['Home', 'Trips', 'Tasks', 'Projects']);
  await page.getByRole('button', { name: 'More' }).click();
  await expect(page.getByRole('navigation', { name: 'More' }).getByRole('link').first()).toHaveText('Healthcare');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Change the order' }).click();
  await dialog.getByRole('button', { name: 'Usual order' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(menu).toHaveText(usual);
});
/** A folder in the list beside the files. */
const folderNamed = (page: Page, name: string) =>
  page
    .getByRole('navigation', { name: 'Folders', exact: true })
    .getByRole('button', { name: new RegExp(`^${name}( ?\\d+)?$`) });
test('a file goes into its project’s folder and opens again', async ({ page }) => {
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Finish the basement' }).click();
  const files = page.waitForResponse(/documents\.list/);
  await page
    .getByRole('main')
    .getByRole('link', { name: /^Documents/ })
    .click();
  await files;
  await page.getByLabel('Choose files').setInputFiles({
    name: 'framing-quote.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Framing: 2,400 dollars'),
  });
  const link = page.getByRole('link', { name: /framing-quote/ });
  await expect(link).toBeVisible();
  const answer = await page.request.get((await link.getAttribute('href'))!);
  expect(await answer.text()).toBe('Framing: 2,400 dollars');
  expect(answer.headers()['x-content-type-options']).toBe('nosniff');
  await page.getByRole('link', { name: 'Open its folder in Documents' }).click();
  await expect(page.getByRole('link', { name: 'Open the project' })).toBeVisible();
  await expect(page.getByRole('link', { name: /framing-quote/ })).toBeVisible();
});
test('a file shows on another item too, and stops when unlinked there', async ({ page }) => {
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Finish the basement' }).click();
  const files = page.waitForResponse(/documents\.list/);
  await page
    .getByRole('main')
    .getByRole('link', { name: /^Documents/ })
    .click();
  await files;
  await page.getByLabel('Choose files').setInputFiles({
    name: 'tile-receipt.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Tile: 300 dollars'),
  });
  await expect(page.getByRole('link', { name: /tile-receipt/ })).toBeVisible();
  await page.getByRole('button', { name: 'tile-receipt.txt: more' }).click();
  await page.getByRole('button', { name: 'Show on another item' }).click();
  await page.getByRole('dialog', { name: 'Link to' }).getByLabel('Search by name').fill('Grandparents');
  await page.getByRole('option', { name: /Grandparents in spring/ }).click();
  await expect(page.getByLabel('tile-receipt.txt also shows on').getByText('Grandparents in spring')).toBeVisible();
  await page.goto('/trips');
  await page.getByRole('link', { name: 'Grandparents in spring' }).click();
  await page.getByRole('tab', { name: 'Documents' }).click();
  await expect(page.getByRole('link', { name: /tile-receipt/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Filed in .*Finish the basement Project/ })).toBeVisible();
  await page.getByRole('button', { name: 'tile-receipt.txt: more' }).click();
  await page.getByRole('button', { name: 'Stop showing it here' }).click();
  await expect(page.getByRole('link', { name: /tile-receipt/ })).toBeHidden();
});
test('an ID number shows only when asked for', async ({ page }) => {
  await page.goto('/family');
  const card = page.getByRole('region', { name: /passport/i });
  await expect(card.getByText('•••• 5678')).toBeVisible();
  await expect(page.getByText('X12345678')).toHaveCount(0);
  await card.getByRole('button', { name: 'Show number' }).click();
  await expect(card.getByText('X12345678')).toBeVisible();
  await card.getByRole('button', { name: 'Hide' }).click();
  await expect(page.getByText('X12345678')).toHaveCount(0);
});
test('a person joins by invitation, needs a second factor, and can’t reach the owner’s pages', async ({
  page,
  browser,
}) => {
  await page.goto('/settings/roles');
  await page.locator('.card', { hasText: 'Sam' }).getByRole('button', { name: 'Invite' }).click();
  const url = await page.getByRole('dialog').locator('.mono').innerText();
  // Until the Owner sets email up, the dialog says where to.
  await expect(page.getByRole('dialog').getByRole('link', { name: 'Settings › Email' })).toBeVisible();
  const other = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      baseURL: 'http://localhost:8090',
    }),
    sam = await other.newPage();
  await sam.goto(url);
  await sam.getByLabel('Username').fill('sam');
  await sam.getByLabel('Password').fill('short');
  await sam.getByRole('button', { name: 'Join' }).click();
  await expect(sam.getByRole('alert')).toBeVisible();
  await sam.getByLabel('Password').fill('another long enough phrase');
  await sam.getByRole('button', { name: 'Join' }).click();
  await expect(sam.getByRole('heading', { name: 'One more step' })).toBeVisible();
  expect(
    await sam.evaluate(
      async () =>
        (
          await fetch('/api/actions/home.get', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-csrf-token': (await (await fetch('/api/session')).json()).csrf,
            },
            body: '{}',
          })
        ).status,
    ),
  ).toBe(403);
  await sam.getByRole('button', { name: 'Set up' }).click();
  const secret = (await sam.getByRole('dialog').locator('p.mono').innerText()).replaceAll(' ', '');
  await sam.getByLabel('The six-digit code it shows').fill(new TOTP({ secret }).generate());
  await sam.getByRole('button', { name: 'Turn it on' }).click();
  await expect(sam.getByText('Save your recovery codes')).toBeVisible();
  const recovery = (await sam.locator('.codes').innerText()).split('\n')[0]!.trim();
  await sam.getByRole('button', { name: 'I saved them' }).click();
  await expect(sam.getByRole('heading', { name: /Good .*, Sam/ })).toBeVisible();
  await sam.goto('/settings/backups');
  await expect(sam.getByText('These settings are for the Owner.')).toBeVisible();
  expect((await other.request.get('/api/backups')).status()).toBe(403);
  // Signing in again asks for the code, and takes a recovery code in its place.
  await sam.goto('/settings/account');
  await sam.getByRole('button', { name: 'Sign out' }).last().click();
  await sam.getByLabel('Username').fill('sam');
  await sam.getByLabel('Password').fill('another long enough phrase');
  await sam.getByRole('button', { name: 'Sign in', exact: true }).click();
  await sam.getByLabel('Code from your authenticator app').fill(recovery);
  await sam.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(sam.getByRole('heading', { name: /Good .*, Sam/ })).toBeVisible();
  // What was open can be read with no connection, until signing out.
  await sam.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Trips' }).click();
  await expect(sam.getByRole('heading', { name: 'Trips', level: 1 })).toBeVisible();
  await sam.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await sam.reload();
  const trip = sam.locator('main a[href^="/trips/"]').first(),
    name = await trip.innerText();
  await sam.waitForTimeout(4000);
  await other.setOffline(true);
  await sam.reload();
  await expect(sam.getByText('You’re offline.')).toBeVisible();
  await expect(trip).toHaveText(name, { useInnerText: true });
  await other.setOffline(false);
  await sam.goto('/settings/account');
  await other.setOffline(true);
  await sam.getByRole('button', { name: 'Sign out' }).last().click();
  await expect(sam.getByText(/You’re still signed in/)).toBeVisible();
  await other.setOffline(false);
  await sam.getByRole('button', { name: 'Sign out' }).last().click();
  await expect(sam.getByLabel('Username')).toBeVisible();
  await other.setOffline(true);
  await sam.reload();
  await expect(sam.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(sam.getByText('You’re offline.')).toHaveCount(0);
  await other.close();
});
test('an MCP client connects through the consent page with less than it asked for', async ({ page }) => {
  const verifier = randomBytes(32).toString('base64url'),
    back = 'http://127.0.0.1:8099/callback';
  const { client_id } = (await (
    await page.request.post('/oauth/register', {
      data: {
        client_name: 'Test client',
        redirect_uris: [back],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
    })
  ).json()) as { client_id: string };
  await page.route(`${back}*`, (r) => r.fulfill({ body: 'back' }));
  await page.goto(
    `/oauth/authorize?${new URLSearchParams({ client_id, redirect_uri: back, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'xyz', scope: 'tasks:read tasks:write trips:read trips:write', resource: 'http://localhost:8090/mcp' })}`,
  );
  await expect(page.getByRole('heading', { name: 'Connect Test client' })).toBeVisible();
  await page.getByLabel('Trips').selectOption('none');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.waitForURL(`${back}*`);
  const params = new URL(page.url()).searchParams;
  expect(params.get('state')).toBe('xyz');
  const token = (await (
    await page.request.post('/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        code: params.get('code')!,
        client_id,
        redirect_uri: back,
        code_verifier: verifier,
        resource: 'http://localhost:8090/mcp',
      },
    })
  ).json()) as { access_token: string; scope: string };
  expect(token.access_token).toBeTruthy();
  expect(token.scope).not.toContain('trips');
  await page.goto('/settings/mcp');
  await expect(page.getByRole('cell', { name: 'Test client', exact: true })).toBeVisible();
});
test('a token for a client on the home network: shown once with its setup, held to its areas, then changed', async ({
  page,
}) => {
  /** Answers the step-up dialog with the password when it comes up: the session may be older than five minutes. */
  const confirmIfAsked = async () => {
    const dialog = page.getByRole('dialog', { name: 'Confirm it is you' });
    if (await dialog.isVisible({ timeout: 1500 }).catch(() => false)) {
      await dialog.getByLabel('Password').fill('correct horse battery staple');
      await dialog.getByRole('button', { name: 'Confirm' }).click();
    }
  };
  const tools = (token: string, name: string, args: unknown = {}) =>
    page.request.post('/mcp', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
  /** Whether a tool call was refused, from the answer's event stream. */
  const refused = async (token: string, name: string, args: unknown = {}) => {
    const text = await (await tools(token, name, args)).text();
    return (
      (
        JSON.parse(
          text
            .split('\n')
            .find((l) => l.startsWith('data: '))!
            .slice(6),
        ) as { result: { isError?: boolean } }
      ).result.isError === true
    );
  };
  await page.goto('/settings/mcp');
  await page.getByRole('button', { name: 'Create a token' }).first().click();
  const form = page.getByRole('dialog', { name: 'Create a token' });
  await form.getByLabel('Where you’ll use it').fill('Claude Code on the laptop');
  await form.getByLabel('Your agent’s name').fill('Atlas');
  await form.getByLabel('Trips').selectOption('read');
  await form.getByRole('button', { name: 'Create token' }).click();
  await confirmIfAsked();
  const shown = page.getByRole('dialog', { name: 'Your new token' });
  await expect(shown).toBeVisible();
  const token = (await shown.locator('pre.snippet').first().innerText()).trim();
  expect(token).toMatch(/^lppat_/);
  await expect(shown.getByText(`--header "Authorization: Bearer ${token}"`)).toBeVisible();
  await shown.getByRole('tab', { name: 'Claude Desktop' }).click();
  await expect(shown.getByText(`"AUTH_HEADER": "Bearer ${token}"`)).toBeVisible();
  await page.screenshot({ path: 'e2e/shots/mcp-token-shown.png', fullPage: true });
  await shown.getByRole('button', { name: 'Done' }).click();

  const row = page.getByRole('row', { name: /^Claude Code on the laptop/ });
  await expect(row).toContainText('Token');
  await expect(row).toContainText('See tasks, trips');
  expect(await refused(token, 'trips_list')).toBe(false);
  expect(await refused(token, 'tasks_create', { title: 'Not allowed' })).toBe(true);

  await row.getByRole('button', { name: /Change what/ }).click();
  const access = page.getByRole('dialog', { name: /may reach/ });
  await access.getByLabel('Tasks').selectOption('write');
  await access.getByRole('button', { name: 'Save' }).click();
  await confirmIfAsked();
  await expect(row).toContainText('Change tasks');
  expect(await refused(token, 'tasks_create', { title: 'From a token' })).toBe(false);

  await row.getByRole('button', { name: /Disconnect/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disconnect' }).click();
  await expect(row).toHaveCount(0);
  expect((await tools(token, 'trips_list')).status()).toBe(401);
});
test('an agent’s merge waits behind the bell until its person approves it', async ({ page }) => {
  await page.goto('/');
  const make = async (): Promise<string> => (await act(page, 'contacts.create', { displayName: 'Dr. Priya Twice' })).id;
  const keepId = await make(),
    mergeId = await make();
  await page.goto('/settings/mcp');
  await page.getByRole('button', { name: 'Create a token' }).first().click();
  const form = page.getByRole('dialog', { name: 'Create a token' });
  await form.getByLabel('Where you’ll use it').fill('Merging client');
  await form.getByLabel('Your agent’s name').fill('Atlas');
  await form.getByLabel('Contacts').selectOption('write');
  await form.getByRole('button', { name: 'Create token' }).click();
  const shown = page.getByRole('dialog', { name: 'Your new token' }),
    confirm = page.getByRole('dialog', { name: 'Confirm it is you' });
  await expect(shown.or(confirm).first()).toBeVisible();
  if (await confirm.isVisible()) {
    await confirm.getByLabel('Password').fill('correct horse battery staple');
    await confirm.getByRole('button', { name: 'Confirm' }).click();
  }
  const token = (await shown.locator('pre.snippet').first().innerText()).trim();
  const answer = await page.request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'contacts_merge', arguments: { keepId, mergeId } },
    },
  });
  const said = await answer.text();
  expect(said).toContain('pending_approval');
  expect(said).toContain('Notifications (the bell at the top)');

  await page.goto('/');
  await page.getByRole('button', { name: /^Notifications, \d+ new/ }).click();
  await page.getByRole('link', { name: /waiting on you/ }).click();
  await expect(page.getByRole('heading', { name: 'Waiting for you' })).toBeVisible();
  const request = page.locator('.card', { hasText: 'contacts: merge' });
  await expect(request.getByRole('definition')).toHaveText(Array(2).fill('“Dr. Priya Twice” (contact)'));
  await page.screenshot({ path: 'e2e/shots/agent-request.png' });
  expect((await act(page, 'contacts.get', { id: mergeId })).status).not.toBe('merged');
  await request.getByRole('button', { name: 'Approve' }).click();
  await expect(request).toHaveCount(0);
  expect((await act(page, 'contacts.get', { id: mergeId })).status).toBe('merged');
});
test('typing in a task survives a slow answer, and choosing its repeat again changes nothing', async ({ page }) => {
  await page.goto('/tasks');
  const { id } = await act(page, 'tasks.create', {
    title: 'Book the sweep',
    dueOn: '2027-03-01',
    repeat: { unit: 'month', every: 3, day: 1 },
  });
  await page.goto(`/tasks/${id}`);
  await page.getByLabel('Title').fill('Book the chimney sweep');
  await page.route('**/api/actions/tasks.get', async (r) => {
    await new Promise((go) => setTimeout(go, 700));
    await r.continue();
  });
  await page.locator('#t-notes').click();
  await page.keyboard.type('Ask about the flue');
  await page.waitForTimeout(1500);
  await expect(page.locator('#t-notes')).toHaveValue('Ask about the flue');
  await page.getByRole('button', { name: 'Monthly' }).click();
  await expect.poll(async () => (await act(page, 'tasks.get', { id })).notes).toBe('Ask about the flue');
  expect(await act(page, 'tasks.get', { id })).toMatchObject({
    title: 'Book the chimney sweep',
    repeatRule: { unit: 'month', every: 3, day: 1 },
  });
  await page.getByRole('button', { name: 'Yearly' }).click();
  await page.getByLabel('Due', { exact: true }).fill('2027-05-09');
  await page.getByLabel('Due', { exact: true }).blur();
  await expect(page.getByText(/May 9, 2028/)).toBeVisible();
});
test('a file moves to another folder, and an old link to approvals still leads somewhere', async ({ page }) => {
  await page.goto('/documents');
  await act(page, 'documents.create_folder', { name: 'Manuals shelf' });
  await page.reload();
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'mower.txt', mimeType: 'text/plain', buffer: Buffer.from('Mow') });
  await page.getByRole('button', { name: 'mower.txt: more' }).click();
  await page.getByRole('button', { name: 'Move to…' }).click();
  await page.getByRole('combobox', { name: 'Search folders' }).fill('Manuals');
  await page.getByRole('option', { name: 'Manuals shelf' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await folderNamed(page, 'Manuals shelf').click();
  await expect(page.getByRole('heading', { name: 'Manuals shelf' })).toBeVisible();
  await expect(page.getByRole('link', { name: /mower/ })).toBeVisible();
  await page.goto('/approvals');
  await expect(page.getByRole('heading', { name: 'Notifications', level: 1 })).toBeVisible();
});
test('a health file moves out of its person’s Health folder only once asked about', async ({ page }) => {
  await page.goto('/');
  const me = JSON.parse(readFileSync('e2e/results/ids.json', 'utf8')) as Record<string, string>,
    { id } = await act(page, 'health.upload_document', {
      name: 'Knee x-ray.pdf',
      documentType: 'imaging',
      records: [{ type: 'visit', id: me['past'] }],
      contentBase64: Buffer.from('%PDF-1.7 knee').toString('base64'),
    }),
    ofVisit = async () =>
      (await act(page, 'health.list_documents')).some((d: { id: string }) => d.id === id) as boolean;
  await act(page, 'documents.create_folder', { name: 'Old scans' });
  const { folderId } = (await act(page, 'documents.search', { search: 'Knee x-ray' })).files[0];
  await page.goto(`/documents/${folderId}`);
  await page.getByRole('button', { name: 'Knee x-ray.pdf: more' }).click();
  await page.getByRole('button', { name: 'Move to…' }).click();
  await page.getByRole('combobox', { name: 'Search folders' }).fill('Old scans');
  await page.getByRole('option', { name: 'Old scans' }).click();
  const asks = page.getByRole('dialog', { name: 'Move out of Health' });
  await expect(asks).toBeVisible();
  expect(await ofVisit()).toBe(true);
  await asks.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(asks).toBeHidden();
  await expect.poll(ofVisit).toBe(false);
  // Back in, it asks only where there is something to lose.
  const { folderId: old } = (await act(page, 'documents.search', { search: 'Knee x-ray' })).files[0];
  await act(page, 'documents.update', { id, kind: 'warranty', expiresOn: '2030-01-31' });
  await page.goto(`/documents/${old}`);
  await page.getByRole('button', { name: 'Knee x-ray.pdf: more' }).click();
  await page.getByRole('button', { name: 'Move to…' }).click();
  await page.getByRole('combobox', { name: 'Search folders' }).fill('Health');
  await page
    .getByRole('option', { name: /Health/ })
    .first()
    .click();
  const into = page.getByRole('dialog', { name: 'Move into Health' });
  await expect(into).toContainText('the day it expires');
  await into.getByRole('button', { name: 'Move', exact: true }).click();
  await expect
    .poll(async () => (await act(page, 'documents.search', { search: 'Knee x-ray' })).files[0].kind)
    .toBe('health');
});
test('files and folders are dragged from one folder to another, and into order', async ({ page }) => {
  await page.goto('/purchases');
  const { id } = (await act(page, 'purchases.create', { item: 'Dragged desk' })) as { id: string },
    of = { for: { type: 'purchase', id } },
    make = (name: string) => act(page, 'documents.create_folder', { name, ...of });
  for (const name of ['Papers', 'Photos', 'Quotes']) await make(name);
  for (const name of ['one.txt', 'two.txt', 'three.txt'])
    await act(page, 'documents.upload', { name, contentBase64: Buffer.from(name).toString('base64'), ...of });
  await page.goto(`/purchases/${id}/documents`);
  const folders = page.getByRole('navigation', { name: 'Folders', exact: true }).getByRole('listitem'),
    folder = (name: string) => folders.filter({ hasText: name });
  await expect(page.getByRole('link', { name: 'Documents (3)' })).toBeVisible();
  // One file, then the two that are chosen.
  await page.getByRole('row', { name: /one\.txt/ }).dragTo(folder('Papers'));
  await expect(folder('Papers')).toContainText('1');
  await page.getByRole('checkbox', { name: 'Choose two.txt' }).check();
  await page.getByRole('checkbox', { name: 'Choose three.txt' }).check();
  await page.getByRole('row', { name: /two\.txt/ }).dragTo(folder('Papers'));
  await expect(folder('Papers')).toContainText('3');
  await expect(folder('Not in a folder')).toContainText('0');
  // Dropped on the top edge of another, a folder goes before it. Dropped in its middle, inside it.
  await folder('Quotes').dragTo(folder('Papers'), { targetPosition: { x: 60, y: 2 } });
  await expect(folders.filter({ hasText: /Quotes|Papers|Photos/ })).toHaveText([/Quotes/, /Papers/, /Photos/]);
  // The same without dragging.
  await folder('Quotes').getByRole('button', { name: 'Quotes: more' }).click();
  await page.getByRole('button', { name: 'Move down' }).click();
  await expect(folders.filter({ hasText: /Quotes|Papers|Photos/ })).toHaveText([/Papers/, /Quotes/, /Photos/]);
  await folder('Papers').dragTo(folder('Photos'));
  await expect(folder('Photos')).toContainText('3');
  await folder('Photos')
    .getByRole('button', { name: /^Photos/ })
    .first()
    .click();
  await expect(page.getByRole('cell', { name: 'Papers', exact: true })).toBeVisible();
  // Deleting a folder deletes nothing that is in it.
  await folder('Photos').getByRole('button', { name: 'Photos: more' }).click();
  await page.getByRole('button', { name: 'Delete folder' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete folder' }).click();
  await expect(folder('Photos')).toHaveCount(0);
  await expect(folder('Papers')).toContainText('3');
  await expect(page.getByRole('row', { name: /\.txt/ })).toHaveCount(3);
});
test('a file goes in the folder chosen for it, and one already in Documents can show there', async ({ page }) => {
  await page.goto('/purchases');
  const { id } = (await act(page, 'purchases.create', { item: 'Filed fridge' })) as { id: string };
  await act(page, 'documents.create_folder', { name: 'Manuals', for: { type: 'purchase', id } });
  await act(page, 'documents.upload', { name: 'Shared rebate.txt', contentBase64: 'YQ==' });
  await page.goto(`/purchases/${id}/documents`);
  await page.getByLabel('Folder the files go in').selectOption('Manuals');
  await page
    .getByLabel('Choose files')
    .setInputFiles({ name: 'fridge.txt', mimeType: 'text/plain', buffer: Buffer.from('Cold') });
  const row = page.getByRole('row', { name: /fridge\.txt/ });
  await expect(row.getByText('In Manuals')).toBeVisible();
  await page.getByRole('button', { name: 'Add one already in Documents' }).click();
  await page.getByRole('dialog').getByRole('combobox').fill('rebate');
  await page.getByRole('option', { name: /Shared rebate/ }).click();
  await expect(page.getByRole('row', { name: /Shared rebate/ })).toBeVisible();
  // What is kept elsewhere is not moved or deleted from here.
  await expect(page.getByRole('checkbox', { name: 'Choose Shared rebate.txt' })).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search by name' }).fill('fridge');
  await expect(page.getByRole('row', { name: /Shared rebate/ })).toHaveCount(0);
  await expect(row).toBeVisible();
});
test('a file dropped in a person’s Health folder is one of their health records', async ({ page }) => {
  await page.goto('/documents');
  const main = page.getByRole('main');
  await folderNamed(page, 'Health').click();
  await main.getByRole('cell', { name: 'Alex' }).getByRole('button').first().click();
  await expect(page.getByRole('heading', { name: /^Alex/ })).toBeVisible();
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill('Allergist');
  await page.getByRole('dialog').getByRole('button', { name: 'Add folder' }).click();
  await main.getByRole('cell', { name: 'Allergist' }).getByRole('button').click();
  await expect(page.getByRole('heading', { name: /^Allergist/ })).toBeVisible();
  await expect(page.getByText('Files added here are health records')).toBeVisible();
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'allergy-letter.txt', mimeType: 'text/plain', buffer: Buffer.from('Peanuts') });
  await expect(page.getByRole('link', { name: /allergy-letter/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /allergy-letter/ })).toContainText('Health record');
  await page.getByRole('link', { name: 'Open in Healthcare' }).click();
  await expect(page.getByRole('link', { name: 'allergy-letter.txt', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Open the folder allergy-letter.txt is in' }).click();
  await expect(page.getByRole('heading', { name: /^Allergist/ })).toBeVisible();
});
test('a contact’s photo is cropped to the square chosen, by keyboard', async ({ page }) => {
  const sharp = createRequire(new URL('../server/package.json', import.meta.url))('sharp') as typeof import('sharp');
  const half = (r: number, b: number) => ({
    create: { width: 200, height: 200, channels: 3 as const, background: { r, g: 0, b } },
  });
  // Red on the left, blue on the right: the middle square is half of each.
  const picture = await sharp({ create: { width: 400, height: 200, channels: 3, background: { r: 0, g: 0, b: 255 } } })
    .composite([{ input: await sharp(half(255, 0)).png().toBuffer(), left: 0, top: 0 }])
    .png()
    .toBuffer();
  await page.goto('/contacts');
  const { id } = (await act(page, 'contacts.create', { displayName: 'Cropped Carol' })) as { id: string };
  await page.goto(`/contacts/${id}`);
  await page
    .locator('input[type=file][accept^="image"]')
    .setInputFiles({ name: 'carol.png', mimeType: 'image/png', buffer: picture });
  const square = page.getByRole('button', { name: /The square to keep/ });
  await square.focus();
  for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowLeft');
  // A failed save keeps the dialog and the square chosen.
  await page.route(
    '**/api/actions/contacts.set_photo',
    (r) =>
      r.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Something went wrong.', code: 'INTERNAL' }),
      }),
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save photo' }).click();
  await expect(page.getByRole('button', { name: 'Save photo' })).toBeEnabled();
  await expect(page.getByRole('dialog', { name: 'Crop the photo' })).toBeVisible();
  await page.getByRole('button', { name: 'Save photo' }).click();
  await expect(page.getByText('Photo saved')).toBeVisible();
  const saved = await page.request.get(`/api/contacts/${id}/photo`);
  const { channels } = await sharp(await saved.body()).stats();
  expect(channels[0]!.mean).toBeGreaterThan(200);
  expect(channels[2]!.mean).toBeLessThan(50);
});
test('linking offers only what can be linked there', async ({ page }) => {
  const window = page.getByRole('dialog', { name: 'Link to' }),
    headings = () => window.getByRole('group').evaluateAll((g) => g.map((x) => x.getAttribute('aria-label')));
  // The trips page has loaded every trip, and a trip isn't linked to another.
  await page.goto('/trips');
  await page.getByRole('link', { name: 'Grandparents in spring' }).click();
  await page.getByRole('button', { name: 'Link a contact' }).click();
  await expect.poll(headings).toEqual(['Contacts']);
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Finish the basement' }).click();
  await page.getByRole('main').getByRole('button', { name: 'Add something' }).click();
  await expect.poll(headings).toEqual(['Trips', 'Autos', 'Houses', 'Stuff', 'Rooms', 'Purchases', 'Contacts']);
});
test('a doctor comes from Contacts, is archived and brought back, and shows on their contact', async ({ page }) => {
  await page.goto('/healthcare/doctors');
  await act(page, 'contacts.create', { firstName: 'Priya', lastName: 'Nair', tags: ['medical'] });
  await page.reload();
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Add a doctor' }).click();
  const dialog = page.getByRole('dialog');
  await pick(page, 'Who', 'Priya Nair');
  await dialog.getByLabel('Role').selectOption({ label: 'Eye care' });
  await dialog.getByRole('button', { name: 'Add doctor' }).click();
  await expect(dialog).toBeHidden();
  const row = main.locator('.list > div', { hasText: 'Priya Nair' });
  await expect(row).toContainText('Eye care');
  await row.getByRole('button', { name: 'Archive Priya Nair' }).click();
  await expect(
    main.locator('section', { hasText: 'Priya Nair' }).getByRole('button', { name: 'Bring back Priya Nair' }),
  ).toBeVisible();
  await main.getByRole('button', { name: 'Bring back Priya Nair' }).click();
  await expect(main.getByRole('button', { name: 'Archive Priya Nair' })).toBeVisible();
  // A visit with them is picked from the person's doctors, and the contact shows whom they look after.
  await page.goto('/healthcare/visits');
  await main.getByRole('button', { name: 'Plan a visit' }).click();
  await pick(page, 'With', 'Priya Nair (eye care)');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('link', { name: 'Priya Nair’s contact' })).toBeVisible();
  await page.getByRole('link', { name: 'Priya Nair’s contact' }).click();
  const part = page.getByRole('region', { name: 'Doctor to' });
  await expect(part).toContainText('Alex');
  await expect(part).toContainText('Eye care');
  await expect(part.getByRole('link', { name: /Alex: Checkup/ })).toBeVisible();
});
test('a new doctor is a shared contact, with its links, changed from both pages in the one form', async ({ page }) => {
  await page.goto('/healthcare/doctors');
  const main = page.getByRole('main'),
    dialog = page.getByRole('dialog'),
    row = main.locator('.list > div', { hasText: 'Bloom' });
  await main.getByRole('button', { name: 'Add a doctor' }).click();
  await expect(dialog.getByRole('button', { name: 'Who: Someone new' })).toBeVisible();
  await expect(dialog.getByLabel('Type')).toHaveValue('physician');
  await dialog.getByLabel('First name').fill('Tess');
  await dialog.getByLabel('Last name').fill('Bloom');
  await dialog.getByLabel('Website').fill('bloom.example.com');
  await dialog.getByLabel('Booking link').fill('not a page');
  await dialog.getByLabel('Role').selectOption({ label: 'Dentist' });
  await dialog.getByRole('button', { name: 'Add doctor' }).click();
  await expect(dialog.getByRole('alert')).toContainText('web address');
  await dialog.getByLabel('Booking link').fill('https://book.example.com/bloom');
  await dialog.getByRole('button', { name: 'Add doctor' }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText('Dentist');
  await expect(row.getByRole('link', { name: 'Tess Bloom’s website' })).toHaveAttribute(
    'href',
    'https://bloom.example.com',
  );
  await expect(row.getByRole('link', { name: 'Book a visit with Tess Bloom' })).toHaveAttribute(
    'href',
    'https://book.example.com/bloom',
  );
  // Care and contact change together from the Doctors page.
  await row.getByRole('button', { name: 'Edit Tess Bloom' }).click();
  await dialog.getByLabel('Phone').fill('843-555-0123');
  await dialog.getByLabel('Notes on their care').fill('Cleaning every six months');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText('Cleaning every six months');
  // The contact is found among the doctors in Contacts, and can't be deleted while someone has them.
  await page.goto('/contacts');
  await main.getByLabel('Doctors', { exact: true }).check();
  await main.getByLabel('Search contacts').fill('Bloom');
  await main
    .getByRole('region', { name: 'Contacts' })
    .getByRole('link', { name: /Tess Bloom/ })
    .click();
  await expect(main.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+18435550123');
  await expect(main.getByRole('link', { name: 'Book a visit' })).toBeVisible();
  const part = page.getByRole('region', { name: 'Doctor to' });
  await part.getByRole('button', { name: 'Edit care of Alex' }).click();
  await dialog.getByLabel('Role').selectOption({ label: 'Specialist' });
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(part).toContainText('Specialist');
  await main.getByRole('button', { name: 'Edit', exact: true }).click();
  await dialog.getByLabel('Health notes').fill('Takes our insurance');
  await dialog.getByLabel('Also known as').fill('Tess Bloom, DDS\nBloom Dental');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(main.getByText('Takes our insurance')).toBeVisible();
  // Another change leaves the other names whole, and what someone else changed since the form opened.
  await main.getByRole('button', { name: 'Edit', exact: true }).click();
  const id = page.url().split('/').pop()!;
  await act(page, 'contacts.update', { id, phone: '843-555-0456' });
  await dialog.getByLabel('Goes by').fill('Tessa');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(main.getByText('Goes by Tessa')).toBeVisible();
  const kept = (await act(page, 'contacts.get', { id })) as unknown as {
    provider: { aliases: string[] };
    methods: { value: string }[];
  };
  expect(kept.provider.aliases).toEqual(['Tess Bloom, DDS', 'Bloom Dental', 'Tess Bloom']);
  expect(kept.methods.map((m) => m.value)).toContain('843-555-0456');
  await main.getByRole('button', { name: 'Delete contact' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog.getByRole('alert')).toContainText('can’t be deleted');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(main.getByRole('heading', { name: 'Tessa Bloom' })).toBeVisible();
});
test('a doctor and their practice are linked from the form, the practice’s page and the Doctors tab', async ({
  page,
}) => {
  await page.goto('/healthcare/doctors');
  const main = page.getByRole('main'),
    dialog = page.getByRole('dialog'),
    at = (practice: string) => main.getByRole('region', { name: practice, exact: true });
  // A new doctor, with a practice that isn't in Contacts yet.
  await main.getByRole('button', { name: 'Add a doctor' }).click();
  await dialog.getByLabel('First name').fill('Ivo');
  await dialog.getByLabel('Last name').fill('Tarn');
  await expect(dialog.getByLabel('Specialty')).toBeHidden();
  await pick(page, 'Practice', 'Tarn Skin Care', true);
  await dialog.getByLabel('Specialty').fill('Dermatology');
  await dialog.getByLabel('Role').selectOption({ label: 'Specialist' });
  await dialog.getByRole('button', { name: 'Add doctor' }).click();
  await expect(dialog).toBeHidden();
  await expect(at('Tarn Skin Care')).toContainText('Ivo Tarn');
  await expect(at('Tarn Skin Care')).toContainText('Specialist · Dermatology');
  // The practice lists its doctors, says whom each sees, and takes another.
  await at('Tarn Skin Care').getByRole('link', { name: 'Tarn Skin Care' }).click();
  const here = main.getByRole('region', { name: 'Doctors here' });
  await expect(here).toContainText('Dermatology · Sees Alex');
  await here.getByRole('button', { name: 'Add a doctor' }).click();
  await expect(dialog.getByRole('button', { name: 'Practice: Tarn Skin Care' })).toBeVisible();
  await dialog.getByLabel('First name').fill('Una');
  await dialog.getByLabel('Last name').fill('Tarn');
  await dialog.getByRole('button', { name: 'Add doctor' }).click();
  await expect(dialog).toBeHidden();
  await expect(here).toContainText('Una Tarn');
  await expect(main.getByText('Practice · 2 doctors').first()).toBeVisible();
  // The doctor's page leads back to it, and their practice is cleared from there.
  await here.getByRole('link', { name: 'Una Tarn' }).click();
  await expect(main.getByRole('link', { name: 'Tarn Skin Care', exact: true })).toBeVisible();
  await main.getByRole('button', { name: 'Change', exact: true }).click();
  await dialog.getByRole('button', { name: 'Practice: Tarn Skin Care' }).click();
  await page.getByRole('dialog', { name: 'Practice', exact: true }).getByRole('option', { name: 'None' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(main.getByRole('button', { name: 'Change', exact: true })).toBeHidden();
  // A practice on the team gives its place to the doctor named for it.
  const lake = (
    (await act(page, 'contacts.create', { displayName: 'Lakeview Heart', kind: 'organization' })) as { id: string }
  ).id;
  await act(page, 'health.save_care_team', { contactId: lake, role: 'specialist', notes: 'Every spring' });
  await page.goto('/healthcare/doctors');
  await expect(at('Lakeview Heart')).toContainText('No doctor named yet');
  await at('Lakeview Heart').getByRole('button', { name: 'Name their doctor' }).click();
  await dialog.getByLabel('First name').fill('Bea');
  await dialog.getByLabel('Last name').fill('Lake');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(at('Lakeview Heart')).toContainText('Bea Lake');
  await expect(at('Lakeview Heart')).toContainText('Every spring');
  await expect(at('Lakeview Heart')).not.toContainText('No doctor named yet');
  // Someone with no practice gets one.
  const arden = at('No practice set').locator('.list > div', { hasText: 'Kenji Arden' });
  await arden.getByRole('button', { name: 'Set their practice' }).click();
  await pick(page, 'Practice', 'Lakeview Heart');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(at('Lakeview Heart')).toContainText('Kenji Arden');
  // What a job says stays in reach while it is at the practice.
  await at('Lakeview Heart').getByRole('link', { name: 'Kenji Arden' }).click();
  await main.getByRole('button', { name: 'Dates and details' }).click();
  await dialog.getByLabel('Department').fill('Retina');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(main.getByRole('region', { name: 'Kenji Arden' })).toContainText('Retina');
  // A try that failed part way doesn't stop the next one from saving what it says.
  await page.goto('/healthcare/doctors');
  await main.getByRole('button', { name: 'Edit Kenji Arden' }).click();
  await pick(page, 'Practice', 'Tarn Skin Care');
  await dialog.getByLabel('Since').fill('2026-05-01');
  await dialog.getByLabel('Until').fill('2026-04-01');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await pick(page, 'Practice', 'Lakeview Heart');
  await dialog.getByLabel('Until').fill('');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(at('Lakeview Heart')).toContainText('Kenji Arden');
});
test('a vaccine is recorded with what, where and when, then corrected and deleted', async ({ page }) => {
  await page.goto('/healthcare/vaccines');
  const main = page.getByRole('main'),
    dialog = page.getByRole('dialog'),
    row = main.locator('.list > div', { hasText: 'Hepatitis A' });
  await main.getByRole('button', { name: 'Add vaccine' }).click();
  await dialog.getByLabel('Date').fill('2026-03-14');
  await dialog.getByRole('button', { name: 'Add vaccine' }).click();
  await expect(dialog.getByRole('alert')).toContainText('What: choose one first');
  await pick(page, 'What', 'Hepatitis A', true);
  await pick(page, 'Where', 'Travel Clinic', true);
  await dialog.getByRole('button', { name: 'Add vaccine' }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText('Mar 14, 2026');
  await expect(row).toContainText('Travel Clinic');
  await row.getByRole('button', { name: /^Edit Hepatitis A/ }).click();
  await dialog.getByLabel('Date').fill('2026-03-15');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText('Mar 15, 2026');
  // The printed record has it, and Medications doesn't.
  await main.getByRole('link', { name: 'Vaccine record' }).click();
  await expect(main.getByRole('row', { name: /Hepatitis A/ })).toContainText('Travel Clinic');
  await page.goto('/healthcare/medications');
  await expect(main.getByRole('heading', { name: 'Taking now' })).toBeVisible();
  await expect(main.getByText('Hepatitis A')).toHaveCount(0);
  await page.goto('/healthcare/vaccines');
  await row.getByRole('button', { name: /^Delete Hepatitis A/ }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(row).toHaveCount(0);
});
/** A line chart's tip near its right edge names a day and a value, which its table has on one row. */
async function tipMatchesTable(chart: Locator) {
  const plot = chart.locator('.fit-plot, .chart').first();
  await plot.scrollIntoViewIfNeeded();
  const box = (await plot.boundingBox())!;
  await plot.hover({ position: { x: box.width - 26, y: box.height / 2 } });
  const tip = chart.locator('.chart-tip');
  await expect(tip).toBeVisible();
  const value = await tip.locator('strong').innerText(),
    day = (await tip.locator('span').last().innerText()).replace('Week of ', '');
  await chart.getByRole('button', { name: /Show the data/ }).click();
  await expect(chart.getByRole('row').filter({ hasText: day })).toContainText(value);
  await chart.getByRole('button', { name: /Show the chart/ }).click();
}
test('Fitness joins two trackers, and a chart gives up its numbers', async ({ page }) => {
  const main = page.getByRole('main');
  // A link kept from before the tabs were renamed, with the outcome Whoop sends a person back with.
  await page.goto('/wellness/daily?whoop=declined');
  await expect(page).toHaveURL(/\/fitness$/);
  await expect(page.getByText('Whoop was not connected: the request was declined.')).toBeVisible();
  const chart = main.getByRole('figure', { name: 'Resting Heart Rate' });
  await expect(chart).toBeVisible();
  // Only the old tracker measured this, long ago: it says when, and isn't drawn as if it were new.
  await expect(main.getByRole('figure', { name: 'VO2 Max' })).toHaveCount(0);
  await expect(main.getByRole('link', { name: /VO2 Max/ })).toContainText(/\d{4}/);
  // A bar says its day under the pointer.
  const steps = main.getByRole('figure', { name: 'Steps' });
  await steps.locator('.fit-area').hover();
  await expect(steps.locator('.chart-tip')).toContainText(/\d,\d{3}/);
  // And so does a line, though this browser is behind UTC.
  await tipMatchesTable(chart);
  await main.getByRole('button', { name: 'All', exact: true }).click();
  await expect(chart.getByText('Whoop from here')).toBeVisible();
  await expect(main.getByRole('figure', { name: 'VO2 Max' })).toBeVisible();
  await expect(main.getByRole('figure', { name: 'Sleep a night, by week' })).toBeVisible();
  await chart.getByRole('button', { name: 'Show the data: Resting Heart Rate' }).click();
  await expect(chart.getByRole('row').nth(1)).toContainText('bpm');
  await chart.getByRole('link', { name: 'Resting Heart Rate' }).click();
  await expect(main.getByRole('heading', { name: 'Resting Heart Rate', level: 2 })).toBeVisible();
  await expect(main.getByText('Whoop from here')).toBeVisible();
  await tipMatchesTable(main.getByRole('figure', { name: 'Over time' }));
  await main.getByRole('link', { name: 'Activity' }).last().click();
  await expect(page).toHaveURL(/\/fitness\?p=/);
});
test('links to the one Health page there was lead to where each tab is now', async ({ page }) => {
  for (const [old, now] of [
    ['/wellness', '/healthcare'],
    ['/wellness/fitness', '/fitness'],
    ['/wellness/body/weigh-ins?p=me', '/fitness/body/weigh-ins?p=me'],
    ['/wellness/visits', '/healthcare/visits'],
    // And so does a tab asked for on the other page.
    ['/fitness/insurance', '/healthcare/insurance'],
    ['/healthcare/workouts', '/fitness/workouts'],
    // One that never was opens the page itself.
    ['/wellness/a%3Fb%23c?p=me', '/healthcare?p=me'],
  ] as const) {
    await page.goto(old);
    await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(now);
    await expect(
      page.getByRole('heading', { name: now.startsWith('/fitness') ? 'Fitness' : 'Healthcare', level: 1 }),
    ).toBeVisible();
  }
});
test('the menu keeps whose health it is between Fitness and Healthcare', async ({ page }) => {
  await page.goto('/healthcare/visits');
  await page.getByRole('group', { name: 'Whose health' }).getByRole('button').nth(1).click();
  await expect(page).toHaveURL(/\?p=/);
  const { search } = new URL(page.url());
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Fitness' }).click();
  await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(`/fitness${search}`);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home', exact: true }).click();
  await expect.poll(() => new URL(page.url()).search).toBe('');
});
test('Blood work has only lab results, and takes a new draw', async ({ page }) => {
  const main = page.getByRole('main');
  await page.goto('/wellness/results/ldl-c');
  await expect(page).toHaveURL(/\/healthcare\/blood\/ldl-c/);
  await tipMatchesTable(main.getByRole('figure', { name: 'Over time' }));
  // A fitness marker's old link goes to the tab it is on now.
  await page.goto('/wellness/results/steps');
  await expect(page).toHaveURL(/\/fitness\/activity\/steps/);
  await page.goto('/wellness/results');
  await expect(main.getByRole('heading', { name: 'All markers' })).toBeVisible();
  await expect(main.getByRole('link', { name: /Annual panel/ }).first()).toBeVisible();
  await expect(main.getByText('Watch daily data')).toHaveCount(0);
  // A weight typed in is Body's.
  await expect(main.getByText('Home scale')).toHaveCount(0);
  await expect(main.getByText('Resting Heart Rate')).toHaveCount(0);
  await expect(main.getByRole('link', { name: /Vitamin D/ })).toContainText('Up 7');
  await expect(main.getByRole('link', { name: /^Ferritin.*Lab range/ })).toContainText('Down 8');
  await main.getByLabel('Find a marker').fill('ldl');
  await expect(main.getByRole('link', { name: /Vitamin D/ })).toHaveCount(0);
  await main.getByRole('button', { name: 'Out of range', exact: true }).click();
  await expect(main.getByText('No markers match.')).toBeVisible();
  await main.getByRole('button', { name: 'Add draw' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Collected').fill('2020-01-02');
  await dialog.getByLabel('What it was').fill('Old panel');
  await dialog.getByRole('button', { name: 'Add draw' }).click();
  await expect(main.getByRole('heading', { name: 'Old panel' })).toBeVisible();
  // A weight put on it first makes it a weigh-in, but it stays put while open: more may be coming.
  await main.getByRole('button', { name: 'Add result' }).click();
  await dialog.getByRole('button', { name: /^Marker/ }).click();
  await page.getByRole('combobox', { name: 'Search by name' }).fill('Weight');
  await page.getByRole('option', { name: /^Weight/ }).click();
  await dialog.getByLabel('Value').fill('164');
  await dialog.getByLabel('Unit').fill('lb');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(main.getByRole('cell', { name: '164 lb' })).toBeVisible();
  await expect(page).toHaveURL(/\/healthcare\/draws\//);
  // Opened again, from Body, it is a weigh-in.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Fitness' }).click();
  await main.getByRole('link', { name: 'Body', exact: true }).click();
  await main.getByRole('button', { name: 'Weigh-ins' }).click();
  await main.getByRole('link', { name: /^Old panel/ }).click();
  await expect(main.getByRole('button', { name: 'Delete this weigh-in' })).toBeVisible();
  await expect(page).toHaveURL(/\/fitness\/weigh-in\//);
  await main.getByRole('button', { name: 'Delete this weigh-in' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Delete/ })
    .click();
  await expect(page).toHaveURL(/\/fitness\/body\/weigh-ins/);
});
test('an insurance card is kept in Healthcare with its photos, and is among the person’s IDs', async ({ page }) => {
  const main = page.getByRole('main');
  await page.goto('/family');
  await expect(page.getByRole('heading', { name: 'IDs' })).toBeVisible();
  const photo = { name: 'IMG_0001.png', mimeType: 'image/png', buffer: await page.screenshot() };
  await page.getByRole('button', { name: 'Add ID' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Insurance card' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Insurance company').fill('Sample Dental');
  await form.getByLabel('Covers').selectOption('Dental');
  await form.getByLabel('Member number').fill('DENTAL-0077');
  await form.getByLabel('Primary care').fill('12.50');
  await form.getByLabel('Phone numbers and websites').fill('Claims: 800-555-0199');
  await form.getByLabel('Front of the card').setInputFiles(photo);
  await form.getByLabel('Back of the card').setInputFiles(photo);
  await form.getByRole('button', { name: 'Add card' }).click();
  await expect(form).toBeHidden();
  const inFamily = main.getByRole('region', { name: /Sample Dental/ }),
    card = page.getByRole('article', { name: 'Sample Dental card' });
  await expect(inFamily.getByText('•••• 0077')).toBeVisible();
  await expect(main.getByText('DENTAL-0077')).toHaveCount(0);
  await inFamily.getByRole('link', { name: /^Details of/ }).click();
  await expect(card.getByText('DENTAL-0077')).toBeVisible();
  await page.goto('/healthcare/documents');
  await expect(page.getByRole('main').getByRole('heading', { name: 'Documents' })).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Healthcare' }).getByRole('link', { name: 'Insurance' }).click();
  await expect(card.getByText('$12.50')).toBeVisible();
  await expect(card.getByRole('link', { name: '800-555-0199' })).toHaveAttribute('href', 'tel:8005550199');
  for (const side of ['Front', 'Back']) {
    const picture = card.getByRole('img', { name: `${side} of the Sample Dental card` });
    await expect.poll(() => picture.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  }
  await card.getByRole('button', { name: 'Edit the Sample Dental card' }).click();
  await expect(form.getByLabel('Member number')).toHaveValue('DENTAL-0077');
  await form.getByLabel('Remove the back photo').check();
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  await expect(card.getByRole('img')).toHaveCount(1);
  await card.getByRole('button', { name: 'Delete the Sample Dental card' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(card).toBeHidden();
});
test('an insurance plan is entered once, and everyone on it has it', async ({ page }) => {
  await page.goto('/');
  const noah = (await act(page, 'family.list')).find((p: { name: string }) => p.name === 'Noah').id as string,
    mine = page.getByRole('article', { name: 'Example Mutual card' }),
    form = page.getByRole('dialog');
  await page.goto(`/healthcare/insurance?p=${noah}`);
  await page.getByRole('button', { name: 'Add insurance card' }).click();
  await form
    .getByLabel('Plan', { exact: true })
    .selectOption({ label: 'Example Mutual · Gold Plan · Acme Robotics (Alex)' });
  // What the plan says already isn't asked again.
  await expect(form.getByLabel('Insurance company')).toHaveCount(0);
  await form.getByLabel('Member number').fill('NOAH-0042');
  await form.getByRole('button', { name: 'Add card' }).click();
  await expect(form).toBeHidden();
  await expect(mine.getByText('NOAH-0042')).toBeVisible();
  await expect(mine.getByText('7654321')).toBeVisible();
  await expect(mine.getByText('$25', { exact: true })).toBeVisible();
  // A change to the plan is everyone's.
  await mine.getByRole('button', { name: 'Edit the Example Mutual card' }).click();
  await form.getByLabel('Group number').fill('GROUP-9000');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  await page.goto('/healthcare/insurance');
  await expect(mine.getByText('GROUP-9000')).toBeVisible();
  await expect(mine.getByText('NOAH-0042')).toHaveCount(0);
  // With a plan of his own, the other one stays as it is.
  await page.goto(`/healthcare/insurance?p=${noah}`);
  await mine.getByRole('button', { name: 'Edit the Example Mutual card' }).click();
  await form.getByLabel('Plan', { exact: true }).selectOption({ label: 'One of its own, starting as a copy' });
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  await mine.getByRole('button', { name: 'Edit the Example Mutual card' }).click();
  await form.getByLabel('Group number').fill('NOAH-GROUP');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(mine.getByText('NOAH-GROUP')).toBeVisible();
  await page.goto('/healthcare/insurance');
  await expect(mine.getByText('GROUP-9000')).toBeVisible();
});
test('a page’s sections are folder tabs on a computer, and a list to pick from on a phone', async ({ page }) => {
  const main = page.getByRole('main');
  await page.goto('/healthcare/insurance');
  await expect(main.getByRole('link', { name: 'Insurance', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(main.getByRole('combobox', { name: 'Healthcare' })).toHaveCount(0);
  await page.goto('/trips');
  await main.getByRole('link', { name: /Lake week/ }).click();
  await main.getByRole('tab', { name: 'Itinerary' }).press('ArrowRight');
  await expect(main.getByRole('tab', { name: 'Packing' })).toBeFocused();
  await expect(main.getByRole('tabpanel', { name: 'Packing' })).toBeVisible();
  // Every section is in sight, whatever fits: a row of tabs, or the list.
  await page.goto('/settings/account');
  const last = main.getByRole('link', { name: 'Security log' }),
    settings = main.getByRole('combobox', { name: 'Settings' });
  for (const [width, tabs] of [
    [1024, false],
    [1440, true],
    [1512, true],
    [1800, true],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(settings).toHaveCount(tabs ? 0 : 1);
    if (tabs) await expect(last).toBeInViewport({ ratio: 1 });
    else await expect(last).toBeHidden();
  }
  await page.goBack();
  await main.getByRole('tab', { name: 'Packing' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const trip = main.getByRole('combobox', { name: 'Trip sections' });
  await expect(main.getByRole('tab')).toHaveCount(0);
  // What was open on a wide screen stays open on a narrow one.
  await expect(trip.locator('option:checked')).toHaveText('Packing');
  await trip.selectOption('Bookings');
  await expect(main.getByText('HMXK42Q9')).toBeVisible();
  await page.goto('/healthcare/insurance');
  const health = main.getByRole('combobox', { name: 'Healthcare', exact: true });
  await expect(health.locator('option:checked')).toHaveText('Insurance');
  await health.selectOption('Vaccines');
  await expect(page).toHaveURL(/\/healthcare\/vaccines$/);
});
test('the Owner keeps the categories, and a purchase says what it was for and keeps its receipt', async ({ page }) => {
  await page.goto('/purchases');
  await expect(page.getByRole('heading', { name: 'Tools', level: 2 })).toBeVisible();
  await page.getByRole('link', { name: 'Edit categories' }).click();
  await page.getByRole('button', { name: 'Add category' }).click();
  await page.getByLabel('Name').fill('Cabins');
  await pick(page, 'Icon', 'House');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('button', { name: 'Move Cabins up' }).click();
  await page.goto('/purchases');
  await page.getByLabel('Category', { exact: true }).selectOption('Cabins');
  await expect(page.getByText('Nothing in Cabins yet')).toBeVisible();
  // A new purchase starts in the category being looked at.
  await page.getByRole('button', { name: 'Add purchase' }).click();
  const form = page.getByRole('dialog');
  await expect(form.getByLabel('Category')).toHaveValue(/./);
  await form.getByLabel('What was bought').fill('Cabin on the ridge');
  // A menu while there are few, and a search past a dozen.
  await expect(form.getByLabel(/^What it was for/)).toBeVisible();
  const menu = form.locator('select').and(form.getByLabel('What it was for'));
  if (await menu.count()) await menu.selectOption({ label: 'The house on Alder Street' });
  else await pick(page, 'What it was for', 'The house on Alder Street');
  await form.getByLabel('Price in dollars').fill('250,000');
  const files = page.waitForResponse(/documents\.list/);
  await form.getByRole('button', { name: 'Add purchase' }).click();
  await expect(page.getByRole('heading', { name: 'Cabin on the ridge' })).toBeVisible();
  await expect(
    page
      .getByRole('main')
      .getByRole('link', { name: /The house on Alder Street/ })
      .first(),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Documents', exact: true }).last().click();
  await files;
  await page.getByLabel('What the files are').selectOption('Closing papers');
  await page.getByLabel('Choose files').setInputFiles({
    name: 'settlement.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.7 settlement'),
  });
  await expect(page.getByRole('row', { name: /settlement/ })).toContainText('Closing papers');
  await page.goto('/purchases');
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.getByRole('row', { name: /Cabin on the ridge/ })).toContainText('$250,000');
  await expect(page.getByRole('row', { name: /Cabin on the ridge/ })).toContainText('On file');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  // An address with a category that is mistyped or gone shows everything.
  for (const bad of ['foo', '01a00000-0000-7000-8000-000000000001']) {
    await page.goto(`/purchases?category=${bad}`);
    await expect(page.getByRole('heading', { name: 'Cabins', level: 2 })).toBeVisible();
    await expect(page.getByLabel('Category', { exact: true })).toHaveValue('');
  }
});
test('a phone is shown how to install the app', async ({ browser }) => {
  const agents = {
    'Tap Share':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Safari/604.1',
    'Tap the ⋮ menu': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/150.0.0.0 Mobile Safari/537.36',
  };
  for (const [step, userAgent] of Object.entries(agents)) {
    const context = await browser.newContext({
        userAgent,
        storageState: 'e2e/results/state.json',
        viewport: { width: 390, height: 844 },
      }),
      page = await context.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('link', { name: 'Install the app' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: step })).toBeVisible();
    // An iPhone has none until the app is on its Home Screen, and is told so.
    await expect(page.getByText('add the app to your Home Screen first')).toHaveCount(step === 'Tap Share' ? 1 : 0);
    await context.close();
  }
});
test('a browser that offers to install the app gets a button for it', async ({ page }) => {
  await page.goto('/settings/notifications');
  await expect(page.getByRole('heading', { name: 'This device' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install' })).toHaveCount(0);
  await page.evaluate(() => {
    const offer = Object.assign(new Event('beforeinstallprompt'), {
      prompt: () => {
        document.title = 'asked';
        return Promise.resolve({ outcome: 'accepted' });
      },
    });
    dispatchEvent(offer);
  });
  await page.getByRole('button', { name: 'Install' }).click();
  await expect(page).toHaveTitle('asked');
  await expect(page.getByRole('button', { name: 'Install' })).toHaveCount(0);
});
test('a push shows as a notification, and opening one marks it read', async ({ page, context }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  // The browser that runs the tests has no notifications, nor an icon with a count, so what is asked for is kept.
  const worker = context.serviceWorkers()[0]!;
  const shown = await worker.evaluate(
    async (message) => {
      const w = self as any,
        kept: unknown[] = [];
      w.registration.showNotification = (title: string, { body, data }: { body: string; data: { link: string } }) => {
        kept.push({ title, body, link: data.link });
        return Promise.resolve();
      };
      w.navigator.setAppBadge = (unread: number) => {
        kept.push(unread);
        return Promise.resolve();
      };
      let done: unknown;
      const push = new w.PushEvent('push', { data: JSON.stringify(message) });
      push.waitUntil = (work: unknown) => {
        done = work;
      };
      w.dispatchEvent(push);
      await done;
      return kept;
    },
    {
      web_push: 8030,
      app_badge: '3',
      notification: {
        title: 'Gran’s birthday',
        body: 'It is in 7 days',
        navigate: 'http://localhost:8090/tasks',
        tag: 'x',
      },
    },
  );
  expect(shown).toEqual([
    { title: 'Gran’s birthday', body: 'It is in 7 days', link: 'http://localhost:8090/tasks' },
    3,
  ]);
  // Tapping it goes there in the open window, but never from under a form. A test can't tap, so focus is stood in for.
  const tap = (link: string) =>
    worker.evaluate(async (to) => {
      Object.assign(Object.getPrototypeOf((await (self as any).clients.matchAll())[0]), { focus: async () => null });
      await (self as any).open(to);
    }, link);
  const id = '0190f5a0-0000-7000-8000-000000000001',
    link = `http://localhost:8090/tasks?category=x&notice=${id}`;
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('dialog').getByLabel('Task', { exact: true }).fill('Half typed');
  await tap(link);
  await expect(page.getByText(/Finish here first/)).toBeVisible();
  await expect(page.getByRole('dialog').getByLabel('Task', { exact: true })).toHaveValue('Half typed');
  await page.goto('/calendar');
  await expect(page.getByRole('heading', { name: 'Calendar', level: 1 })).toBeVisible();
  const read = page.waitForRequest(/notifications\.mark_read/);
  await tap(link);
  expect((await read).postDataJSON()).toEqual({ ids: [id] });
  await expect(page).toHaveURL(/\/tasks\?category=x$/);
});
test('a device the push service gave up on gets a new address, once', async ({ page }) => {
  // No push service answers a test, so the browser's side is stood in for.
  await page.addInitScript(() => {
    let made = Number(localStorage.getItem('made') ?? 0);
    const device = () => ({
      endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${made}`,
      toJSON: () => ({
        endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${made}`,
        keys: { p256dh: 'x', auth: 'y' },
      }),
      unsubscribe: () => Promise.resolve(true),
    });
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    Object.assign(PushManager.prototype, {
      getSubscription: () => Promise.resolve(device()),
      subscribe: () => {
        localStorage.setItem('made', String(++made));
        return Promise.resolve(device());
      },
    });
  });
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/notifications.subscribe')) sent.push(r.postData() ?? '');
  });
  const on = page.getByRole('switch', { name: 'Notifications' });
  await page.goto('/settings/notifications');
  // The first load may be too early for a service worker, and is left at any point. The next one has it.
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect(on).toBeChecked();
  const made = () => page.evaluate(() => localStorage.getItem('made')),
    last = await made();
  expect(sent.at(-1)).toContain(`e2e-${last}"`);
  // Known now, so opening the app again changes nothing.
  sent.length = 0;
  await page.reload();
  await expect(on).toBeChecked();
  expect(await made()).toBe(last);
  expect(sent).toEqual([]);
  await on.click();
  await expect(on).not.toBeChecked();
});
test('a wide screen keeps the list beside what is open, and the choice of table', async ({ page }) => {
  await page.goto('/tasks');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Where things stand' })).toBeVisible();
  await main.getByRole('link', { name: 'Call about the framing quote' }).first().click();
  await expect(main.getByRole('complementary', { name: 'Related' })).toContainText('Finish the basement');
  await expect(main.getByRole('region', { name: 'Tasks' })).toBeVisible();
  await main.getByRole('link', { name: 'Close' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(main.getByRole('heading', { name: 'Where things stand' })).toBeVisible();
  await main.getByRole('button', { name: 'Table', exact: true }).click();
  await main.getByRole('button', { name: 'Task', exact: true }).click();
  await expect(main.getByRole('columnheader', { name: 'Task' })).toHaveAttribute('aria-sort', 'ascending');
  const names = await main.locator('tbody tr a').evaluateAll((all) => all.map((a) => a.textContent));
  expect(names.length).toBeGreaterThan(1);
  await page.reload();
  await expect(main.getByRole('table')).toBeVisible();
  // A phone has one column and no table, whatever was chosen on a wide screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(main.getByRole('table')).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Table', exact: true })).toHaveCount(0);
});
test('the calendar gives each person a row, and Home lists trips and expirations', async ({ page }) => {
  await page.goto('/tasks');
  const { today } = (await (await page.request.get('/api/session')).json()) as { today: string };
  await act(page, 'trips.create', { name: 'Weekend away', startDate: today, endDate: today });
  await page.goto('/calendar');
  const grid = page.getByRole('main').getByRole('table').first();
  await expect(grid.getByRole('row', { name: /^Everyone/ })).toContainText('Weekend away');
  await expect(grid.getByRole('row', { name: /^Alex/ })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Next two weeks' })).toContainText('Weekend away');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('main')).toContainText('Next two weeks');
  await expect(page.getByRole('main')).toContainText('Weekend away');
});
test('what is half typed outlives turning a tablet, and the list keeps its filter', async ({ page }) => {
  const main = page.getByRole('main'),
    wide = { width: 1180, height: 820 },
    tall = { width: 820, height: 1180 };
  await page.setViewportSize(wide);
  await page.goto('/purchases');
  await main.getByLabel('Category', { exact: true }).selectOption({ label: 'Appliances' });
  await expect(page).toHaveURL(/category=/);
  const line = main.getByRole('region', { name: 'Purchases' }).getByRole('link', { name: /Dishwasher.*Harbor Home/ });
  await line.click();
  await expect(main.getByRole('heading', { name: 'Dishwasher', level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/category=/);
  await main.getByRole('link', { name: 'Close' }).click();
  await expect(page).toHaveURL(/\/purchases\?category=/);
  // Each form is open while the window changes from one layout to the other and back.
  for (const [path, open, field] of [
    ['/', 'Add task', 'Task'],
    ['/purchases', 'Add purchase', 'What was bought'],
    ['/tasks', 'Add task', 'Task'],
  ] as const) {
    await page.goto(path);
    if (path === '/tasks') await main.getByRole('button', { name: 'Table', exact: true }).click();
    await main.getByRole('button', { name: open }).click();
    const typed = page.getByRole('dialog').getByLabel(field, { exact: true });
    await typed.fill('Half typed');
    await page.setViewportSize(tall);
    await expect(typed).toHaveValue('Half typed');
    await page.setViewportSize(wide);
    await expect(typed).toHaveValue('Half typed');
  }
  await page.goto('/projects');
  await main.getByRole('link', { name: 'Finish the basement' }).click();
  const notes = main.getByLabel('Notes');
  await notes.fill('Half typed');
  await page.setViewportSize(tall);
  await expect(main.getByRole('region', { name: 'Projects' })).toHaveCount(0);
  await expect(notes).toHaveValue('Half typed');
});
test('what is done comes with the last one finished first', async ({ page }) => {
  await page.goto('/tasks');
  for (const [title, dueOn] of [
    ['Finished first', '2020-01-02'],
    ['Finished last', null],
  ] as const) {
    const { id } = (await act(page, 'tasks.create', { title, ...(dueOn ? { dueOn } : {}) })) as { id: string };
    await act(page, 'tasks.complete', { id });
  }
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const titles = page.locator('main .pane-list .task-line .title');
  await expect(titles.filter({ hasText: 'Finished last' })).toBeVisible();
  const all = await titles.allInnerTexts(),
    at = (t: string) => all.findIndex((x) => x.includes(t));
  expect(at('Finished last')).toBeLessThan(at('Finished first'));
});

test('the journal: fill in a day, call it right, and add a tag', async ({ page }) => {
  await page.goto('/fitness/journal');
  const { today } = await page.evaluate(async () => (await fetch('/api/session')).json()),
    day = addDays(today, -90);
  await page.goto(`/fitness/journal?on=${day}`);
  const coffees = page.getByRole('group', { name: 'Coffees' }),
    zone = page.getByRole('group', { name: 'Time zone' }),
    nap = page.getByRole('button', { name: 'Nap', exact: true });
  // Two taps in a row, with no wait for the first to be saved.
  await nap.click();
  await coffees.getByRole('button', { name: '4+' }).click();
  // The time zones nearby are one press. Any other is typed, and one there is none of is refused.
  await zone.getByRole('button', { name: '−3' }).click();
  await expect(zone.getByRole('button', { name: '−3' })).toHaveAttribute('aria-pressed', 'true');
  await zone.getByRole('button', { name: 'Other hours' }).click();
  await page.getByRole('dialog').getByLabel('Hours').fill('20');
  await page.getByRole('dialog').getByRole('button', { name: 'Set' }).click();
  await expect(page.getByText('Give hours up to 14')).toBeVisible();
  await page.getByRole('dialog').getByLabel('Hours').fill('10:30');
  await page.getByRole('dialog').getByRole('button', { name: 'Set' }).click();
  await expect(zone.getByRole('button', { name: '+10:30' })).toHaveAttribute('aria-pressed', 'true');
  await expect(zone.getByRole('button', { name: '−3' })).toHaveAttribute('aria-pressed', 'false');
  await page.getByLabel('Write a note').fill('A quiet Sunday');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByText('A quiet Sunday')).toBeVisible();
  await page.getByRole('button', { name: 'Looks right' }).click();
  await expect(page.locator('.jr-bar').getByText('Looked over')).toBeVisible();
  await page.reload();
  await expect(nap).toHaveAttribute('aria-pressed', 'true');
  await expect(coffees.getByRole('button', { name: '4+' })).toHaveAttribute('aria-pressed', 'true');
  await expect(zone.getByRole('button', { name: '+10:30' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Add to Sleep' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill('New pillow');
  await page.getByRole('dialog').getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('button', { name: 'New pillow' })).toHaveAttribute('aria-pressed', 'false');
  // The day after is offered what this one had, and takes it only once it is called right.
  await page.goto(`/fitness/journal?on=${addDays(day, 1)}`);
  await expect(zone.getByRole('button', { name: '+10:30, suggested' })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Looks right' }).click();
  await expect(zone.getByRole('button', { name: '+10:30' })).toHaveAttribute('aria-pressed', 'true');
  // One tapped and taken off again was turned down: it is neither offered nor saved.
  await page.goto(`/fitness/journal?on=${addDays(day, 2)}`);
  // Both are saved before the next one is made to fail: they are sent one at a time, so one still waiting would fail instead.
  let saves = 0;
  page.on('response', (r) => {
    if (r.url().endsWith('/journal.log')) saves++;
  });
  await coffees.getByRole('button', { name: '4+, suggested' }).click();
  await coffees.getByRole('button', { name: '4+', exact: true }).click();
  await expect(coffees.locator('.offered')).toHaveCount(0);
  await expect.poll(() => saves).toBe(2);
  // A tap that isn't saved keeps the day from being called right without it.
  await page.route(
    '**/api/actions/journal.log',
    async (r) => {
      await new Promise((done) => setTimeout(done, 600));
      await r.fulfill({ status: 500, json: {} });
    },
    { times: 1 },
  );
  await nap.click();
  await page.getByRole('button', { name: 'Looks right' }).click();
  await expect(page.getByText('Something went wrong')).toBeVisible();
  await expect(nap).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: 'Looks right' })).toBeEnabled();
  await page.getByRole('button', { name: 'Looks right' }).click();
  await expect(page.locator('.jr-bar').getByText('Looked over')).toBeVisible();
  await expect(coffees.locator('[aria-pressed=true]')).toHaveCount(0);
  // All of them can be filled in at once, but for what already has an answer. The day still waits to be called right.
  await page.goto(`/fitness/journal?on=${addDays(day, 3)}`);
  await coffees.getByRole('button', { name: '1', exact: true }).click();
  await page.getByRole('button', { name: 'Fill in my usual' }).click();
  await expect(zone.getByRole('button', { name: '+10:30, other hours' })).toHaveAttribute('aria-pressed', 'true');
  await expect(coffees.getByRole('button', { name: '1', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.jr-num .offered')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Fill in my usual' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Looks right' })).toBeVisible();
  // Who sees it is behind the gear.
  await expect(page.getByText('Only you and Atlas can see this.')).toBeVisible();
  await page.getByRole('button', { name: 'Journal settings' }).click();
  await page.getByLabel('Open my journal to everyone in the household').check();
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Everyone in the household can see this.')).toBeVisible();
  // A workout the tracker recorded is offered, and says what it was.
  await page.goto('/fitness/journal');
  const workout = page.getByRole('button', { name: 'Worked out Running 42 min' });
  await expect(workout).toHaveClass(/offered/);
  saves = 0;
  await workout.click();
  await expect(workout).toHaveAttribute('aria-pressed', 'true');
  await workout.click();
  await expect(workout).toHaveAttribute('aria-pressed', 'false');
  await expect(workout).not.toHaveClass(/offered/);
  await expect.poll(() => saves).toBe(2);
  await page.reload();
  await expect(workout).toHaveAttribute('aria-pressed', 'false');
  await expect(workout).not.toHaveClass(/offered/);
});

test('Body shows what a scale measures, and its settings are behind the gear', async ({ page }) => {
  const main = page.getByRole('main');
  // Not connected yet, though the Owner has saved an app: the readings are there, and the gear offers to connect.
  let connected = false;
  await page.route('**/api/withings', (route) =>
    route.fulfill({
      json: connected
        ? {
            configured: true,
            connected,
            status: 'active',
            lastSyncedAt: new Date().toISOString(),
            backfilled: true,
            lastErrorCode: null,
            connectedAt: '2026-12-01T12:00:00.000Z',
            syncing: false,
            schedule: { everyMinutes: 60, times: [] },
            timeZone: 'America/New_York',
          }
        : { configured: true, connected },
    }),
  );
  await page.goto('/fitness/body?withings=failed');
  await expect(page).toHaveURL(/\/fitness\/body$/);
  await expect(page.getByText(/^Withings could not be connected/)).toBeVisible();
  const weight = main.getByRole('figure', { name: 'Weight', exact: true });
  await expect(weight).toBeVisible();
  await expect(main.getByRole('heading', { name: 'What it is made of' })).toBeVisible();
  await expect(weight.getByText('Body Comp from here')).toHaveCount(0);
  await tipMatchesTable(weight);
  await main.getByRole('button', { name: 'A year', exact: true }).click();
  await expect(weight.getByText('Body Comp from here')).toBeVisible();
  // One measure opens on its own, and comes back here.
  await main.getByRole('figure', { name: 'Muscle mass' }).getByRole('link', { name: 'Muscle mass' }).click();
  await expect(main.getByRole('heading', { name: 'Muscle Mass', level: 2 })).toBeVisible();
  await main.getByRole('link', { name: 'Body', exact: true }).last().click();
  // Each time on the scale, with a page more when asked for.
  await main.getByRole('button', { name: 'Weigh-ins' }).click();
  await expect(page).toHaveURL(/\/fitness\/body\/weigh-ins/);
  const rows = main.locator('tbody tr');
  await expect(rows.nth(0)).toContainText(/lb.*[+−\d].*lb.*%/);
  await expect(rows.nth(1)).toContainText('Weight only');
  const before = await rows.count();
  await main.getByRole('button', { name: 'Show more' }).click();
  await expect.poll(() => rows.count()).toBeGreaterThan(before);
  // One typed in by hand opens to be put right, and leads back here.
  await main
    .getByRole('link', { name: /^Home scale/ })
    .first()
    .click();
  await expect(main.getByRole('heading', { name: 'Home scale', level: 2 })).toBeVisible();
  // So does a link to it as a draw, such as a file's.
  await page.goto(new URL(page.url()).pathname.replace('/fitness/weigh-in/', '/healthcare/draws/'));
  await expect(page).toHaveURL(/\/fitness\/weigh-in\//);
  await expect(main.getByRole('button', { name: 'Edit', exact: true }).first()).toBeVisible();
  await main.getByRole('link', { name: 'Weigh-ins' }).click();
  await expect(page).toHaveURL(/\/fitness\/body\/weigh-ins/);
  // Weight has left Activity, and its old address leads here.
  await page.goto('/fitness');
  await expect(main.getByRole('figure', { name: 'Steps' })).toBeVisible();
  await expect(main.getByRole('figure', { name: 'Weight' })).toHaveCount(0);
  await page.goto('/fitness/activity/weight');
  await expect(page).toHaveURL(/\/fitness\/body\/weight/);
  // Connected, its settings are behind the gear, which says that no assistant sees any of it.
  connected = true;
  await page.goto('/fitness/body');
  await expect(main.getByRole('button', { name: 'Sync now' })).toBeVisible();
  await main.getByRole('button', { name: 'Withings settings' }).click();
  await expect(page.getByText('Everyone in the household sees it. Assistants never do.')).toBeVisible();
});
for (const [tab, path, action] of [
  ['body', 'withings', 'health.daily'],
  ['fitness', 'whoop', 'health.daily'],
  ['workouts', 'hevy', 'health.list_workouts'],
] as const)
  test(`${tab} shows what a read brought in that ended while the page was still loading`, async ({ page }) => {
    let asked = 0,
      statuses = 0;
    await page.route(`**/api/${path}`, (route) =>
      route.fulfill({
        json: {
          configured: true,
          connected: true,
          status: 'active',
          lastSyncedAt: statuses++ ? '2026-12-02T12:00:00.000Z' : '2026-12-01T12:00:00.000Z',
          backfilled: true,
          lastErrorCode: null,
          connectedAt: '2026-12-01T12:00:00.000Z',
          syncing: statuses === 1,
          schedule: { everyMinutes: 60, times: [] },
          timeZone: 'America/New_York',
        },
      }),
    );
    await page.route(`**/api/actions/${action}`, async (route) => {
      // The first answer is from before the read ended, and arrives after it.
      if (!asked++) await new Promise((done) => setTimeout(done, 3000));
      await route.continue().catch(() => undefined);
    });
    await page.goto(`/wellness/${tab}`);
    await expect.poll(() => asked, { timeout: 10_000 }).toBeGreaterThan(1);
    await expect(page.getByRole('main').getByRole('figure').or(page.locator('.wk-side')).first()).toBeVisible();
  });
test('Body shows what a read brought in that ended before the page heard of it', async ({ page }) => {
  let asked = 0;
  await page.route('**/api/withings', async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.fulfill({
      json: {
        configured: true,
        connected: true,
        status: 'active',
        // It is said to be from when the read began, and a first one can take minutes.
        lastSyncedAt: new Date(Date.now() - 600_000).toISOString(),
        changedAt: new Date().toISOString(),
        backfilled: true,
        lastErrorCode: null,
        connectedAt: '2026-12-01T12:00:00.000Z',
        syncing: false,
        schedule: { everyMinutes: 60, times: [] },
        timeZone: 'America/New_York',
      },
    });
  });
  await page.route('**/api/actions/health.daily', (route) => (asked++, route.continue()));
  await page.goto('/fitness/body');
  await expect.poll(() => asked, { timeout: 10_000 }).toBe(2);
  await page.waitForTimeout(1000);
  expect(asked).toBe(2);
});
test('a marker keeps its values right when its unit is cleared in the form, changed, and put back', async ({
  page,
}) => {
  await page.goto('/fitness');
  // One of its own: the other pages are open at the same time.
  const key = 'pack-weight',
    { id: biomarkerId } = await act(page, 'health.save_biomarker', {
      key,
      name: 'Pack weight',
      domain: 'fitness',
      category: 'other',
      canonicalUnit: 'lb',
    }),
    { id: testId } = await act(page, 'health.save_test', { collectedOn: '2026-11-01', sourceType: 'self_reported' });
  await act(page, 'health.save_result', { testId, biomarkerId, value: 44, unit: 'lb' });
  await page.goto(`/fitness/activity/${key}`);
  const unit = async (to: string) => {
      await page.getByRole('button', { name: 'Edit marker' }).click();
      await page.getByRole('dialog').getByLabel('Unit').fill(to);
      await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
      await expect(page.getByRole('dialog')).toBeHidden();
    },
    main = page.getByRole('main'),
    chart = (latest: string) => expect(main.locator('figure')).toContainText(`Latest ${latest} on`);
  await chart('44.0 lb');
  await unit('');
  await chart('44.0 lb');
  await unit('kg');
  await chart('20.0 kg');
  await unit('stone');
  await expect(main.getByRole('listitem').filter({ hasText: '44 lb' })).toBeVisible();
  await act(page, 'health.delete_test', { id: testId });
});
test('sleep is drawn in hours whatever unit it is kept in, and on its own where it can’t be', async ({ page }) => {
  // Only as this page is told: the others are open at the same time.
  let kept = { unit: 'min', minutes: 1 };
  await page.route('**/api/actions/health.daily', async (route) => {
    const response = await route.fetch(),
      json = await response.json(),
      of = (v: number) => v / kept.minutes;
    for (const m of json.markers as { key: string; unit: string; latest: DayValue; days: DayValue[] }[])
      if (m.key === 'sleep-duration') {
        m.unit = kept.unit;
        m.latest.value = of(m.latest.value);
        for (const d of m.days) d.value = of(d.value);
      }
    await route.fulfill({ response, json });
  });
  const total = page.locator('.fit-two', { has: page.getByText('Sleep each night') }),
    own = page.getByRole('main').getByText('Sleep Duration');
  await page.goto('/fitness');
  const before = await total.innerText();
  // The tile above.
  await expect(own).toHaveCount(1);
  kept = { unit: 'sec', minutes: 1 / 60 };
  await page.reload();
  expect(await total.innerText()).toBe(before);
  kept = { unit: 'naps', minutes: 20 };
  await page.reload();
  await expect(own).toHaveCount(2);
  await expect(total).toBeVisible();
});
test('what a tracker brought in can still be deleted once it is disconnected', async ({ page }) => {
  await page.route('**/api/withings', (route) =>
    route.fulfill({
      json: {
        configured: true,
        connected: false,
        leftBehind: true,
        status: null,
        lastSyncedAt: null,
        backfilled: false,
        lastErrorCode: null,
        connectedAt: null,
        syncing: false,
        schedule: null,
        timeZone: 'America/New_York',
      },
    }),
  );
  await page.goto('/fitness/body');
  await page
    .getByRole('main')
    .getByRole('button', { name: /Withings/ })
    .last()
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete what Withings brought in' }).click();
  await expect(page.getByRole('dialog').last()).not.toContainText('stays connected');
});
test('Body counts back from the last weigh-in when that was long ago', async ({ page }) => {
  const main = page.getByRole('main');
  await page.route('**/api/actions/health.daily', async (route) => {
    const response = await route.fetch(),
      body = (await response.json()) as { markers: { days: { on: string }[]; latest: { on: string } }[] };
    for (const m of body.markers) {
      m.days = m.days.filter((d) => d.on < '2026-06-01');
      if (m.days.length) m.latest = { ...m.latest, ...m.days.at(-1) };
    }
    await route.fulfill({ response, json: { ...body, markers: body.markers.filter((m) => m.days.length) } });
  });
  await page.goto('/fitness/body');
  await expect(main.getByText(/^Up to \w+ \d+, \d{4}, the last time anything was measured\.$/)).toBeVisible();
  await expect(main.getByRole('figure', { name: 'Weight', exact: true })).toBeVisible();
});
test('when Whoop is read: how often, and at set times', async ({ page }) => {
  // A stand-in for a connected Whoop: connecting one needs Whoop itself.
  let schedule: unknown = { everyMinutes: 60, times: [] },
    status = 'active';
  await page.route('**/api/whoop', (route) =>
    route.fulfill({
      json: {
        configured: true,
        connected: true,
        status,
        lastSyncedAt: new Date().toISOString(),
        backfilled: true,
        lastErrorCode: null,
        connectedAt: '2026-12-01T12:00:00.000Z',
        syncing: false,
        schedule,
        timeZone: 'America/New_York',
      },
    }),
  );
  await page.route('**/api/whoop/schedule', (route) => {
    schedule = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  await page.goto('/fitness');
  // The connection is out of the way of the readings, behind the gear.
  const gear = page.getByRole('main').getByRole('button', { name: 'Whoop settings' });
  await expect(gear).toBeVisible();
  await expect(page.getByText('Whoop connected')).toHaveCount(0);
  await gear.click();
  await expect(page.getByText('Reads every hour.')).toBeVisible();
  await page.getByRole('button', { name: 'Change schedule' }).click();
  await page.getByLabel('How often').selectOption('Every 6 hours');
  const add = page.getByRole('button', { name: 'Add a time' });
  await add.click();
  await page.getByLabel('Time 1', { exact: true }).fill('07:00');
  await add.click();
  await page.getByLabel('Time 2', { exact: true }).fill('21:30');
  // Taking one away leaves the other as typed.
  await page.getByRole('button', { name: 'Remove time 1' }).click();
  await expect(page.getByLabel('Time 1', { exact: true })).toHaveValue('21:30');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Reads every 6 hours, and at 9:30 pm.')).toBeVisible();
  expect(schedule).toEqual({ everyMinutes: 360, times: ['21:30'] });
  // Only what needs the person shows on the page itself.
  status = 'needs_reconnect';
  await page.reload();
  await expect(page.getByRole('main').getByRole('button', { name: 'Connect again' })).toBeVisible();
});
test('Fitness with nothing in it says once that Whoop’s state can’t be read', async ({ page }) => {
  let asked = 0;
  await page.route('**/api/whoop', (route) => {
    asked++;
    return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: 'Not today.' } } });
  });
  await page.route('**/api/actions/health.daily', async (route) => {
    const response = await route.fetch(),
      body = (await response.json()) as object;
    await route.fulfill({ response, json: { ...body, markers: [], notNumeric: [] } });
  });
  await page.goto('/fitness');
  await expect(page.getByText('No fitness data yet')).toBeVisible();
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
  await page.waitForTimeout(1000);
  expect(asked).toBeLessThan(4);
});

test('a project is laid out in milestones, and what isn’t a task yet becomes one and goes back', async ({ page }) => {
  await page.goto('/projects');
  await act(page, 'projects.create', { name: 'Build a shed', startedOn: '2026-05-01', ownerIds: [] });
  await page.reload();
  await page.getByRole('link', { name: 'Build a shed' }).click();
  const dialog = page.getByRole('dialog'),
    region = (name: string) => page.getByRole('region', { name, exact: true });
  for (const [name, target] of [
    ['Foundation', '2031-05-20'],
    ['Walls', '2031-06-20'],
  ] as const) {
    await page.getByRole('button', { name: 'Add milestone' }).click();
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByLabel('Completed when').fill('It passes the level');
    await dialog.getByLabel('Target date').fill(target);
    await dialog.getByRole('button', { name: 'Add milestone' }).click();
    await expect(dialog).toBeHidden();
  }
  // The gear says who gets a task that names nobody.
  await page.getByRole('button', { name: 'Project settings' }).click();
  await dialog.getByLabel('New tasks without an owner go to').selectOption('nobody');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: 'Work item in Foundation' }).click();
  await dialog.getByLabel('What needs doing').fill('Something about drainage');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await region('Foundation').getByRole('link', { name: 'Something about drainage' }).click();
  await expect(region('Something about drainage')).toBeVisible();
  // Off Home and every list until it is a task.
  expect(JSON.stringify(await act(page, 'tasks.list', { view: 'everyone' }))).not.toContain('drainage');
  await page.getByRole('button', { name: 'Make it a task' }).click();
  await expect(dialog.getByLabel('Assigned to')).toHaveValue('');
  await dialog.getByLabel('Start').fill('2031-05-10');
  await dialog.getByLabel('Due').fill('2031-05-25');
  await dialog.getByRole('button', { name: 'Make it a task' }).click();
  await expect(page).toHaveURL(/\?task=/);
  // Its dates roll up, and it runs past the milestone's target.
  await expect(region('Foundation').getByText('Runs 5 days past its target')).toBeVisible();
  await expect(region('Where it stands')).toContainText('1 running late');

  // The board moves it by the arrow keys, and by dragging.
  await page.getByRole('button', { name: 'Board' }).click();
  await page.getByRole('button', { name: /^Move Something about drainage\. In Foundation/ }).press('ArrowRight');
  await expect(region('Walls').getByRole('link', { name: 'Something about drainage' })).toBeVisible();
  // It keeps the focus in its new column, and two quick presses are two moves.
  const grip = page.getByRole('button', { name: /^Move Something about drainage/ });
  await expect(grip).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(region('Not in a milestone').getByRole('link', { name: 'Something about drainage' })).toBeVisible();
  await expect(grip).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(region('Walls').getByRole('link', { name: 'Something about drainage' })).toBeVisible();
  await grip.scrollIntoViewIfNeeded();
  const from = (await grip.boundingBox())!,
    to = (await region('Foundation').boundingBox())!;
  // Escape, or letting go outside the board, leaves it where it was.
  for (const cancel of ['Escape', 'outside']) {
    await page.mouse.move(from.x + 5, from.y + 8);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width - 20, from.y + 8, { steps: 6 });
    await expect(region('Foundation')).toHaveClass('over');
    if (cancel === 'Escape') await page.keyboard.press('Escape');
    else await page.mouse.move(to.x + to.width - 20, 20, { steps: 3 });
    await expect(region('Foundation')).not.toHaveClass('over');
    await page.mouse.up();
  }
  await expect(grip).toHaveAccessibleName(/In Walls/);
  await page.mouse.move(from.x + 5, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 20, from.y + 8, { steps: 6 });
  await page.mouse.up();
  await expect(region('Foundation').getByRole('link', { name: 'Something about drainage' })).toBeVisible();

  // It waits for a milestone, then goes back to being a work item.
  await page.getByRole('button', { name: 'Wait for a task or milestone' }).click();
  await dialog.getByRole('option', { name: /Walls/ }).click();
  await expect(region('Foundation').getByText('Waiting on Walls')).toBeVisible();
  await page.getByRole('button', { name: 'Make it a work item' }).click();
  await dialog.getByRole('button', { name: 'Make it a work item' }).click();
  await expect(page).toHaveURL(/\?work=/);
  await expect(page.getByRole('button', { name: 'Make it a task' })).toBeVisible();

  await page.getByRole('combobox', { name: 'Status' }).selectOption('on_hold');
  await expect(page.getByText(/^On hold since/)).toBeVisible();
  await page.getByRole('button', { name: 'Pick it up again' }).click();
  await expect(page.getByText(/^On hold since/)).toBeHidden();
  await page.getByRole('button', { name: 'Copy this project' }).click();
  await dialog.getByLabel('Name').fill('Build another shed');
  await dialog.getByLabel('Starts').fill('2026-05-11');
  await expect(dialog.getByText('May 30, 2031')).toBeVisible();
  await dialog.getByRole('button', { name: 'Copy project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Build another shed' })).toBeVisible();
  await expect(region('Foundation')).toContainText('Target May 30, 2031');
  await expect(region('Foundation').getByRole('link', { name: 'Something about drainage' })).toBeVisible();
});
test('on a phone, a caret opens the work items of a task', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Finish the basement' }).click();
  const item = page.getByRole('link', { name: 'Four outlets along the desk wall' });
  await expect(page.getByText('0 of 1 work item done')).toBeVisible();
  await expect(item).toBeHidden();
  await page.getByRole('button', { name: 'Work items of Run the electrical circuits' }).click();
  await item.click();
  await expect(page.getByRole('heading', { level: 1, name: 'Four outlets along the desk wall' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Make it a task' })).toBeVisible();
});

const tabOf = (page: Page, name: string) =>
  page
    .getByRole('main')
    .getByRole('tab', { name })
    .or(page.getByRole('main').getByRole('link', { name: new RegExp(`^${name}( \\(\\d+\\))?$`) }))
    .first()
    .click();
test('a car: upkeep that comes round, with its steps, video, manual and part, done with its receipt', async ({
  page,
}) => {
  const dialog = page.getByRole('dialog'),
    inDialog = (name: string) => dialog.getByRole('button', { name, exact: true }),
    tab = (name: string) => tabOf(page, name);
  await page.goto('/autos');
  await page.getByRole('button', { name: 'Add a car' }).click();
  await dialog.getByLabel('What you call it').fill('Coupe');
  await dialog.getByLabel('Year, make and model').fill('2015 Example Coupe');
  await dialog.getByLabel('What the odometer says today').fill('62000');
  await inDialog('Add car').click();
  await expect(page.getByRole('heading', { name: 'Coupe', level: 1 })).toBeVisible();
  const at = page.url();

  await page.getByRole('button', { name: 'Add maintenance' }).click();
  await dialog.getByLabel('What', { exact: true }).fill('Change the oil');
  await dialog.getByLabel('Does it repeat?').selectOption('again');
  await dialog.getByLabel('Every how many miles').fill('5000');
  await dialog.getByLabel('Last done at, in miles').fill('57500');
  await dialog.getByLabel('How to do it, a step on each line').fill('Drain it.\nFill it.');
  await dialog.getByRole('button', { name: 'Add a part or supply it uses' }).click();
  await pick(page, 'Part 1', 'Oil filter', true);
  await inDialog('Add').click();
  // It is a task, open inside the car.
  await expect(page.getByLabel('Title')).toHaveValue('Change the oil');
  await expect(page.getByText(/500 mi left/).first()).toBeVisible();
  await expect(page.locator('.steps li')).toHaveText(['Drain it.', 'Fill it.']);
  await expect(page.getByText('None added yet')).toBeVisible();

  // What isn't a page to open is refused, and the dialog says so.
  const sub = (name: string) => page.locator('.task-open ~ * ').getByRole('tab', { name }).click();
  await sub('Links');
  await page.getByRole('button', { name: 'Add a link' }).click();
  await dialog.getByLabel('Link', { exact: true }).fill('javascript:alert(1)');
  await inDialog('Add link').click();
  await expect(dialog.getByText(/https:/).last()).toBeVisible();
  await dialog.getByLabel('Link', { exact: true }).fill('youtube.com/watch?v=example');
  await dialog.getByLabel('What it is').fill('How it is done');
  await inDialog('Add link').click();
  const video = page.getByRole('link', { name: /How it is done/ });
  await expect(video).toHaveAttribute('href', 'https://youtube.com/watch?v=example');
  await expect(video).toHaveAttribute('target', '_blank');
  await sub('Documents');
  await page
    .getByLabel('Choose files')
    .first()
    .setInputFiles({ name: 'manual-page.txt', mimeType: 'text/plain', buffer: Buffer.from('Oil: page 412') });
  await expect(page.getByRole('link', { name: /manual-page/ })).toBeVisible();

  // A part of that kind, with two stores.
  await tab('Parts');
  await page.getByRole('button', { name: 'Add another Oil filter' }).click();
  await dialog.getByLabel('Brand and name').fill('Good Filter');
  await dialog.getByLabel('How many on the shelf').fill('2');
  await dialog.getByLabel('Store 1, name').fill('Walmart');
  await dialog.getByLabel('Store 1, link').fill('walmart.com/ip/1');
  await dialog.getByLabel('Store 1, price in dollars').fill('8.97');
  await dialog.getByRole('button', { name: 'Add a store' }).click();
  await dialog.getByLabel('Store 2, link').fill('https://www.amazon.com/dp/1');
  await inDialog('Add part').click();
  await expect(page.getByRole('link', { name: /Walmart/ })).toHaveAttribute('href', 'https://walmart.com/ip/1');
  await expect(page.getByRole('link', { name: /amazon\.com/ })).toBeVisible();

  // Mark it done: the part it takes is filled in, and the receipt goes with it.
  await page.goto(at);
  await page.getByRole('button', { name: 'Mark Change the oil done' }).click();
  await expect(dialog.getByLabel('How many: Oil filter')).toHaveValue('1');
  await dialog.getByLabel('Mileage').fill('62000');
  await dialog.getByLabel('Who did it').selectOption({ label: 'A company or a shop' });
  await pick(page, 'Company', 'Corner Garage', true);
  await dialog.getByLabel('Cost in dollars').fill('64.50');
  await dialog
    .locator('input[type=file]')
    .setInputFiles({ name: 'invoice.txt', mimeType: 'text/plain', buffer: Buffer.from('64.50') });
  await inDialog('Save').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('At 67,000 mi')).toBeVisible();
  const done = page.getByRole('row').filter({ hasText: 'Corner Garage' });
  await expect(done).toContainText('$64.50');
  await expect(done).toContainText('Used 1 of Good Filter');
  await done.getByRole('link', { name: 'Change the oil' }).click();
  await expect(page.getByRole('heading', { name: 'In the history' })).toBeVisible();
  await expect(page.getByText('Corner Garage')).toBeVisible();
  // Both are the household's documents, in the car's own folder.
  await page.goto('/documents');
  await folderNamed(page, 'Autos').click();
  await page
    .getByRole('main')
    .locator('.doc-name', { hasText: /^Coupe$/ })
    .click();
  await expect(page.getByRole('link', { name: /manual-page/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /invoice/ })).toBeVisible();
});
test('a car’s sizes and specs are the household’s own to lay out', async ({ page }) => {
  await page.goto('/autos');
  const { id } = (await act(page, 'autos.create', { name: 'Van' })) as { id: string };
  await page.goto(`/autos/${id}/specs`);
  await page.getByRole('button', { name: 'Start with the usual ones' }).click();
  await page.getByLabel('Oil, value').fill('5W-30');
  await page.getByRole('button', { name: 'Delete The car' }).click();
  const card = page.locator('.spec-edit').first();
  await card.getByLabel('Card name').fill('Oil and filter');
  await card.getByRole('button', { name: 'Add a line' }).click();
  await card.getByLabel('Name', { exact: true }).last().fill('Funnel');
  await card.getByLabel('Funnel, value').fill('Long neck');
  await card.locator('.handle').last().press('ArrowUp');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Oil and filter' })).toBeVisible();
  const names = page.locator('.specs section').first().locator('dt');
  await expect(names).toHaveText(['Oil', 'How much', 'Drain plug', 'Drain plug torque', 'Funnel', 'Filter']);
  await expect(page.getByRole('heading', { name: 'The car', exact: true })).toBeHidden();
  // Another car's layout comes without its sizes.
  const other = (await act(page, 'autos.create', { name: 'Trailer' })) as { id: string };
  await page.goto(`/autos/${other.id}/specs`);
  await page.getByRole('button', { name: 'Edit', exact: true }).last().click();
  await page.getByRole('button', { name: 'Copy from another car' }).click();
  await page.getByRole('dialog').getByLabel('Car', { exact: true }).selectOption({ label: 'Van' });
  await page.getByRole('dialog').getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByLabel('Oil, value')).toHaveValue('');
  await expect(page.getByLabel('Funnel, value')).toHaveValue('');
});
test('a car’s routine maintenance is a task: how to do it is on it, and ticking it asks what was done', async ({
  page,
}) => {
  await page.goto('/autos');
  const { id } = (await act(page, 'autos.create', { name: 'Hatchback', miles: 40_000 })) as { id: string },
    { taskId } = (await act(page, 'maintenance.create_routine', {
      assetId: id,
      name: 'Rotate the tires',
      everyMiles: 5000,
      sinceMiles: 35_200,
      steps: 'Loosen the nuts.',
    })) as { taskId: string };
  await act(page, 'maintenance.create_routine', { assetId: id, name: 'Flush the brakes', everyMiles: 30_000 });
  // What isn't due for months is out of the way until it is asked for.
  await page.goto('/tasks');
  await expect(page.getByRole('link', { name: 'Rotate the tires' }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Flush the brakes' })).toBeHidden();
  await page.getByRole('button', { name: /^Show .* not due for a while/ }).click();
  await expect(page.getByRole('link', { name: 'Flush the brakes' }).first()).toBeVisible();

  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByText('Every 5,000 mi').first()).toBeVisible();
  await expect(page.getByText('Loosen the nuts.')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Mark Rotate the tires done' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Rotate the tires: done' });
  await dialog.getByLabel('Mileage').fill('40100');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.goto(`/autos/${id}`);
  await expect(page.getByText('At 45,100 mi')).toBeVisible();

  await page.getByRole('button', { name: 'Start one' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill('Rebuild the engine');
  await page.getByRole('dialog').getByRole('button', { name: 'Add project' }).click();
  await expect(page.getByRole('heading', { name: 'Rebuild the engine', level: 1 })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Hatchback' }).first().click();
  await expect(page.getByRole('link', { name: 'Rebuild the engine' }).first()).toBeVisible();
});
test('a house: add a room with its paint, a supply, and routine maintenance that uses it, then mark it done', async ({
  page,
}) => {
  const dialog = page.getByRole('dialog'),
    inDialog = (name: string) => dialog.getByRole('button', { name, exact: true });
  await page.goto('/house');
  await page.getByRole('button', { name: 'Add a house' }).click();
  await dialog.getByLabel('What you call it').fill('Lake cabin');
  await inDialog('Add house').click();
  await expect(page.getByRole('heading', { name: 'Lake cabin', level: 1 })).toBeVisible();
  const at = page.url(),
    tab = (name: string) => tabOf(page, name);

  await tab('Rooms and paint');
  await page.getByRole('button', { name: 'Add a room' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Den');
  await inDialog('Add room').click();
  await expect(page.getByRole('heading', { name: 'Den' })).toBeVisible();
  await page.getByRole('button', { name: 'Add a color' }).click();
  await expect(dialog.getByLabel('Where')).toHaveValue('Walls');
  await dialog.getByLabel('Color', { exact: true }).fill('Example Green');
  await dialog.getByLabel('Swatch').fill('#3f6b4f');
  await inDialog('Add color').click();
  await expect(page.getByRole('button', { name: /Example Green/ })).toBeVisible();
  await expect(page.locator('.paint .swatch i')).toHaveCSS('background-color', 'rgb(63, 107, 79)');

  await tab('Supplies');
  await page.getByRole('button', { name: 'Add a supply' }).click();
  await pick(page, 'What it is', 'Water filter', true);
  await dialog.getByLabel('Brand and name').fill('Good Filter');
  await dialog.getByLabel('How many on hand').fill('1');
  await dialog.getByLabel('Store 1, link').fill('walmart.com/ip/2');
  await inDialog('Add supply').click();
  await page.getByRole('button', { name: 'One more Water filter, Good Filter' }).click();
  await expect(page.locator('.count b')).toHaveText('2');

  await tab('Maintenance');
  await page.getByRole('button', { name: 'Add maintenance' }).click();
  await dialog.getByLabel('What', { exact: true }).fill('Change the water filter');
  await dialog.getByLabel('Does it repeat?').selectOption('again');
  await dialog.getByLabel('Every', { exact: true }).fill('30');
  await dialog.getByLabel('Counted in').selectOption('day');
  await dialog.getByLabel('Room').selectOption({ label: 'Den' });
  await dialog.getByLabel('How to do it, a step on each line').fill('Turn the water off.');
  await dialog.getByRole('button', { name: 'Add a part or supply it uses' }).click();
  await pick(page, 'Part 1', 'Water filter');
  await dialog.getByLabel('Part 1, where it goes').fill('Under the sink');
  await inDialog('Add').click();
  await expect(page.getByText('Turn the water off.')).toBeVisible();
  await page.goto(at);
  await expect(page.getByText('30 days left')).toBeVisible();

  // Marked done here, then again from its task in Tasks: each takes one off the shelf.
  await page.getByRole('button', { name: 'Mark Change the water filter done' }).click();
  await expect(dialog.getByLabel(/Under the sink/).first()).toBeChecked();
  await dialog.getByLabel('Notes for next time').fill('Hand tight only.');
  await inDialog('Save').click();
  await expect(dialog).toBeHidden();
  const coming = page.getByRole('table').first();
  await coming.getByRole('link', { name: 'Change the water filter' }).click();
  await expect(page.getByRole('heading', { name: 'Times before' })).toBeVisible();
  await expect(page.getByText(/Hand tight only\./)).toBeVisible();
  await page
    .getByRole('region', { name: 'Change the water filter' })
    .getByRole('button', { name: 'Done', exact: true })
    .click();
  await inDialog('Save').click();
  await expect(dialog).toBeHidden();
  await page.goto(`${at}/supplies`);
  await expect(page.locator('.count b')).toHaveText('0');
  await expect(page.getByText('Buy 1 more')).toBeVisible();

  await page.goto(`${at}/appliances`);
  await page.getByRole('button', { name: 'Add an appliance' }).click();
  await dialog.getByLabel('What it is').fill('Garbage disposal');
  await dialog.getByLabel('House and room').selectOption({ label: 'Lake cabin: Den' });
  await inDialog('Add').click();
  await page.getByRole('main').getByRole('link', { name: 'Garbage disposal' }).first().click();
  await expect(page).toHaveURL(/\/stuff\//);
  await tab('Maintenance');
  await page.getByRole('button', { name: 'Start one' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Replace the disposal');
  await inDialog('Add project').click();
  await expect(page.getByRole('heading', { name: 'Replace the disposal', level: 1 })).toBeVisible();
  await page.goto(`${at}/projects`);
  await expect(page.getByRole('link', { name: 'Replace the disposal' })).toBeVisible();
});
test('stuff: a repair is a task with a purchase and a link, stays in the history, and can become a project', async ({
  page,
}) => {
  const dialog = page.getByRole('dialog'),
    inDialog = (name: string) => dialog.getByRole('button', { name, exact: true }),
    row = (name: string) => page.getByRole('row').filter({ hasText: name }),
    sub = (name: string) => page.locator('.task-open ~ *').getByRole('tab', { name }).click();
  await page.goto('/stuff');
  await page.getByRole('button', { name: 'Add stuff' }).click();
  await dialog.getByLabel('What it is').fill('Washing machine');
  await dialog.getByLabel('Category').selectOption({ label: 'Appliances' });
  await dialog.getByLabel('Serial number').fill('WASH-77');
  await inDialog('Add').click();
  await expect(page.getByRole('heading', { name: 'Washing machine', level: 1 })).toBeVisible();
  const at = page.url().split('?')[0]!;

  await page.goto(`${at}/maintenance`);
  await page.getByRole('button', { name: 'Add maintenance' }).click();
  await dialog.getByLabel('What', { exact: true }).fill('Fix the drain motor');
  await inDialog('Add').click();
  await expect(page.getByLabel('Title')).toHaveValue('Fix the drain motor');
  await sub('Purchases');
  await page.getByRole('button', { name: 'Add purchase' }).click();
  await dialog.getByLabel('What was bought').fill('Drain motor');
  await dialog.getByLabel('Price in dollars').fill('61.25');
  await inDialog('Add purchase').click();
  await expect(row('Drain motor')).toContainText('$61.25');
  await page
    .getByRole('region', { name: 'Fix the drain motor' })
    .getByRole('button', { name: 'Done', exact: true })
    .click();
  await page.goto(`${at}/maintenance`);
  await expect(row('Fix the drain motor')).toContainText('$61.25');
  // What it was bought for is the machine too.
  await page.goto(`${at}/purchases`);
  await expect(row('Drain motor')).toContainText('For Fix the drain motor');

  // The history can be handed on, without its notes.
  await page.goto(`${at}/maintenance`);
  await page.getByRole('button', { name: 'Print history' }).click();
  await expect(dialog.getByText('Maintenance history: Washing machine')).toBeVisible();
  await expect(dialog.getByRole('row').filter({ hasText: 'Fix the drain motor' })).toContainText('$61.25');
  await page.emulateMedia({ media: 'print' });
  await expect(dialog.getByRole('button', { name: 'Print or save as PDF' })).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Washing machine', level: 1 })).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  await dialog.getByRole('button', { name: 'Close' }).click();

  // Reopened with something on it, it asks first, and is still to do again.
  await row('Fix the drain motor').getByRole('link').first().click();
  await page.getByRole('button', { name: 'Edit what was done' }).click();
  await dialog.getByLabel('Notes for next time').fill('Two screws behind the plate.');
  await inDialog('Save').click();
  await expect(page.getByText('Two screws behind the plate.')).toBeVisible();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Reopen' }).click();
  await expect(dialog).toBeHidden();
  await page.goto(`${at}/maintenance`);
  await expect(page.getByText('Nothing done yet')).toBeVisible();

  // It grew: as a project it keeps its purchase, and stays with the machine.
  await row('Fix the drain motor').getByRole('link').first().click();
  await page.getByRole('button', { name: 'Make it a project' }).click();
  await dialog.getByRole('button', { name: 'Make it a project' }).click();
  await expect(page.getByRole('heading', { name: 'Fix the drain motor', level: 1 })).toBeVisible();
  await page.goto(`${at}/maintenance`);
  await expect(row('Fix the drain motor')).toContainText('Project');

  // Older work is a line of its own.
  await page.getByRole('button', { name: 'Add maintenance' }).click();
  await dialog.getByLabel('What', { exact: true }).fill('New hoses');
  await dialog.getByLabel('Is it done already?').selectOption('done');
  await dialog.getByLabel('Done on').fill('2020-05-01');
  await dialog.getByLabel('Cost in dollars').fill('20');
  await inDialog('Add').click();
  await expect(page.getByRole('heading', { name: 'New hoses' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete from the history' }).click();
  await dialog.getByRole('button', { name: /^Delete/ }).click();
  await expect(page.getByText('Nothing done yet')).toBeVisible();
});
test('one link is on several things: put there, changed for all of them, and taken off', async ({ page }) => {
  await page.goto('/projects');
  const project = (await act(page, 'projects.create', { name: 'Paint the fence', ownerIds: [] })) as { id: string },
    trip = (await act(page, 'trips.create', { name: 'Fence fair', travelerIds: [] })) as { id: string },
    car = (await act(page, 'autos.create', { name: 'Fence van' })) as { id: string },
    dialog = page.getByRole('dialog'),
    row = (name: string) => page.getByRole('row').filter({ hasText: name });
  await page.goto(`/projects/${project.id}`);
  await page.getByRole('main').getByRole('link', { name: 'Links' }).click();
  await expect(page.getByText('No links yet')).toBeVisible();
  await page.getByRole('button', { name: 'Add a link' }).click();
  await dialog.getByLabel('Link').fill('youtu.be/fence-example');
  await dialog.getByLabel('What it is').fill('Brush or spray');
  await dialog.getByRole('button', { name: 'Add link' }).click();
  await expect(row('Brush or spray')).toContainText('Only here');

  await page.getByRole('button', { name: 'Put on something else: Brush or spray' }).click();
  await dialog.getByLabel('Search by name').fill('Fence fair');
  await page.getByRole('option', { name: /Fence fair/ }).click();
  await expect(row('Brush or spray').getByRole('link', { name: 'Fence fair' })).toBeVisible();

  await page.goto(`/autos/${car.id}/links`);
  await page.getByRole('button', { name: 'Use a saved link' }).click();
  await dialog.getByLabel('Search by title or address').fill('brush or');
  await page.getByRole('option', { name: /Brush or spray/ }).click();
  await expect(row('Brush or spray')).toContainText('Paint the fence');
  await page.getByRole('button', { name: 'Edit: Brush or spray' }).click();
  await expect(dialog).toContainText('It changes on Paint the fence and Fence fair too.');
  await dialog.getByLabel('What it is').fill('Spray, then brush');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(row('Spray, then brush')).toBeVisible();
  await page.getByRole('button', { name: 'Take off here: Spray, then brush' }).click();
  await expect(page.getByText('No links yet')).toBeVisible();

  await page.goto(`/trips/${trip.id}`);
  await page.getByRole('tab', { name: 'Links' }).click();
  await expect(row('Spray, then brush')).toContainText('Paint the fence');
});
test('Home Assistant gives a car its mileage', async ({ page }) => {
  let miles = '12345.6';
  const home = createServer((q, r) => {
    r.setHeader('content-type', 'application/json');
    if (q.headers.authorization !== 'Bearer made-up-token') {
      r.statusCode = 401;
      r.end('{}');
      return;
    }
    const car = {
      entity_id: 'sensor.minivan_odometer',
      state: miles,
      attributes: { unit_of_measurement: 'mi', friendly_name: 'Minivan odometer' },
    };
    r.end(JSON.stringify(q.url === '/api/states' ? [car] : car));
  });
  await new Promise<void>((done) => void home.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(home.address() as AddressInfo).port}`,
      setup = page.getByRole('dialog', { name: 'Home Assistant' }),
      confirm = page.getByRole('dialog', { name: 'Confirm it is you' });
    await page.goto('/settings/home-assistant');
    await page.getByRole('button', { name: 'Set up' }).click();
    await setup.getByLabel('Address').fill(url);
    await setup.getByLabel('Access token').fill('wrong');
    const save = setup.getByRole('button', { name: 'Check and save' });
    await save.click();
    await expect(confirm.or(setup.getByRole('alert'))).toBeVisible();
    if (await confirm.isVisible()) {
      await confirm.getByLabel('Password').fill('correct horse battery staple');
      await confirm.getByRole('button', { name: 'Confirm' }).click();
    }
    await expect(setup.getByRole('alert')).toBeVisible();
    await setup.getByLabel('Access token').fill('made-up-token');
    await save.click();
    await expect(setup).toBeHidden();
    await expect(page.getByText(url)).toBeVisible();

    const { id } = (await act(page, 'autos.create', { name: 'Minivan' })) as { id: string };
    await page.goto(`/autos/${id}`);
    await page.getByRole('button', { name: 'Mileage and reminders' }).click();
    const gear = page.getByRole('dialog', { name: 'Minivan: mileage and reminders' });
    await gear.getByRole('button', { name: 'Home Assistant' }).click();
    await expect(gear.getByLabel('Its odometer')).toHaveValue('sensor.minivan_odometer');
    await gear.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('12,345 mi').first()).toBeVisible();
    miles = 'unavailable';
    await page.getByRole('button', { name: 'Mileage and reminders' }).click();
    await gear.getByRole('button', { name: 'Read now' }).click();
    await expect(gear.getByText(/can’t say right now/)).toBeVisible();
    await gear.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('12,345 mi').first()).toBeVisible();
  } finally {
    home.close();
  }
});
test('a workout two sources recorded is one, and leads to its exercises', async ({ page }) => {
  const ids = JSON.parse(readFileSync('e2e/results/ids.json', 'utf8')) as Record<string, string>;
  // The tracker's own record of it opens the same workout.
  await page.goto(`/fitness/workouts/${ids['tracked']}`);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Upper body' })).toBeVisible();
  await expect(main.getByText('Exercises and sets from Hevy. Heart rate, strain and energy from Whoop.')).toBeVisible();
  await expect(main.getByText('112 bpm')).toBeVisible();
  const list = main.getByRole('region', { name: 'Sessions' });
  await expect(list.getByRole('link', { name: /Functional fitness/ })).toHaveCount(0);
  await list.getByRole('button', { name: 'Cardio' }).click();
  await expect(list.getByRole('link', { name: /Upper body/ })).toHaveCount(0);
  await expect(list.getByRole('link', { name: /Walking/ }).first()).toBeVisible();
  await main.getByRole('region', { name: 'Exercises' }).getByRole('link', { name: 'Bench Press (Barbell)' }).click();
  await expect(main.getByText('Estimated one-rep max').first()).toBeVisible();
  await main.getByRole('button', { name: 'Heaviest' }).click();
  await expect(main.getByText('Heaviest set')).toBeVisible();
  await main.getByLabel('Find an exercise').fill('quad');
  await expect(main.getByRole('region', { name: 'Exercises' }).getByRole('link')).toHaveCount(1);
});
test('Workouts with nothing in it leads to connecting Hevy, and another person’s says nothing is shared', async ({
  page,
}) => {
  await page.route('**/api/actions/health.list_workouts', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { unit: 'lb', workouts: [] } });
  });
  await page.goto('/fitness/workouts');
  const main = page.getByRole('main');
  await expect(main.getByText('No workouts yet')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Connect Hevy' })).toBeVisible();
  await page.screenshot({ path: 'e2e/shots/health-workouts-empty.png' });
  await main.getByRole('button', { name: 'Sam', exact: true }).click();
  await expect(main.getByText('Nothing shared here.')).toBeVisible();
  await expect(main.getByRole('button', { name: /Hevy/ })).toHaveCount(0);
});
test('Hevy: connect with a key, read it from the page, and choose when it is read', async ({ page }) => {
  // A stand-in for Hevy: connecting asks Hevy itself about the key.
  let connected = false,
    syncing = false,
    reads = 0,
    key: unknown,
    schedule: unknown = { everyMinutes: 60, times: [] };
  await page.route('**/api/hevy', (route) =>
    route.fulfill({
      json: {
        connected,
        status: connected ? 'active' : null,
        lastSyncedAt: connected ? '2026-12-01T12:00:00.000Z' : null,
        backfilled: true,
        lastErrorCode: null,
        connectedAt: null,
        syncing,
        schedule,
        timeZone: 'America/New_York',
      },
    }),
  );
  await page.route('**/api/hevy/connect', (route) => {
    key = route.request().postDataJSON();
    connected = true;
    return route.fulfill({ json: {} });
  });
  await page.route('**/api/hevy/sync', (route) => {
    reads++;
    syncing = true;
    setTimeout(() => (syncing = false), 1000);
    return route.fulfill({ json: {} });
  });
  await page.route('**/api/hevy/schedule', (route) => {
    schedule = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  await page.goto('/fitness/workouts');
  const main = page.getByRole('main'),
    sync = main.getByRole('button', { name: 'Sync now' });
  await expect(main.getByRole('button', { name: 'Hevy settings' })).toBeVisible();
  await expect(sync).toHaveCount(0);
  await main.getByRole('button', { name: 'Hevy settings' }).click();
  await page.getByRole('button', { name: 'Connect Hevy' }).click();
  await page.getByLabel('Hevy API key').fill(' made-up-key ');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('Hevy connected')).toBeVisible();
  expect(key).toEqual({ key: 'made-up-key' });
  await page.getByRole('button', { name: 'Change schedule' }).click();
  await page.getByLabel('How often').selectOption('Every 6 hours');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Reads every 6 hours.')).toBeVisible();
  expect(schedule).toEqual({ everyMinutes: 360, times: [] });
  await page.reload();
  await sync.click();
  await expect(main.getByRole('button', { name: 'Syncing…' })).toBeDisabled();
  await expect(sync).toBeEnabled();
  expect(reads).toBe(1);
});

import { execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateHybridIdentity, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { db, withAuth } from '../db/db.ts';
import { ctxForSession } from '../auth/service.ts';
import { addMember, as, freshHousehold } from '../test/helpers.ts';
import {
  authorizationUrl,
  copyMissing,
  finishConnecting,
  oneDriveStatus,
  saveApp,
  setOneDriveFetch,
} from './onedrive.ts';
import {
  addRecipient,
  backupPath,
  createBackup,
  listBackups,
  pruneBackups,
  removeRecipient,
  listRecipients,
  restoreBackup,
} from './service.ts';

let owner: Ctx, token: string, identity: string, fileName: string;
const names = () =>
  as(owner, async () => (await db().selectFrom('members').select('name').orderBy('name').execute()).map((m) => m.name));
beforeAll(async () => {
  ({ owner, token } = await freshHousehold());
  identity = await generateHybridIdentity();
});

describe('backups', () => {
  it('refuses to make one nobody could open', async () => {
    await expect(createBackup(owner.householdId, 'manual')).rejects.toMatchObject({ code: 'BACKUP_KEY_MISSING' });
  });
  it('takes post-quantum keys and never mixes in a classic one', async () => {
    const recipient = await identityToRecipient(identity);
    expect(recipient).toMatch(/^age1pq1/);
    await addRecipient(owner, { recipient, label: 'Safe' });
    const classic = await identityToRecipient(await generateX25519Identity());
    await expect(addRecipient(owner, { recipient: classic, label: 'Old' })).rejects.toMatchObject({
      code: 'BACKUP_KEY_INVALID',
    });
    const [only] = await listRecipients(owner.householdId);
    await expect(removeRecipient(owner, only!.id)).rejects.toMatchObject({ status: 409 });
  });
  it('makes an encrypted backup that holds nothing readable', async () => {
    await writeFile(join(config().FILES_PATH, 'kept'), 'a stored file');
    ({ fileName } = await createBackup(owner.householdId, 'manual'));
    const bytes = await readFile(backupPath(fileName));
    expect(bytes.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(bytes.includes('Olive') || bytes.includes('a stored file')).toBe(false);
    expect(await listBackups(owner.householdId)).toHaveLength(1);
  });
  // CI installs age, and never skips this.
  it.skipIf(!process.env['AGE_BIN'] && !process.env['CI'])(
    'opens with the age program and tar, without this app',
    async () => {
      await writeFile('/tmp/lp-test-identity', identity, { mode: 0o600 });
      const tar = execFileSync(process.env['AGE_BIN']!, ['-d', '-i', '/tmp/lp-test-identity', backupPath(fileName)], {
        maxBuffer: 1e9,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const members = execFileSync('tar', ['-t'], { input: tar }).toString().split('\n');
      expect(members).toContain('manifest.json');
      expect(members.some((m) => m.endsWith('kept'))).toBe(true);
    },
  );
  it('refuses a wrong key, a changed file and a renamed one', async () => {
    const other = await generateHybridIdentity(),
      key = { identities: [identity] },
      bytes = await readFile(backupPath(fileName));
    await expect(
      restoreBackup(backupPath(fileName), { key: { identities: [other] }, verifyOnly: true }),
    ).rejects.toMatchObject({ code: 'BACKUP_WRONG_KEY' });
    const bad = Buffer.from(bytes);
    bad[bad.length - 100]! ^= 1;
    await writeFile('/tmp/lp-test-bad', bad);
    await expect(restoreBackup('/tmp/lp-test-bad', { key, verifyOnly: true })).rejects.toMatchObject({
      code: 'BACKUP_DAMAGED',
    });
    const renamed = '/tmp/looselyplanned_backup_20300101_000000_000.tar.age';
    await writeFile(renamed, bytes);
    await expect(restoreBackup(renamed, { key, verifyOnly: true })).rejects.toMatchObject({ code: 'BACKUP_RENAMED' });
  });
  it('verifies without touching the live data, then restores it and ends every sign-in', async () => {
    const key = { identities: [identity] };
    await addMember(owner, 'Added later', 'adult');
    await writeFile(join(config().FILES_PATH, 'later'), 'x');
    expect((await restoreBackup(backupPath(fileName), { key, verifyOnly: true })).files).toBe(1);
    expect(await names()).toEqual(['Added later', 'Olive']);
    await restoreBackup(backupPath(fileName), { key });
    expect(await names()).toEqual(['Olive']);
    expect(await readdir(config().FILES_PATH)).toEqual(['kept']);
    expect(await ctxForSession(token)).toBeNull();
    expect(await withAuth(() => db().selectFrom('credentials').select('username').execute())).toEqual([
      { username: 'olive' },
    ]);
    expect(await listRecipients(owner.householdId)).toHaveLength(1);
  });
  it('keeps the newest three whatever their age', async () => {
    for (const day of ['01', '02', '03', '04'])
      await writeFile(join(config().BACKUPS_PATH, `looselyplanned_backup_202001${day}_000000_000.tar.age`), 'x');
    expect(await pruneBackups(30)).toEqual([
      'looselyplanned_backup_20200102_000000_000.tar.age',
      'looselyplanned_backup_20200101_000000_000.tar.age',
    ]);
    expect(await readdir(config().BACKUPS_PATH)).toContain(fileName);
    await pruneBackups(30);
  });
});

describe('OneDrive', () => {
  it('connects, uploads in order, checks the size, and never sends the token to the upload address', async () => {
    const stored = new Map<string, Buffer>(),
      calls: string[] = [];
    let uploading = '';
    setOneDriveFetch(
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input),
          headers = new Headers(init?.headers);
        calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        if (url.endsWith('/token')) return Response.json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
        if (url.startsWith('https://upload.test/')) {
          expect(headers.has('authorization')).toBe(false);
          stored.set(
            uploading,
            Buffer.concat([stored.get(uploading) ?? Buffer.alloc(0), init!.body as Buffer<ArrayBuffer>]),
          );
          return new Response(null, { status: 201 });
        }
        expect(headers.get('authorization')).toBe('Bearer at');
        if (url.includes('createUploadSession')) {
          uploading = /Looselyplanned\/(.*):/.exec(url)![1]!;
          stored.delete(uploading);
          return Response.json({ uploadUrl: 'https://upload.test/1' });
        }
        if (url.includes('?$select=size')) {
          const there = stored.get(/Looselyplanned\/(.*)\?/.exec(url)![1]!);
          return there ? Response.json({ size: there.length }) : new Response(null, { status: 404 });
        }
        return Response.json({ mail: 'owner@example.test' });
      }) as typeof fetch,
    );
    await saveApp(owner, { clientId: 'client', clientSecret: 'shh' });
    const state = new URL(await authorizationUrl(owner)).searchParams.get('state')!;
    const other = { ...owner, memberId: '00000000-0000-7000-8000-000000000000' };
    await expect(finishConnecting(other, 'code', state)).rejects.toMatchObject({ code: 'ONEDRIVE_STATE' });
    const again = new URL(await authorizationUrl(owner)).searchParams.get('state')!;
    await finishConnecting(owner, 'code', again);
    await expect(finishConnecting(owner, 'code', again)).rejects.toMatchObject({ code: 'ONEDRIVE_STATE' });
    const made = await createBackup(owner.householdId, 'manual');
    await vi.waitFor(async () =>
      expect(
        (await listBackups(owner.householdId)).find((b) => b.fileName === made.fileName)?.offServerAt,
      ).toBeInstanceOf(Date),
    );
    expect(stored.get(made.fileName)?.equals(await readFile(backupPath(made.fileName)))).toBe(true);
    const raw = JSON.stringify(await oneDriveStatus(owner.householdId));
    expect(raw).toContain('owner@example.test');
    expect(raw).not.toContain('shh');
    expect((await copyMissing(owner.householdId)).failed).toBe(0);
    calls.length = 0;
    await copyMissing(owner.householdId);
    expect(calls.filter((c) => c.startsWith('PUT'))).toEqual([]);
  });
});

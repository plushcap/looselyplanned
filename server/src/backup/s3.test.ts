import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateHybridIdentity, identityToRecipient } from 'age-encryption';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { logger } from '../core/logger.ts';
import { db, withScope } from '../db/db.ts';
import { startFakeAws, type FakeAws } from '../test/fake-aws.ts';
import { freshHousehold } from '../test/helpers.ts';
import { RoleSessionError, certificateExpiry, createClientIdentity, createRoleSession } from './roles-anywhere.ts';
import { copyAtStart, copyAutomatically, copyMissing, halt, runS3, setS3Endpoints } from './s3.ts';
import { addRecipient, backupPath, createBackup, restoreBackup } from './service.ts';

const ID = '11111111-2222-3333-4444-555555555555';
const arns = {
  trustAnchorArn: `arn:aws:rolesanywhere:us-east-1:123456789012:trust-anchor/${ID}`,
  profileArn: `arn:aws:rolesanywhere:us-east-1:123456789012:profile/${ID}`,
  roleArn: 'arn:aws:iam::123456789012:role/backups',
};
const file = (n: string) => `looselyplanned_backup_202612${n}_020000_000.tar.age`,
  there = (n: string) => `looselyplanned/${file(n)}`;

let owner: Ctx, aws: FakeAws;
/** A file that starts as a backup does. */
async function addBackup(n: string, size = 2000, head = 'age-encryption.org/v1\n'): Promise<Buffer> {
  const bytes = Buffer.concat([Buffer.from(head), randomBytes(size)]);
  await writeFile(join(config().BACKUPS_PATH, file(n)), bytes);
  return bytes;
}
const s3 = <K extends Parameters<typeof runS3>[1]>(name: K, input: object = {}) => runS3(owner, name, input);
/** What the stack does: AWS trusts the authority in the template. */
async function runTemplate(): Promise<void> {
  const { template } = await s3('template');
  aws.authority = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/.exec(template)![0].replace(/^ +/gm, '');
}
/** Connected, with the copy that starts finished. */
async function connected(): Promise<void> {
  await s3('certificate', { replace: true });
  await runTemplate();
  await s3('connect', { bucket: aws.bucket, ...arns });
  await copyMissing(owner.householdId);
}
const copy = () => copyMissing(owner.householdId);
const settings = () =>
  withScope({ kind: 'system', householdId: owner.householdId }, () =>
    db().selectFrom('systemSettings').selectAll().where('key', 'like', 's3%').execute(),
  );
const notices = () =>
  withScope({ kind: 'system', householdId: owner.householdId }, () =>
    db().selectFrom('notifications').select(['title', 'body']).orderBy('title').execute(),
  );

beforeAll(async () => {
  ({ owner } = await freshHousehold());
});
beforeEach(async () => {
  aws = await startFakeAws();
  setS3Endpoints(aws.endpoints);
  await rm(config().BACKUPS_PATH, { recursive: true, force: true });
  await mkdir(config().BACKUPS_PATH, { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await halt();
  await s3('disconnect');
  await aws.close();
});

describe('signing in to AWS', () => {
  it('makes a post-quantum certificate for signing only, whose authority can issue no other', () => {
    const made = createClientIdentity('Loosely Planned backups');
    const [certificate, authority] = [new X509Certificate(made.certificate), new X509Certificate(made.authority)];
    expect(certificate.publicKey.asymmetricKeyType).toBe('ml-dsa-65');
    expect(authority.publicKey.asymmetricKeyType).toBe('ml-dsa-65');
    expect(certificate.checkIssued(authority) && certificate.verify(authority.publicKey)).toBe(true);
    expect(certificate.checkPrivateKey(createPrivateKey(made.privateKey))).toBe(true);
    expect([certificate.ca, authority.ca]).toEqual([false, true]);
    const years = (certificateExpiry(made.certificate).getTime() - Date.now()) / (365.25 * 86_400_000);
    expect(years).toBeCloseTo(5, 1);
    // The authority's own key isn't kept.
    expect(authority.checkPrivateKey(createPrivateKey(made.privateKey))).toBe(false);
    expect(Object.keys(made).sort()).toEqual(['authority', 'certificate', 'privateKey']);
  });
  it('gets an hour’s credentials, and is refused with another certificate or another key', async () => {
    const [mine, other] = [createClientIdentity('A'), createClientIdentity('A')];
    const options = { endpoint: aws.endpoints.rolesAnywhere };
    aws.authority = other.authority;
    await expect(createRoleSession(arns, mine, options)).rejects.toMatchObject({
      status: 403,
      awsCode: 'AccessDeniedException',
    });
    aws.authority = mine.authority;
    await expect(
      createRoleSession(arns, { certificate: mine.certificate, privateKey: other.privateKey }, options),
    ).rejects.toThrow(RoleSessionError);
    expect(aws.sessions).toEqual([]);
    expect((await createRoleSession(arns, mine, options)).sessionToken).toBe('made-up-session-token');
    expect(aws.sessions.map((s) => s.body)).toEqual([{ durationSeconds: 3600, ...arns }]);
  });
});

describe('connecting to S3', () => {
  it('needs a certificate, then a connection', async () => {
    await expect(s3('template')).rejects.toMatchObject({ code: 'S3_NO_CERTIFICATE' });
    await expect(s3('connect', { bucket: aws.bucket, ...arns })).rejects.toMatchObject({ code: 'S3_NO_CERTIFICATE' });
    await expect(s3('copy')).rejects.toMatchObject({ code: 'S3_NOT_CONNECTED' });
    await expect(s3('files')).rejects.toMatchObject({ code: 'S3_NOT_CONNECTED' });
    await expect(s3('settings', { autoCopy: false })).rejects.toMatchObject({ code: 'S3_NOT_CONNECTED' });
  });
  it('stores the private key only sealed, and gives it to nobody', async () => {
    await connected();
    expect(await s3('status')).toMatchObject({
      connection: { bucket: aws.bucket, folder: 'looselyplanned/', autoCopy: true },
      copying: false,
      lastCopy: { copied: 0, failed: 0, problem: null },
    });
    expect(JSON.stringify(await settings())).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(await s3('status'))).not.toContain('Sealed');
    expect((await s3('template')).template).not.toMatch(/PRIVATE KEY|undefined/);
  });
  it('takes only what looks like the stack’s outputs, in one account and region', async () => {
    const good = { bucket: aws.bucket, ...arns };
    for (const bad of [
      { bucket: 'https://evil.test/' },
      { trustAnchorArn: arns.profileArn },
      { trustAnchorArn: arns.trustAnchorArn.replace('us-east-1', 'evil.test/') },
      { trustAnchorArn: arns.trustAnchorArn.replace('us-east-1', 'us-east-1@evil.test') },
      { profileArn: arns.profileArn.replace('us-east-1', 'eu-west-1') },
      { roleArn: arns.roleArn.replace('123456789012', '210987654321') },
      { more: 'x' },
    ])
      await expect(s3('connect', { ...good, ...bad })).rejects.toThrow();
    expect(aws.sessions).toEqual([]);
  });
  it('saves nothing when AWS doesn’t let it in, and says why without AWS’s own text', async () => {
    await s3('certificate', { replace: true });
    await runTemplate();
    await expect(s3('connect', { bucket: 'another-bucket', ...arns })).rejects.toMatchObject({
      code: 'S3_REFUSED',
      message: 'There is no S3 bucket with that name.',
    });
    // A new certificate, which the stack doesn't have yet.
    await s3('certificate', { replace: true });
    await expect(s3('connect', { bucket: aws.bucket, ...arns })).rejects.toMatchObject({
      message: expect.stringMatching(/didn’t accept this server’s certificate/) as string,
    });
    expect((await s3('status')).connection).toBeNull();
  });
  it('keeps the certificate it has unless asked to replace it, or it can’t be used', async () => {
    expect(await s3('certificate', { replace: false })).toEqual({ made: true });
    const { template } = await s3('template');
    expect(await s3('certificate', { replace: false })).toEqual({ made: false });
    expect((await s3('template')).template).toBe(template);
    expect(await s3('certificate', { replace: true })).toEqual({ made: true });
    expect((await s3('template')).template).not.toBe(template);
    await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
      const row = await db()
        .selectFrom('systemSettings')
        .select('value')
        .where('key', '=', 's3_certificate')
        .executeTakeFirstOrThrow();
      await db()
        .updateTable('systemSettings')
        .set({ value: JSON.stringify({ ...(row.value as object), privateKeySealed: 'lp1.not.ours' }) })
        .where('key', '=', 's3_certificate')
        .execute();
    });
    expect(await s3('certificate', { replace: false })).toEqual({ made: true });
  });
  it('doesn’t save a connection when S3 was disconnected while AWS was asked', async () => {
    await s3('certificate', { replace: true });
    await runTemplate();
    const asked = Promise.withResolvers<void>(),
      answer = Promise.withResolvers<void>();
    aws.onList = () => {
      asked.resolve();
      return answer.promise;
    };
    const connecting = s3('connect', { bucket: aws.bucket, ...arns }).then(
      () => null,
      (error: unknown) => error,
    );
    await asked.promise;
    await s3('disconnect');
    answer.resolve();
    expect(await connecting).toMatchObject({ code: 'S3_CHANGED' });
    expect(await settings()).toEqual([]);
  });
});

describe('copying to S3', () => {
  it('copies every encrypted backup the bucket doesn’t have, byte for byte, and nothing else', async () => {
    const first = await addBackup('01');
    await addBackup('02', 2000, 'not encrypted');
    await writeFile(join(config().BACKUPS_PATH, 'notes.txt'), 'age-encryption.org/v1');
    // Three there already: the list comes two to a page.
    for (const n of ['03', '04', '05']) {
      await addBackup(n);
      aws.objects.set(there(n), Buffer.from('there already'));
    }
    await connected();
    expect([...aws.objects.keys()].sort()).toEqual(['01', '03', '04', '05'].map(there));
    expect(aws.objects.get(there('01'))!.equals(first)).toBe(true);
    expect(aws.objects.get(there('05'))!.toString()).toBe('there already');
    expect(await s3('files')).toContainEqual({ fileName: file('01'), size: first.length });
    const before = aws.sessions.length;
    expect(await copy()).toMatchObject({ copied: 0, failed: 0, problem: null });
    expect(aws.sessions.length).toBe(before + 1);
  });
  it('sends a large backup in parts', async () => {
    const bytes = await addBackup('01', 35 * 1024 * 1024);
    await connected();
    expect(aws.multipartUploads).toBe(1);
    expect(aws.objects.get(there('01'))!.equals(bytes)).toBe(true);
  });
  it('goes on after one that failed, tells the owner, and copies it the next time', async () => {
    await connected();
    await addBackup('01');
    await addBackup('02');
    aws.refusePut = file('01');
    await copyAutomatically(owner.householdId);
    expect((await s3('status')).lastCopy).toMatchObject({
      copied: 1,
      failed: 1,
      problem: expect.stringMatching(/isn’t allowed/) as string,
    });
    expect(await notices()).toMatchObject([{ title: 'Backups were not copied to S3' }]);
    aws.refusePut = null;
    expect(await copy()).toMatchObject({ copied: 1, failed: 0, problem: null });
  });
  it('never replaces a copy, even one that came after the bucket was listed', async () => {
    await connected();
    await addBackup('01');
    aws.onPut = (key) => void aws.objects.set(key, Buffer.from('came first'));
    expect(await copy()).toMatchObject({ copied: 0, failed: 0, problem: null });
    expect(aws.objects.get(there('01'))!.toString()).toBe('came first');
  });
  it('never says a copy is over with the result of the one before', async () => {
    await connected();
    const wrong: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      const asked: ReturnType<typeof s3<'status'>>[] = [];
      let over = false;
      const run = copy().finally(() => (over = true));
      while (!over) {
        asked.push(s3('status'));
        await new Promise((r) => setTimeout(r, 1));
      }
      const { finishedAt } = (await run)!;
      wrong.push(...(await Promise.all(asked)).filter((s) => !s.copying && s.lastCopy?.finishedAt !== finishedAt));
    }
    expect(wrong).toEqual([]);
  });
  it('copies one made while a copy runs, in one more run however many ask', async () => {
    await connected();
    await addBackup('01');
    const started = Promise.withResolvers<void>(),
      held = Promise.withResolvers<void>();
    aws.onPut = () => {
      started.resolve();
      return held.promise;
    };
    const first = copy();
    await started.promise;
    expect((await s3('status')).copying).toBe(true);
    await addBackup('02');
    const [second, third] = [copy(), copy()];
    expect(second).toBe(third);
    held.resolve();
    expect(await first).toMatchObject({ copied: 1 });
    expect(await second).toMatchObject({ copied: 1 });
    expect((await s3('status')).copying).toBe(false);
  });
  it.each(['disconnect', 'connect', 'restart'] as const)('stops the copy running on %s', async (end) => {
    await connected();
    const bytes = await addBackup('02', 35 * 1024 * 1024);
    await addBackup('01');
    const started = Promise.withResolvers<void>();
    aws.onPut = () => {
      started.resolve();
      return new Promise((r) => setTimeout(r, 200));
    };
    const run = copy(),
      queued = started.promise.then(() => (end === 'connect' ? null : copy()));
    await started.promise;
    if (end === 'disconnect') await s3('disconnect');
    else if (end === 'connect') {
      await s3('connect', { bucket: aws.bucket, ...arns, roleArn: `${arns.roleArn}-2` });
    } else await halt();
    expect(await run).toBeNull();
    expect(await queued).toBeNull();
    await vi.waitFor(() => expect(aws.abortedUploads).toBe(1));
    aws.onPut = null;
    if (end === 'disconnect') {
      expect(aws.objects.size).toBe(0);
      expect(await s3('status')).toEqual({ certificateEndsAt: null, connection: null, copying: false, lastCopy: null });
      return;
    }
    // Started again, by connecting or by the next start: all of it goes.
    if (end === 'restart') {
      expect(aws.objects.size).toBe(0);
      await copyAtStart();
    } else await copy();
    expect(aws.objects.get(there('02'))!.equals(bytes)).toBe(true);
    expect(aws.objects.has(there('01'))).toBe(true);
  });
  it('cuts off a request being sent on disconnect', async () => {
    await connected();
    await addBackup('01', 10 * 1024 * 1024);
    aws.slowBody = 20;
    const run = copy();
    await new Promise((r) => setTimeout(r, 300));
    await s3('disconnect');
    expect(await run).toBeNull();
    await vi.waitFor(() => expect(aws.cutShort).toBe(1), { timeout: 8000 });
    expect(aws.objects.size).toBe(0);
  });
  it('gives up on a list AWS never answers, and at once when the process stops', async () => {
    await connected();
    aws.onList = () => new Promise(() => undefined);
    setS3Endpoints(aws.endpoints, 300);
    await expect(s3('files')).rejects.toMatchObject({ code: 'S3_REFUSED' });
    setS3Endpoints(aws.endpoints);
    const list = s3('files').then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise((r) => setTimeout(r, 200));
    const at = Date.now();
    await halt();
    expect(await list).toMatchObject({ code: 'S3_REFUSED' });
    expect(Date.now() - at).toBeLessThan(2000);
  });
  it('logs a refusal without what S3 repeats of the request, such as the session token', async () => {
    await connected();
    await addBackup('01');
    const lines = [vi.spyOn(logger, 'warn'), vi.spyOn(logger, 'error')];
    aws.refusePut = '01';
    await copy();
    aws.bucket = 'moved';
    await copy();
    await expect(s3('files')).rejects.toMatchObject({ code: 'S3_REFUSED' });
    const logged = JSON.stringify(lines.flatMap((l) => l.mock.calls));
    expect(logged).toContain('NoSuchBucket');
    expect(logged).toContain('AccessDenied');
    expect(logged).not.toMatch(/made-up|internal text/);
  });
  it('says so when the certificate has ended, and warns before', async () => {
    await connected();
    await s3('settings', { autoCopy: false });
    const ends = Date.parse((await s3('status')).certificateEndsAt!);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(ends - 80 * 86_400_000);
    await copyAutomatically(owner.householdId);
    await copyAutomatically(owner.householdId);
    expect((await notices()).filter((n) => n.title === 'The certificate for AWS ends soon')).toHaveLength(1);
    clock.mockReturnValue(ends + 1000);
    expect(await copy()).toMatchObject({ copied: 0, problem: expect.stringMatching(/has ended/) as string });
  });
  it('copies a new backup by itself unless that is off, and a restore keeps the connection there is', async () => {
    const key = await generateHybridIdentity();
    await addRecipient(owner, { recipient: await identityToRecipient(key), label: 'Safe' });
    const before = await createBackup(owner.householdId, 'manual');
    await connected();
    await s3('settings', { autoCopy: false });
    const kept = await settings();
    await copyAutomatically(owner.householdId);
    const off = await createBackup(owner.householdId, 'manual');
    expect([...aws.objects.keys()]).toEqual([`looselyplanned/${before.fileName}`]);
    await s3('settings', { autoCopy: true });
    const on = await createBackup(owner.householdId, 'manual');
    await vi.waitFor(() =>
      expect([...aws.objects.keys()].sort()).toEqual(
        [before, off, on].map((b) => `looselyplanned/${b.fileName}`).sort(),
      ),
    );
    await copy();
    // The first backup was made before S3 was connected: restoring it doesn't end the connection.
    await restoreBackup(backupPath(before.fileName), { key: { identities: [key] } });
    expect((await settings()).map((r) => r.key).sort()).toEqual(kept.map((r) => r.key).sort());
    expect(await copy()).toMatchObject({ copied: 0, problem: null });
    // And one made while it was connected doesn't bring it back.
    await s3('disconnect');
    await restoreBackup(backupPath(on.fileName), { key: { identities: [key] } });
    expect(await settings()).toEqual([]);
    // Nor on a new server, set up afresh: it would sign in to AWS as the old one.
    const bytes = await readFile(backupPath(on.fileName)),
      old = owner;
    ({ owner } = await freshHousehold());
    await writeFile(backupPath(on.fileName), bytes);
    await restoreBackup(backupPath(on.fileName), { key: { identities: [key] } });
    owner = old;
    expect(await settings()).toEqual([]);
    ({ owner } = await freshHousehold());
  });
});

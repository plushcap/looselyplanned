import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { askS3, checkBackup, makeBackup, workerKey } from '../backup/worker-client.ts';
import { config, secretsFor, startupProblems } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';

// The web process never holds the owner's password: it asks the worker, which answers only it.
const ctx = {
  householdId: '0190f5a0-0000-7000-8000-000000000001',
  memberId: '0190f5a0-0000-7000-8000-000000000002',
  memberName: 'Sam',
} as Ctx;
let seen: { url: string | undefined; auth: string | undefined; body: string }[] = [],
  reply: [number, unknown] = [200, {}],
  url = '';
const server = createServer((req: IncomingMessage, res) => {
  let body = '';
  req
    .on('data', (c) => {
      body += String(c);
    })
    .on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(reply[0], { 'content-type': 'application/json' }).end(JSON.stringify(reply[1]));
    });
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));
afterEach(() => {
  seen = [];
  config().SERVICE = 'all';
  delete config().WORKER_URL;
});

describe('the split between the app and its backup worker', () => {
  it('gives the web process every secret but the owner password', () => {
    expect(secretsFor('web')).not.toContain('db_owner_password');
    expect(secretsFor('worker')).toContain('db_owner_password');
    expect(secretsFor('worker')).not.toContain('token_hash_key');
  });
  it('won’t start the web process without a worker to ask', () => {
    config().SERVICE = 'web';
    expect(startupProblems().join(' ')).toMatch(/WORKER_URL/);
    config().WORKER_URL = url;
    expect(startupProblems().join(' ')).not.toMatch(/WORKER_URL/);
  });
  it('asks the worker with its key, and only says who asked', async () => {
    config().WORKER_URL = url;
    reply = [200, { fileName: 'b.tar.age', size: 3 }];
    await expect(makeBackup(ctx)).resolves.toEqual({ fileName: 'b.tar.age', size: 3 });
    reply = [200, { files: 1, rows: 2 }];
    await expect(checkBackup(ctx, 'b.tar.age', Buffer.alloc(16, 1))).resolves.toEqual({ files: 1, rows: 2 });
    expect(seen.map((s) => s.url)).toEqual(['/backups', '/backups/b.tar.age/verify']);
    expect(seen.every((s) => s.auth === `Bearer ${workerKey()}`)).toBe(true);
    expect(JSON.parse(seen[1]!.body)).toEqual({
      householdId: ctx.householdId,
      memberId: ctx.memberId,
      memberName: 'Sam',
      fileKey: Buffer.alloc(16, 1).toString('base64'),
    });
  });
  it('asks it for everything about S3, so one process copies', async () => {
    config().WORKER_URL = url;
    reply = [200, { made: true }];
    await expect(askS3(ctx, 'certificate', { replace: false })).resolves.toEqual({ made: true });
    expect(seen[0]!.url).toBe('/s3/certificate');
    expect(JSON.parse(seen[0]!.body)).toEqual({
      householdId: ctx.householdId,
      memberId: ctx.memberId,
      memberName: 'Sam',
      input: { replace: false },
    });
    reply = [502, { error: 'There is no S3 bucket with that name.', code: 'S3_REFUSED' }];
    await expect(askS3(ctx, 'files')).rejects.toMatchObject({ status: 502, code: 'S3_REFUSED' });
  });
  it('passes on the worker’s refusals, and never as the person’s sign-in', async () => {
    config().WORKER_URL = url;
    reply = [404, { error: 'No such backup.', code: 'NOT_FOUND' }];
    await expect(makeBackup(ctx)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    reply = [401, { error: 'Only the app can ask the backup worker.', code: 'UNAUTHORIZED' }];
    await expect(makeBackup(ctx)).rejects.toMatchObject({ status: 502, code: 'WORKER_REFUSED' });
    reply = [200, 'not json'];
    await expect(makeBackup(ctx)).resolves.toBe('not json');
    config().WORKER_URL = 'http://127.0.0.1:1';
    await expect(makeBackup(ctx)).rejects.toMatchObject({ status: 503, code: 'WORKER_UNREACHABLE' });
  });
});

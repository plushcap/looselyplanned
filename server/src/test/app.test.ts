import { createHash, randomBytes } from 'node:crypto';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actions, registry } from '../actions/registry.ts';
import { MCP_BLOCKED_KEYS, runAction } from '../core/action.ts';
import { config } from '../core/config.ts';
import { hashToken } from '../core/crypto.ts';
import type { Ctx } from '../core/context.ts';
import { csrfToken, ctxForSession, sessionCookie } from '../auth/service.ts';
import { halt as haltS3, setS3Endpoints } from '../backup/s3.ts';
import { db, pool, withAuth, withScope } from '../db/db.ts';
import { assertServingRole, ownerClient } from '../db/migrate.ts';
import { createApp } from '../http/app.ts';
import { SCOPES } from '../mcp/oauth.ts';
import { openActions, toolName } from '../mcp/server.ts';
import { decideApproval } from '../services/approvals.ts';
import { prepareUpload } from '../services/files.ts';
import { setEmailTransport, type SmtpSettings } from '../services/email.ts';
import { inviteEmail } from '../services/email-templates.ts';
import { dailyRound, expireApprovals } from '../services/jobs.ts';
import { startFakeAws, type FakeAws } from './fake-aws.ts';
import { addMember, addPasskey, agentFor, as, freshHousehold, signedIn } from './helpers.ts';

let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx, token: string, csrf: string, server: Server, base: string;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
beforeAll(async () => {
  ({ owner, token, csrf } = await freshHousehold());
  [adult, teen, kid] = [await addMember(owner, 'Ash'), await addMember(owner, 'Tam'), await addMember(owner, 'Kit')];
  server = createApp().listen(8099);
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  // Stands in for a second factor, which its own tests cover.
  await addPasskey(owner, 'x');
});
afterAll(() => server.close());

describe('the database', () => {
  it('forces row-level security on every table, with a policy, and serves as a role it binds', async () => {
    const c = ownerClient();
    await c.connect();
    const { rows } = await c.query(
      `select relname from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> 'schema_migrations' and (not relrowsecurity or not relforcerowsecurity or not exists (select 1 from pg_policies p where p.tablename = c.relname))`,
    );
    const ids = await c.query(
      `select c.table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.column_name = 'id' and c.column_default is distinct from 'uuidv7()'`,
    );
    await c.end();
    expect(rows).toEqual([]);
    expect(ids.rows).toEqual([]);
    await assertServingRole(pool);
  });
  it('shows nothing without a scope', async () => {
    for (const t of ['members', 'tasks', 'credentials', 'identity_documents'])
      expect((await pool.query(`select * from ${t}`)).rows).toEqual([]);
  });
  it('keeps credentials from everything but sign-in, the Owner’s actions included', async () => {
    for (const t of [
      'credentials',
      'sessions',
      'passkeys',
      'oauthTokens',
      'systemSettings',
      'backupRecipients',
    ] as const)
      expect(await as(owner, () => db().selectFrom(t).selectAll().execute())).toEqual([]);
  });
  it('lets nobody make themselves Owner, or change a role', async () => {
    for (const who of [adult, teen, owner])
      await expect(
        as(who, () =>
          db()
            .updateTable('members')
            .set({ role: 'owner' })
            .where('id', '=', who === owner ? adult.memberId : who.memberId)
            .execute(),
        ),
      ).rejects.toThrow();
  });
});

describe('roles', () => {
  it('let everyone work with everything but the settings', async () => {
    const { id } = await run(owner, 'purchases.create', { item: 'Treadmill' });
    await run(teen, 'purchases.update', { id, item: 'Treadmill, used' });
    for (const a of ['purchases.list', 'projects.list', 'contacts.list', 'documents.folder', 'family.list_ids'])
      await run(kid, a);
    for (const who of [adult, teen, kid])
      for (const [a, i] of [
        ['settings.update', { name: 'Ours' }],
        ['members.create', { name: 'Max' }],
        ['members.remove', { id: adult.memberId }],
      ] as const)
        await expect(
          run({ ...who, session: { id: 'x', reauthenticatedAt: new Date() } }, a, i),
          a,
        ).rejects.toMatchObject({ status: 403 });
    expect(await as(kid, () => db().selectFrom('purchases').select('item').execute())).toEqual([
      { item: 'Treadmill, used' },
    ]);
  });
});

describe('important dates', () => {
  it('list the ones that still need a message drafted', async () => {
    const { today } = (await run(owner, 'home.get')) as { today: string };
    const [m, d] = [Number(today.slice(5, 7)), Number(today.slice(8, 10))];
    const c = await run(owner, 'contacts.create', { displayName: 'Draft Dana', tags: ['family'] });
    const { id } = await run(owner, 'contacts.add_date', { contactId: c.id, kind: 'birthday', month: m, day: d });
    const needing = async () =>
      (await run(owner, 'dates.upcoming', { days: 7, needsDraft: true })).map((x: { id: string }) => x.id);
    expect(await needing()).toContain(id);
    const quiet = await run(owner, 'contacts.create', { displayName: 'Quiet Quinn', tags: ['home-services'] });
    const off = await run(owner, 'contacts.add_date', {
      contactId: quiet.id,
      kind: 'birthday',
      month: m,
      day: d,
      dayOfNudge: false,
    });
    expect(await needing()).not.toContain(off.id);
    await expect(run(owner, 'dates.draft_message', { id, message: '   ' })).rejects.toMatchObject({ status: 400 });
    await run(owner, 'dates.draft_message', { id, message: 'Happy birthday, Dana.' });
    expect(await needing()).not.toContain(id);
    expect((await run(owner, 'dates.upcoming', { days: 7 })).map((x: { id: string }) => x.id)).toContain(id);
  });
});

describe('tasks', () => {
  it('keep one order per list: Mine, each person’s own, and Everyone', async () => {
    const mk = (title: string) => run(owner, 'tasks.create', { title, assigneeId: owner.memberId });
    const [x, y, z] = [await mk('X'), await mk('Y'), await mk('Z')];
    const order = async (who: Ctx, view: 'mine' | 'everyone') =>
      (await run(who, 'tasks.list', { view, limit: 200 })).tasks
        .map((t: any) => t.title)
        .filter((t: string) => ['X', 'Y', 'Z', 'W'].includes(t))
        .join('');
    await run(owner, 'tasks.rank', { id: z.id, before: x.id, list: 'mine' });
    expect([await order(owner, 'mine'), await order(owner, 'everyone')]).toEqual(['ZXY', 'XYZ']);
    await run(adult, 'tasks.rank', { id: x.id, after: z.id, list: 'everyone' });
    expect([await order(owner, 'mine'), await order(owner, 'everyone'), await order(adult, 'everyone')]).toEqual([
      'ZXY',
      'YZX',
      'YZX',
    ]);
    await run(owner, 'tasks.rank', { id: x.id, after: y.id, list: 'mine' });
    await mk('W');
    expect([await order(owner, 'mine'), await order(owner, 'everyone')]).toEqual(['ZYXW', 'YZXW']);
    // A task someone else adds comes last in my Mine too, though they can't see where I put things.
    await run(owner, 'tasks.rank', {
      id: z.id,
      after: (await run(owner, 'tasks.list', { view: 'mine', limit: 200 })).tasks.at(-1).id,
      list: 'mine',
    });
    await run(owner, 'tasks.rank', { id: y.id, after: z.id, list: 'mine' });
    await run(adult, 'tasks.create', { title: 'V', assigneeId: owner.memberId });
    const v = (await run(owner, 'tasks.list', { view: 'mine', limit: 200 })).tasks.map((t: any) => t.title);
    expect(v.at(-1)).toBe('V');
    // A repeat keeps its place, and a done task is no place to move to.
    const weekly = await run(owner, 'tasks.create', {
      title: 'R',
      assigneeId: owner.memberId,
      dueOn: '2026-01-05',
      repeat: { unit: 'week', every: 1 },
    });
    await run(owner, 'tasks.rank', { id: weekly.id, before: y.id, list: 'mine' });
    const { nextId } = await run(owner, 'tasks.complete', weekly);
    expect(
      (await run(owner, 'tasks.list', { view: 'mine', limit: 200 })).tasks.map((t: any) => t.id).indexOf(nextId),
    ).toBe(v.indexOf('Y'));
    expect(v.slice(-3)).toEqual(['Z', 'Y', 'V']);
    await expect(run(owner, 'tasks.rank', { id: x.id, after: weekly.id, list: 'mine' })).rejects.toMatchObject({
      status: 400,
    });
    // Someone else's Mine is theirs: it can't be read or written.
    await expect(
      as(adult, () =>
        db().insertInto('taskRanks').values({ taskId: y.id, memberId: owner.memberId, rank: 'a0' }).execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(
      await as(adult, () => db().selectFrom('taskRanks').select('id').where('memberId', '=', owner.memberId).execute()),
    ).toEqual([]);
  });
  it('rank by hand, link, and repeat once per completion', async () => {
    const mk = (title: string, more = {}) => run(owner, 'tasks.create', { title, ...more });
    const [a, b, c] = [await mk('A'), await mk('B'), await mk('C')];
    await run(owner, 'tasks.rank', { id: c.id, before: a.id });
    await run(owner, 'tasks.rank', { id: a.id, after: b.id });
    expect(
      (await run(owner, 'tasks.list', {})).tasks.map((t: any) => t.title).filter((t: string) => 'ABC'.includes(t)),
    ).toEqual(['C', 'B', 'A']);
    const trip = await run(owner, 'trips.create', { name: 'Maine' });
    const r = await mk('Filter', {
      dueOn: '2026-01-31',
      repeat: { unit: 'month', every: 1, day: 31 },
      repeatTimes: 5,
      links: [
        { type: 'trip', id: trip.id },
        { type: 'person', id: teen.memberId },
      ],
    });
    expect((await run(owner, 'tasks.get', r)).nextDates).toEqual(['2026-02-28', '2026-03-31', '2026-04-30']);
    const done = await Promise.all([run(owner, 'tasks.complete', r), run(owner, 'tasks.complete', r)]);
    expect(done.filter((d) => d.nextId)).toHaveLength(1);
    const next = await run(owner, 'tasks.get', { id: done.find((d) => d.nextId)!.nextId });
    expect([next.dueOn, next.links.length, next.repeatLeft]).toEqual(['2026-02-28', 2, 4]);
    await run(owner, 'tasks.reopen', r);
    await expect(run(owner, 'tasks.get', { id: next.id })).rejects.toMatchObject({ status: 404 });
    await run(owner, 'trips.delete', { id: trip.id });
    expect((await run(owner, 'tasks.get', r)).links).toHaveLength(1);
  });
});

describe('files', () => {
  it('go into the item’s dated folder, sealed on disk, without a photo’s location', async () => {
    const { id } = await run(owner, 'purchases.create', { item: 'Oven', purchasedOn: '2026-12-18' });
    const photo = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
      .withExif({ IFD0: { Copyright: 'SECRET-PLACE' } })
      .jpeg()
      .toBuffer();
    expect(photo.includes('SECRET-PLACE')).toBe(true);
    const doc = await run(owner, 'documents.upload', {
      name: 'receipt.jpg',
      kind: 'receipt',
      contentBase64: photo.toString('base64'),
      for: { type: 'purchase', id },
    });
    const p = await run(owner, 'purchases.get', { id });
    expect(p.folder.name).toBe('2026.12.18 Oven Purchase');
    await run(owner, 'purchases.update', { id, item: 'Range' });
    expect((await run(owner, 'purchases.get', { id })).folder.name).toBe('2026.12.18 Range Purchase');
    const back = Buffer.from((await run(owner, 'documents.download', doc)).contentBase64, 'base64');
    expect(back.includes('SECRET-PLACE')).toBe(false);
    for (const f of await readdir(config().FILES_PATH, { recursive: true, withFileTypes: true }))
      if (f.isFile()) expect((await readFile(join(f.parentPath, f.name))).includes(back.subarray(0, 30))).toBe(false);
    expect((await run(teen, 'documents.download', doc)).name).toBe('receipt.jpg');
  });
});

// ── Agents ───────────────────────────────────────────────────────────────────────────
const call = (path: string, init: RequestInit = {}, cookie = token, proof = csrf) =>
  fetch(base + path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      cookie: `lp_session=${cookie}`,
      origin: 'http://localhost:8080',
      'x-csrf-token': proof,
      ...init.headers,
    },
  });
const form = (path: string, body: Record<string, string>) =>
  fetch(base + path, { method: 'POST', body: new URLSearchParams(body) });
async function connect(scopes: string[]) {
  const reg = (await (
    await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['http://localhost:1234/cb'] }),
    })
  ).json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const request = {
    client_id: reg.client_id,
    redirect_uri: 'http://localhost:1234/cb',
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 's',
  };
  const approved = await call('/api/oauth/approve', {
    method: 'POST',
    body: JSON.stringify({ request, scopes, agentName: 'Atlas' }),
  });
  expect(approved.status, await approved.clone().text()).toBe(200);
  const code = new URL(((await approved.json()) as { redirectTo: string }).redirectTo).searchParams.get('code')!;
  return {
    request,
    verifier,
    code,
    exchange: (more = {}) =>
      form('/oauth/token', {
        grant_type: 'authorization_code',
        code,
        client_id: reg.client_id,
        redirect_uri: request.redirect_uri,
        code_verifier: verifier,
        ...more,
      }),
  };
}

describe('the web API', () => {
  it('needs a session, our own origin and the page’s proof', async () => {
    const body = { method: 'POST', body: '{}' };
    expect(
      (
        await fetch(`${base}/api/actions/home.get`, {
          ...body,
          headers: { 'content-type': 'application/json', origin: 'http://localhost:8080' },
        })
      ).status,
    ).toBe(401);
    expect((await call('/api/actions/home.get', { ...body, headers: { origin: 'https://evil.test' } })).status).toBe(
      403,
    );
    expect((await call('/api/actions/home.get', body, token, 'nope')).status).toBe(403);
    // The cookie holds the token sealed: a bare token, or anything the server can't open, is no session at all.
    for (const cookie of [
      'lps_bareTokenOfTheOldFormat',
      'junk',
      token.replace(/\.(.)/, (_m, c: string) => `.${c === 'A' ? 'B' : 'A'}`),
    ]) {
      const r = await fetch(`${base}/api/session`, { headers: { cookie: `lp_session=${cookie}` } });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { signedIn: boolean }).signedIn).toBe(false);
    }
    const good = await call('/api/actions/home.get', body);
    expect(good.status).toBe(200);
    expect(good.headers.get('content-security-policy')).not.toMatch(/script-src[^;]*unsafe/);
    expect((await call('/api/backups')).status).toBe(200);
  });
  it('answers with the person’s own menu order, which only they set', async () => {
    const mine = async (): Promise<unknown> =>
      ((await (await call('/api/session')).json()) as { member: { menuOrder: unknown } }).member.menuOrder;
    expect(await mine()).toEqual([]);
    await run(owner, 'account.set_menu_order', { order: ['health', 'home'] });
    await run(kid, 'account.set_menu_order', { order: ['trips'] });
    expect(await mine()).toEqual(['health', 'home']);
    await expect(run(owner, 'account.set_menu_order', { order: ['home', 'home'] })).rejects.toThrow();
    await expect(run(owner, 'account.set_menu_order', { order: ['nowhere'] })).rejects.toThrow();
    await run(owner, 'account.set_menu_order', { order: [] });
    expect(await mine()).toEqual([]);
  });
  it('asks again who you are before showing an ID number', async () => {
    const iid = (
      await run(owner, 'ids.create', {
        memberId: owner.memberId,
        type: 'passport',
        number: 'X12345678',
        fields: { placeOfBirth: 'Portland' },
        expiresOn: '2030-01-01',
      })
    ).id;
    expect((await run(owner, 'ids.reveal', { id: iid })).value).toBe('X12345678');
    await withAuth(() =>
      db()
        .updateTable('sessions')
        .set({ reauthenticatedAt: new Date(Date.now() - 301_000) })
        .where('id', '=', owner.session!.id)
        .execute(),
    );
    const late = await call('/api/actions/ids.reveal', { method: 'POST', body: JSON.stringify({ id: iid }) });
    expect([late.status, ((await late.json()) as { code: string }).code]).toEqual([403, 'REAUTH_REQUIRED']);
    await withAuth(() =>
      db().updateTable('sessions').set({ reauthenticatedAt: new Date() }).where('id', '=', owner.session!.id).execute(),
    );
    owner = (await ctxForSession(token))!.ctx;
    expect((await run(owner, 'audit.list')).some((l: { event: string }) => l.event === 'id.revealed')).toBe(true);
  });
  it('asks again who you are before opening an ID scan', async () => {
    const iid = (
      await run(owner, 'ids.create', {
        memberId: owner.memberId,
        type: 'state_id',
        number: 'S1234567',
        fields: {},
        expiresOn: '2030-01-01',
      })
    ).id;
    // Never in a folder: one of a person's health files opens without asking.
    const filed = await call(`/api/files?name=scan.pdf&kind=id&identityDocumentId=${iid}&folderId=${iid}`, {
      method: 'POST',
      body: '%PDF-1.7 SCAN',
      headers: { 'content-type': 'application/pdf' },
    });
    expect([filed.status, ((await filed.json()) as { error: string }).error]).toEqual([
      400,
      'An ID scan stays with its ID.',
    ]);
    const res = await call(`/api/files?name=scan.pdf&kind=id&identityDocumentId=${iid}`, {
      method: 'POST',
      body: '%PDF-1.7 SCAN',
      headers: { 'content-type': 'application/pdf' },
    });
    const sid = ((await res.json()) as { id: string }).id;
    await withAuth(() =>
      db()
        .updateTable('sessions')
        .set({ reauthenticatedAt: new Date(Date.now() - 301_000) })
        .where('id', '=', owner.session!.id)
        .execute(),
    );
    const late = await call(`/api/files/${sid}?view`);
    expect([late.status, ((await late.json()) as { code: string }).code]).toEqual([403, 'REAUTH_REQUIRED']);
    await withAuth(() =>
      db().updateTable('sessions').set({ reauthenticatedAt: new Date() }).where('id', '=', owner.session!.id).execute(),
    );
    expect((await call(`/api/files/${sid}?view`)).status).toBe(200);
    owner = (await ctxForSession(token))!.ctx;
  });
  it('come and go a few at a time, and every one gets its turn', async () => {
    const headers = { 'content-type': 'application/pdf' },
      up = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          call(`/api/files?name=many${i}.pdf`, { method: 'POST', body: `%PDF-1.7 ${i}`, headers }),
        ),
      );
    expect(up.map((r) => r.status)).toEqual(Array(8).fill(200));
    const ids = await Promise.all(up.map(async (r) => ((await r.json()) as { id: string }).id));
    // Two that stop before they are answered don't keep their turns.
    const left = new AbortController();
    const gone = ids.slice(0, 2).map((i) => call(`/api/files/${i}`, { signal: left.signal }));
    left.abort();
    await Promise.allSettled(gone);
    const down = await Promise.all(ids.map(async (i) => (await call(`/api/files/${i}`)).text()));
    expect(down).toEqual(ids.map((_, i) => `%PDF-1.7 ${i}`));
    // Nor do more than there are turns, whenever they leave: before who they are is known, or after.
    for (const wait of [0, 1, 2, 5, 10]) {
      const leaving = new AbortController();
      const all = Array.from({ length: 12 }, (_, i) =>
        i % 2
          ? call(`/api/files/${ids[0]}`, { signal: leaving.signal })
          : call('/api/files?name=left.pdf', { method: 'POST', body: '%PDF-1.7', headers, signal: leaving.signal }),
      );
      await new Promise((r) => setTimeout(r, wait));
      leaving.abort();
      await Promise.allSettled(all);
    }
    const signal = AbortSignal.timeout(5_000);
    expect((await call(`/api/files/${ids[0]}`, { signal })).status).toBe(200);
    expect(
      (await call('/api/files?name=after.pdf', { method: 'POST', body: '%PDF-1.7', headers, signal })).status,
    ).toBe(200);
  });
  it('are taken as they are sent, never unpacked', async () => {
    const res = await call('/api/files?name=zipped.pdf', {
      method: 'POST',
      body: gzipSync('%PDF-1.7'),
      headers: { 'content-type': 'application/pdf', 'content-encoding': 'gzip' },
    });
    expect(res.status).toBe(415);
  });
});

describe('backups through the web API', () => {
  it('log a download', async () => {
    const { addRecipient, createBackup } = await import('../backup/service.ts');
    const { generateHybridIdentity, identityToRecipient } = await import('age-encryption');
    await addRecipient(owner, {
      recipient: await identityToRecipient(await generateHybridIdentity()),
      label: 'Download test',
    });
    const { fileName } = await createBackup(owner.householdId, 'manual');
    await withAuth(() =>
      db().updateTable('sessions').set({ reauthenticatedAt: new Date() }).where('id', '=', owner.session!.id).execute(),
    );
    expect((await call(`/api/backups/${fileName}/download`)).status).toBe(200);
    expect(
      (await run(owner, 'audit.list')).some(
        (l: { event: string; detail: { fileName?: string } }) =>
          l.event === 'backup.downloaded' && l.detail.fileName === fileName,
      ),
    ).toBe(true);
  });
});

describe('copies in S3, through the web API', () => {
  const confirmed = (at: Date | null) =>
    withAuth(() =>
      db().updateTable('sessions').set({ reauthenticatedAt: at }).where('id', '=', owner.session!.id).execute(),
    );
  const ask = async (method: string, path: string, body?: unknown, cookie = token, proof = csrf) => {
    const r = await call(
      `/api/backups/s3/${path}`,
      { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      cookie,
      proof,
    );
    return { status: r.status, body: (await r.json()) as Record<string, any> | null };
  };
  const id = '11111111-2222-3333-4444-555555555555';
  let aws: FakeAws, outputs: Record<string, string>;
  const all: [string, string, unknown?][] = [
    ['GET', 'status'],
    ['GET', 'files'],
    ['POST', 'certificate', { replace: false }],
    ['GET', 'template'],
    ['PUT', 'config', {}],
    ['POST', 'settings', { autoCopy: true }],
    ['POST', 'copy', {}],
    ['DELETE', 'config'],
  ];
  beforeAll(async () => {
    aws = await startFakeAws();
    setS3Endpoints(aws.endpoints);
    outputs = {
      bucket: aws.bucket,
      trustAnchorArn: `arn:aws:rolesanywhere:us-east-1:123456789012:trust-anchor/${id}`,
      profileArn: `arn:aws:rolesanywhere:us-east-1:123456789012:profile/${id}`,
      roleArn: 'arn:aws:iam::123456789012:role/backups',
    };
  });
  afterAll(async () => {
    await haltS3();
    setS3Endpoints(undefined);
    await aws.close();
    await confirmed(new Date());
  });
  it('are the Owner’s alone', async () => {
    const theirs = await withAuth(() =>
      db()
        .insertInto('sessions')
        .values({
          memberId: adult.memberId,
          tokenHash: hashToken('lps_adult'),
          method: 'password',
          reauthenticatedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    for (const [method, path, body] of all) {
      const as = await ask(method, path, body, sessionCookie('lps_adult'), csrfToken(theirs.id));
      expect([path, as.status]).toEqual([path, 403]);
      expect([path, (await ask(method, path, body, 'junk')).status]).toEqual([path, 401]);
    }
  });
  it('ask again who you are before making the certificate, connecting or disconnecting', async () => {
    await confirmed(null);
    for (const [method, path, body] of all) {
      const code = (await ask(method, path, body)).body?.['code'] as string | undefined;
      if (path === 'certificate' || path === 'config') expect([path, code]).toEqual([path, 'REAUTH_REQUIRED']);
      else expect([path, code]).not.toEqual([path, 'REAUTH_REQUIRED']);
    }
    await confirmed(new Date());
  });
  it('are set up, used and ended', async () => {
    expect((await ask('GET', 'files')).body).toMatchObject({ code: 'S3_NOT_CONNECTED' });
    expect((await ask('POST', 'certificate', { replace: false })).body).toEqual({ made: true });
    const { template } = (await ask('GET', 'template')).body!;
    aws.authority = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/
      .exec(template as string)![0]
      .replace(/^ +/gm, '');
    expect((await ask('PUT', 'config', { ...outputs, roleArn: 'arn:aws:iam::1:user/me' })).status).toBe(400);
    expect((await ask('PUT', 'config', { ...outputs, bucket: 'not-there' })).body).toMatchObject({
      code: 'S3_REFUSED',
      error: 'There is no S3 bucket with that name.',
    });
    expect((await ask('GET', 'status')).body).toMatchObject({ connection: null });
    expect((await ask('PUT', 'config', outputs)).status).toBe(200);
    expect((await ask('POST', 'settings', { autoCopy: false })).status).toBe(200);
    expect((await ask('POST', 'copy', {})).status).toBe(200);
    expect((await ask('GET', 'files')).status).toBe(200);
    const status = (await ask('GET', 'status')).body!;
    expect(status).toMatchObject({ connection: { bucket: aws.bucket, autoCopy: false } });
    expect(JSON.stringify(status)).not.toMatch(/PRIVATE|CERTIFICATE|arn:/);
    expect((await ask('DELETE', 'config')).status).toBe(200);
    expect((await ask('GET', 'status')).body).toMatchObject({ connection: null, certificateEndsAt: null });
  });
});

describe('email', () => {
  const sent: { settings: SmtpSettings; mail: Record<string, any> }[] = [];
  let fail: Error | null = null;
  beforeAll(() =>
    setEmailTransport((settings) => ({
      sendMail: async (mail: Record<string, any>) => {
        if (fail) throw fail;
        sent.push({ settings, mail });
        return { messageId: 'x' } as never;
      },
      close: () => undefined,
    })),
  );
  const fresh = () =>
    withAuth(() =>
      db().updateTable('sessions').set({ reauthenticatedAt: new Date() }).where('id', '=', owner.session!.id).execute(),
    );
  const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });
  const smtp = {
    host: 'smtp.example.test',
    port: 587,
    username: 'olive',
    password: 'smtp-password-0123',
    fromAddress: 'family@example.test',
    fromName: 'The "Test" family',
  };
  const newInvite = async (who: Ctx) => {
    await fresh();
    const r = await call(`/api/members/${who.memberId}/invite`, json('POST', {}));
    return ((await r.json()) as { url: string }).url.split('#')[1]!;
  };
  it('says it isn’t set up until the Owner sets it up', async () => {
    expect(await (await call('/api/email')).json()).toEqual({ configured: false });
    const token = await newInvite(adult);
    const r = await call(
      `/api/members/${adult.memberId}/invite/email`,
      json('POST', { token, email: 'ash@example.test' }),
    );
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([409, 'EMAIL_NOT_SET_UP']);
  });
  it('keeps the settings sealed and never shows the password', async () => {
    await fresh();
    expect((await call('/api/email', json('PUT', smtp))).status).toBe(200);
    const status = (await (await call('/api/email')).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ configured: true, host: smtp.host, username: 'olive', hasPassword: true });
    expect(JSON.stringify(status)).not.toContain(smtp.password);
    const row = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().selectFrom('systemSettings').select('value').where('key', '=', 'smtp').executeTakeFirstOrThrow(),
    );
    expect(JSON.stringify(row.value)).not.toContain(smtp.password);
    expect(JSON.stringify(row.value)).not.toContain(smtp.host);
    // The same sign-in keeps the saved password; another host asks for it again, so it can't be sent elsewhere.
    const { password: _password, ...rest } = smtp;
    expect((await call('/api/email', json('PUT', { ...rest, fromName: 'Test' }))).status).toBe(200);
    const moved = await call('/api/email', json('PUT', { ...rest, host: 'smtp.elsewhere.test' }));
    expect(moved.status).toBe(400);
    expect((await call('/api/email', json('PUT', smtp))).status).toBe(200);
    expect((await call('/api/email', json('PUT', { ...rest, port: 2525 }))).status).toBe(400);
    // Changing them takes a recent sign-in.
    await withAuth(() =>
      db()
        .updateTable('sessions')
        .set({ reauthenticatedAt: new Date(Date.now() - 301_000) })
        .where('id', '=', owner.session!.id)
        .execute(),
    );
    const late = await call('/api/email', json('PUT', smtp));
    expect([late.status, ((await late.json()) as { code: string }).code]).toEqual([403, 'REAUTH_REQUIRED']);
    await fresh();
    // A name that would add a header is refused.
    expect((await call('/api/email', json('PUT', { ...smtp, fromName: 'A\r\nBcc: x@y.test' }))).status).toBe(400);
  });
  it('emails an invitation with its link, from the saved sender', async () => {
    const token = await newInvite(adult);
    sent.length = 0;
    const r = await call(
      `/api/members/${adult.memberId}/invite/email`,
      json('POST', { token, email: 'ash@example.test' }),
    );
    expect(r.status).toBe(200);
    expect(sent).toHaveLength(1);
    const { settings, mail } = sent[0]!;
    expect(settings.password).toBe(smtp.password);
    expect(mail['to']).toBe('ash@example.test');
    expect(mail['from']).toEqual({ name: smtp.fromName, address: smtp.fromAddress });
    expect(mail['subject']).toBe('Olive invited you to Test on Loosely Planned');
    expect(mail['text']).toContain(`http://localhost:8080/join#${token}`);
    expect(mail['html']).toContain(`http://localhost:8080/join#${token}`);
    expect((await run(owner, 'audit.list')).some((l: { event: string }) => l.event === 'member.invite_emailed')).toBe(
      true,
    );
  });
  it('sends only the newest invitation, and only for the person it is for', async () => {
    const old = await newInvite(adult);
    await newInvite(adult);
    const other = await newInvite(teen);
    for (const [id, token] of [
      [adult.memberId, old],
      [adult.memberId, other],
      [adult.memberId, 'lpi_madeup'],
    ] as const) {
      const r = await call(`/api/members/${id}/invite/email`, json('POST', { token, email: 'ash@example.test' }));
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([400, 'INVITE_INVALID']);
    }
  });
  it('says what to check when the mail server refuses, and never repeats its reply', async () => {
    const token = await newInvite(adult);
    fail = Object.assign(new Error('535 5.7.8 <ash@example.test> credentials rejected'), {
      code: 'EAUTH',
      responseCode: 535,
    });
    try {
      const r = await call(
        `/api/members/${adult.memberId}/invite/email`,
        json('POST', { token, email: 'ash@example.test' }),
      );
      const body = (await r.json()) as { code: string; error: string };
      expect([r.status, body.code]).toEqual([502, 'EMAIL_FAILED']);
      expect(body.error).toMatch(/username and password/);
      expect(body.error).not.toContain('ash@example.test');
    } finally {
      fail = null;
    }
  });
  it('sends a test email, and is the Owner’s alone', async () => {
    sent.length = 0;
    expect((await call('/api/email/test', json('POST', { email: 'olive@example.test' }))).status).toBe(200);
    expect(sent[0]!.mail['subject']).toBe('Loosely Planned can send email');
    const { emailInvite } = await import('../auth/service.ts');
    await expect(emailInvite(adult, teen.memberId, 'lpi_x', 'tam@example.test')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('escapes names in the HTML', () => {
    const e = inviteEmail({
      to: '<b>Ash</b>',
      from: 'Olive & co',
      household: 'Test',
      url: 'https://lp.example.test/join#lpi_x',
      expires: 'Friday',
      replacesSignIn: false,
    });
    expect(e.html).toContain('&lt;b&gt;Ash&lt;/b&gt;');
    expect(e.html).toContain('Olive &amp; co');
    expect(e.html).not.toContain('<b>Ash');
  });
  it('removes the settings', async () => {
    await fresh();
    expect((await call('/api/email', { method: 'DELETE' })).status).toBe(200);
    expect(await (await call('/api/email')).json()).toEqual({ configured: false });
  });
});

describe('OAuth and MCP', () => {
  it('refuses tampered requests, and ends a connection whose code or token is used twice', async () => {
    const one = await connect(['tasks:write']);
    expect((await one.exchange({ code_verifier: 'a'.repeat(43) })).status).toBe(400);
    const tokens = (await (await one.exchange()).json()) as { access_token: string; refresh_token: string };
    const refresh = () =>
      form('/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: one.request.client_id,
      });
    const second = (await (await refresh()).json()) as { access_token: string };
    expect(second.access_token).toBeTruthy();
    expect((await refresh()).status).toBe(400);
    const dead = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${second.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    expect(dead.status).toBe(401);
    expect(dead.headers.get('www-authenticate')).toContain('resource_metadata');
    for (const uri of ['http://evil.test/cb', 'javascript:alert(1)', 'https://x.test/#f'])
      expect(
        (
          await fetch(`${base}/oauth/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ redirect_uris: [uri] }),
          })
        ).status,
      ).toBe(400);
    const elsewhere = await call('/api/oauth/approve', {
      method: 'POST',
      body: JSON.stringify({
        request: { ...one.request, redirect_uri: 'https://evil.test/cb' },
        scopes: ['tasks:read'],
        agentName: 'A',
      }),
    });
    expect(elsewhere.status).toBe(400);
  });
  it('serves a real MCP client every open action as a tool, and nothing else', async () => {
    const { access_token } = (await (await (await connect(SCOPES)).exchange()).json()) as { access_token: string };
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${access_token}` } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(openActions.map(([n]) => toolName(n)).sort());
    expect(tools.every((t) => /^[a-z_]{1,64}$/.test(t.name) && t.annotations?.readOnlyHint !== undefined)).toBe(true);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(['draft_date_messages']);
    const prompt = await client.getPrompt({ name: 'draft_date_messages' });
    expect(JSON.stringify(prompt.messages)).toMatch(/needsDraft.*dates_draft_message/);
    const made = await client.callTool({ name: 'tasks_create', arguments: { title: 'From an agent' } });
    expect(made.isError).toBeFalsy();
    const bad = await client.callTool({
      name: 'tasks_create',
      arguments: { title: "x'); drop table tasks;--", categoryId: 'nope' },
    });
    expect(bad.isError).toBe(true);
    await client.close();
    // One request is one message, so the limit on requests is a limit on calls.
    const several = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify([1, 2].map((n) => ({ jsonrpc: '2.0', id: n, method: 'tools/list' }))),
    });
    expect(several.status).toBe(400);
    expect(await several.json()).toMatchObject({ error: { code: -32600 } });
    expect(
      (await run(owner, 'agents.activity')).some(
        (x: { action: string; agentName: string; clientName: string }) =>
          x.action === 'tasks.create' && x.agentName === 'Atlas' && x.clientName === 'Claude',
      ),
    ).toBe(true);
  });
  it('keeps app-only exactly to what the requirements list', () => {
    const closed = Object.entries(actions)
      .filter(([, a]) => a.mcp === 'app_only')
      .map(([n]) => n);
    expect(
      closed.every((n) =>
        /^(ids|settings|members|agents|approvals|audit|account)\.|^notifications\.((un)?subscribe|subscribed)$|^health\.list_weigh_ins$|^journal\.(start|set_open|confirm_day|undo_note|delete_topic)$/.test(
          n,
        ),
      ),
    ).toBe(true);
  });
  it('holds a client to the areas it was given, in every cross-area answer too', async () => {
    await run(owner, 'contacts.create', { displayName: 'Scopecheck Contact' });
    await run(owner, 'tasks.create', { title: 'Scopecheck task', dueOn: '2026-12-20' });
    const reader = await agentFor(owner, ['tasks:read']);
    expect((await run(reader, 'search.all', { search: 'Scopecheck' })).map((r: { type: string }) => r.type)).toEqual([
      'task',
    ]);
    for (const [a, i] of [
      ['tasks.create', { title: 'x' }],
      ['contacts.list', {}],
      ['trips.list', {}],
      ['contacts.create', { displayName: 'x' }],
    ] as const)
      await expect(run(reader, a, i), a).rejects.toMatchObject({ status: 403 });
    const home = await run(await agentFor(owner, ['trips:read']), 'home.get');
    expect([home.tasks, home.dates, home.needsAttention]).toEqual([[], [], []]);
    const reads = await agentFor(owner, ['shared_contacts:read']);
    await expect(run(reads, 'contacts.create', { displayName: 'x' })).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      run(await agentFor(owner, ['family:read']), 'family.update_profile', { id: owner.memberId, phone: '1' }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('tokens for MCP clients that can’t use OAuth', () => {
  /** Someone who confirmed it is them a moment ago. */
  const here = new Map<string, Ctx>();
  beforeAll(async () => {
    for (const who of [adult, teen, kid]) here.set(who.memberId, await signedIn(who));
  });
  const justConfirmed = (who: Ctx): Ctx => {
    const at = here.get(who.memberId) ?? who;
    return { ...at, session: { id: at.session!.id, reauthenticatedAt: new Date() } };
  };
  const mcp = async (bearer: string) => {
    const client = new Client({ name: 'token-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      }),
    );
    return client;
  };
  const post = (bearer: string) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  const make = (who: Ctx, scopes: string[], days = 30) =>
    run(who, 'agents.create_token', { clientName: 'Claude Code', agentName: 'Atlas', scopes, days });

  it('makes a token shown once, which a real client uses within its areas until its access changes', async () => {
    const made = await make(owner, ['tasks:read']);
    expect(made.token).toMatch(/^lppat_[\w-]{43}$/);
    expect(new Date(made.expiresAt).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const listed = await run(owner, 'agents.clients');
    expect(listed.find((c: { id: string }) => c.id === made.id)).toMatchObject({
      kind: 'token',
      clientName: 'Claude Code',
      scopes: ['tasks:read'],
    });
    expect(JSON.stringify(listed)).not.toContain(made.token);
    const stored = await withAuth(() =>
      db().selectFrom('oauthTokens').select(['tokenHash', 'kind']).where('mcpClientId', '=', made.id).execute(),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]!.kind).toBe('personal');
    expect(stored[0]!.tokenHash).not.toContain(made.token.slice(6));

    const client = await mcp(made.token);
    expect((await client.callTool({ name: 'tasks_list', arguments: {} })).isError).toBeFalsy();
    expect((await client.callTool({ name: 'tasks_create', arguments: { title: 'Not yet' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'contacts_list', arguments: {} })).isError).toBe(true);
    // More access takes a fresh confirmation; the same client follows it on its next call, without connecting again.
    await expect(
      run({ ...owner, session: { ...owner.session!, reauthenticatedAt: null } } as Ctx, 'agents.set_client_access', {
        id: made.id,
        scopes: ['tasks:write'],
      }),
    ).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
    await run(justConfirmed(owner), 'agents.set_client_access', { id: made.id, scopes: ['tasks:write'] });
    expect((await client.callTool({ name: 'tasks_create', arguments: { title: 'By token' } })).isError).toBeFalsy();
    await client.close();
    expect(
      (await run(owner, 'agents.activity')).some(
        (x: { action: string; clientName: string }) => x.action === 'tasks.create' && x.clientName === 'Claude Code',
      ),
    ).toBe(true);
    // A token is never a refresh token.
    const refreshed = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: made.token, client_id: made.id }),
    });
    expect(refreshed.status).toBe(400);
    await run(owner, 'agents.disconnect', { id: made.id });
    expect((await post(made.token)).status).toBe(401);
  });
  /** A file as the body, sent in two parts with `between` in between. Answers the status and what it says. */
  const sendFile = (bearer: string, query: string, parts: [Buffer, Buffer], between?: () => Promise<unknown>) =>
    new Promise<[number, { id?: string; code?: string }]>((done, fail) => {
      const req = request(`${base}/mcp/files?${query}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/octet-stream',
          'content-length': parts[0].length + parts[1].length,
        },
      });
      req.on('error', fail);
      req.on('response', (res) => {
        void json(res).then((said) => done([res.statusCode!, said as { id?: string; code?: string }]), fail);
      });
      req.write(parts[0]);
      void Promise.resolve(between?.()).then(() => req.end(parts[1]), fail);
    });
  it('takes a file larger than a tool call carries, under the rules of documents_upload', async () => {
    const made = await make(owner, ['documents:write']),
      headers = { authorization: `Bearer ${made.token}` },
      half = randomBytes(8_000_000);
    expect(await (await fetch(`${base}/mcp/files`, { headers })).json()).toEqual({ maxMb: config().MAX_UPLOAD_MB });
    const folder = await run(owner, 'documents.create_folder', { name: 'Films' });
    const [status, { id }] = await sendFile(
      made.token,
      `name=${encodeURIComponent('A & b+é.mov')}&folderId=${folder.id}`,
      [half, half],
    );
    expect(status).toBe(200);
    expect((await run(owner, 'documents.list', {})).files.find((f: { id: string }) => f.id === id)).toMatchObject({
      name: 'A & b+é.mov',
      folderId: folder.id,
      sizeBytes: 16_000_000,
    });
    expect((await run(owner, 'agents.activity'))[0]).toMatchObject({ action: 'documents.upload', outcome: 'done' });
    const back = Buffer.from(await (await call(`/api/files/${id}`)).arrayBuffer());
    expect(back.equals(Buffer.concat([half, half]))).toBe(true);

    const small: [Buffer, Buffer] = [Buffer.from('%PDF'), Buffer.from('-1.7')];
    for (const [query, want] of [
      ['', 400],
      ['name=x.pdf&kind=id', 400],
      ['name=x.pdf&folderId=nope', 400],
      [`name=x.pdf&folderId=${crypto.randomUUID()}`, 404],
    ] as const)
      expect((await sendFile(made.token, query, small))[0], query).toBe(want);
    const over = Buffer.alloc((config().MAX_UPLOAD_MB * 1024 * 1024) / 2 + 1);
    expect(await sendFile(made.token, 'name=x.mov', [over, over])).toMatchObject([413, { code: 'FILE_TOO_LARGE' }]);
    await run(justConfirmed(owner), 'agents.set_client_access', { id: made.id, scopes: ['documents:read'] });
    expect(await sendFile(made.token, 'name=x.pdf', small)).toMatchObject([403, { code: 'FORBIDDEN' }]);
    expect((await run(owner, 'agents.activity'))[0]).toMatchObject({ action: 'documents.upload', outcome: 'refused' });
    // The web app's cookie is no way in here.
    const cookie = { cookie: `lp_session=${sessionCookie(token)}`, 'x-csrf-token': csrf };
    expect((await fetch(`${base}/mcp/files?name=x.pdf`, { method: 'POST', headers: cookie, body: 'x' })).status).toBe(
      401,
    );
  });
  it('keeps no file whose token ended while it was sent, and gives its turn back', async () => {
    const made = await Promise.all([1, 2, 3].map(() => make(owner, ['documents:write'])));
    const ended = await Promise.all(
      made.map((m, i) =>
        sendFile(m.token, `name=late${i}.pdf`, [Buffer.from('%PDF'), Buffer.from('-1.7')], async () => {
          await run(owner, 'agents.disconnect', { id: m.id });
          await new Promise((r) => setTimeout(r, 1100));
        }),
      ),
    );
    expect(ended.map(([status]) => status)).toEqual([401, 401, 401]);
    const { files } = await run(owner, 'documents.list', {});
    expect(files.filter((f: { name: string }) => f.name.startsWith('late'))).toEqual([]);
    // All three turns of this person were taken.
    const next = await make(owner, ['documents:write']);
    expect((await sendFile(next.token, 'name=next.pdf', [Buffer.from('%PDF'), Buffer.from('-1.7')]))[0]).toBe(200);
  });
  it('lets anyone narrow a client at once, and only its own person widen it', async () => {
    const ash = justConfirmed(adult),
      made = await make(ash, ['tasks:write', 'trips:read']);
    await expect(
      run(justConfirmed(owner), 'agents.set_client_access', { id: made.id, scopes: ['tasks:write', 'trips:write'] }),
    ).rejects.toMatchObject({ status: 403 });
    const notConfirmed = (who: Ctx): Ctx => ({
      ...who,
      session: { id: justConfirmed(who).session!.id, reauthenticatedAt: null },
    });
    await run(notConfirmed(adult), 'agents.set_client_access', { id: made.id, scopes: ['tasks:read'] });
    await run(notConfirmed(owner), 'agents.set_client_access', { id: made.id, scopes: ['tasks:read'] });
    expect((await run(owner, 'agents.clients')).find((c: { id: string }) => c.id === made.id).scopes).toEqual([
      'tasks:read',
    ]);
    // Another person's client is not theirs to see.
    await expect(
      run(justConfirmed(teen), 'agents.set_client_access', { id: made.id, scopes: ['tasks:read'] }),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('ends with its expiry, and its connection with it', async () => {
    const made = await make(owner, ['tasks:read']);
    expect((await post(made.token)).status).toBe(200);
    const past = new Date(Date.now() - 1000);
    await withAuth(async () => {
      await db().updateTable('oauthTokens').set({ expiresAt: past }).where('mcpClientId', '=', made.id).execute();
      await db().updateTable('mcpClients').set({ expiresAt: past }).where('id', '=', made.id).execute();
    });
    expect((await post(made.token)).status).toBe(401);
    expect((await run(owner, 'agents.clients')).some((c: { id: string }) => c.id === made.id)).toBe(false);
  });
});

describe('the MCP blocklist', () => {
  const secrets: Record<string, { type: string; number: string; fields: Record<string, unknown> }> = {
    passport: {
      type: 'passport',
      number: 'PASSNUM-7788',
      fields: {
        placeOfBirth: 'BIRTHPLACE-XQ',
        surname: 'SURNAME-XQ',
        authority: 'AUTHORITY-XQ',
        nationality: 'NATION-XQ',
      },
    },
    license: { type: 'drivers_license', number: 'LICENSE-4455', fields: { class: 'CLASS-XQ', state: 'STATE-XQ' } },
    globalEntry: { type: 'global_entry', number: 'KTN-3322', fields: {} },
    stateId: { type: 'state_id', number: 'STATEID-9911', fields: { state: 'STATE2-XQ' } },
    ssn: { type: 'social_security', number: '123-45-6789', fields: { nameOnCard: 'CARDNAME-XQ' } },
  };
  let answers = '',
    agent: Ctx,
    scan: string,
    ids: Record<string, string>;
  beforeAll(async () => {
    ids = {};
    for (const [k, v] of Object.entries(secrets))
      ids[k] = (await run(owner, 'ids.create', { memberId: adult.memberId, ...v, expiresOn: '2027-01-15' })).id;
    const { addDocument } = await import('../actions/library.ts'),
      file = await prepareUpload(owner, Buffer.from('%PDF-1.7 SCANBYTES-XQ'));
    scan = (
      await as(owner, () =>
        addDocument(
          owner,
          {
            name: 'SCAN-XQ',
            kind: 'id',
            identityDocumentId: ids['ssn'],
          },
          file,
        ),
      )
    ).id;
    agent = await agentFor(owner);
    const reads: [string, unknown][] = [
      ['family.get', { id: adult.memberId }],
      ['family.list_ids', {}],
      ['family.list', {}],
      ['home.get', {}],
      ['calendar.list', { from: '2027-01-01', to: '2027-02-01' }],
      ['documents.folder', {}],
      ['documents.search', { search: 'XQ' }],
      ['search.all', { search: 'XQ' }],
      ['search.all', { search: '6789' }],
    ];
    for (const [a, i] of reads) answers += JSON.stringify(await run(agent, a, i));
    // Ids are random, and four digits in a row turn up in one now and then.
    answers = answers.replace(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g, 'id');
  });
  for (const [what, value] of Object.entries({
    'passport number': 'PASSNUM',
    'passport last four': '7788',
    'birth place': 'BIRTHPLACE',
    'passport surname': 'SURNAME-XQ',
    'issuing authority': 'AUTHORITY',
    nationality: 'NATION',
    'license number': 'LICENSE-',
    'license last four': '4455',
    'license class': 'CLASS-XQ',
    'license state': 'STATE-XQ',
    'Known Traveler Number': 'KTN',
    'state ID number': 'STATEID',
    'Social Security number': '123-45',
    'Social Security last four': '6789',
    'name on the Social Security card': 'CARDNAME',
    'scan name': 'SCAN-XQ',
  }))
    it(`never shows an agent the ${what}`, () => expect(answers).not.toContain(value));
  it('still shows type, holder and expiry, and only that a Social Security record exists', async () => {
    const list = await run(agent, 'family.list_ids', { memberId: adult.memberId });
    expect(list.find((i: { type: string }) => i.type === 'passport')).toEqual({
      id: ids['passport'],
      type: 'passport',
      label: 'Passport',
      memberId: adult.memberId,
      holder: 'Ash',
      expiresOn: '2027-01-15',
    });
    expect(list.find((i: { type: string }) => i.type === 'social_security')).toEqual({
      type: 'social_security',
      label: 'Social Security',
      memberId: adult.memberId,
      holder: 'Ash',
    });
  });
  it('refuses, and logs, every way to ask for more', async () => {
    for (const [a, i, status = 403] of [
      ['ids.reveal', { id: ids['passport'] }],
      ['ids.get', { id: ids['ssn'] }],
      ['ids.update', { id: ids['ssn'], number: '1' }],
      // To an agent a scan isn't there at all.
      ['documents.download', { id: scan }, 404],
      ['documents.delete', { id: scan }, 404],
      ['settings.get', {}],
      ['agents.disconnect', { id: scan }],
      ['family.create_renewal_task', { id: ids['ssn'] }],
    ] as const) {
      await expect(
        run({ ...agent, approved: { memberId: owner.memberId, reason: '' }, session: owner.session! }, a, i),
        a,
      ).rejects.toMatchObject({ status });
      expect((await run(owner, 'agents.activity'))[0]).toMatchObject({
        action: a,
        outcome: status === 403 ? 'refused' : 'failed',
      });
    }
    await expect(
      run({ ...agent, approved: { memberId: owner.memberId, reason: '' } }, 'documents.upload', {
        name: 'x',
        contentBase64: 'eA==',
        kind: 'id',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('covers every sealed or secret column by name', async () => {
    const c = ownerClient();
    await c.connect();
    const { rows } = await c.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = 'public' and table_name in ('identity_documents','documents','contacts','push_subscriptions','health_device_connections','autos') and (column_name like '%sealed' or column_name like '%last4' or column_name like '%\\_key')`,
    );
    await c.end();
    const camel = (s: string) => s.replace(/_(\w)/g, (_, x: string) => x.toUpperCase());
    for (const { column_name } of rows) expect(MCP_BLOCKED_KEYS.has(camel(column_name)), column_name).toBe(true);
  });
});

describe('approvals', () => {
  it('ask the person before a delete, and expire after a day', async () => {
    const agent = await agentFor(owner);
    const t = await run(owner, 'tasks.create', { title: 'Keep me' });
    const asked = await run(agent, 'tasks.delete', t);
    await expect(decideApproval(adult, asked.approvalId, true)).rejects.toMatchObject({ status: 404 });
    await decideApproval(owner, asked.approvalId, false);
    expect((await run(owner, 'tasks.get', t)).title).toBe('Keep me');
    const c = await run(owner, 'contacts.create', { displayName: 'Old friend' });
    const late = await run(agent, 'contacts.delete', { id: c.id });
    expect(late.status).toBe('pending_approval');
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .updateTable('approvals')
        .set({ expiresAt: new Date(0) })
        .where('id', '=', late.approvalId)
        .execute(),
    );
    expect(await expireApprovals(owner.householdId)).toBe(1);
    await expect(decideApproval(owner, late.approvalId, true)).rejects.toMatchObject({ status: 409 });
  });
  it('don’t outlive the connection that asked', async () => {
    const agent = await agentFor(owner),
      t = await run(owner, 'tasks.create', { title: 'Still here' });
    const asked = await run(agent, 'tasks.delete', t);
    await run(owner, 'agents.disconnect', { id: agent.agent!.clientId });
    await expect(decideApproval(owner, asked.approvalId, true)).rejects.toMatchObject({ status: 409 });
    expect((await run(owner, 'tasks.get', t)).title).toBe('Still here');
  });
});

describe('the daily round', () => {
  it('makes each card task and nudge once a year, and closes what nobody did', async () => {
    const { id } = await run(owner, 'contacts.create', { displayName: 'Gran', tags: ['family'] });
    await run(owner, 'contacts.add_date', {
      contactId: id,
      kind: 'birthday',
      month: 2,
      day: 29,
      year: 1940,
      taskTitle: 'Send Gran a card',
      taskLeadDays: 10,
    });
    const cards = async () => (await run(owner, 'contacts.get', { id })).tasks;
    for (const day of ['2027-02-17', '2027-02-18', '2027-02-18', '2027-02-19'])
      await dailyRound(owner.householdId, day);
    expect(await cards()).toMatchObject([{ title: 'Send Gran a card', dueOn: '2027-02-28', completedAt: null }]);
    await dailyRound(owner.householdId, '2027-02-28');
    await dailyRound(owner.householdId, '2027-02-28');
    expect(
      (await run(owner, 'notifications.list')).notifications.filter(
        (n: { title: string }) => n.title === 'Today is Gran’s birthday',
      ),
    ).toHaveLength(1);
    await dailyRound(owner.householdId, '2027-03-03');
    expect((await cards())[0].completedAt).not.toBeNull();
    expect(
      (await run(owner, 'calendar.list', { from: '2027-02-01', to: '2028-03-01' })).items
        .filter((i: { title: string }) => i.title.startsWith('Gran'))
        .map((i: { on: string }) => i.on),
    ).toEqual(['2027-02-28', '2028-02-29']);
  });
  it('says whose each dated thing is, so the calendar can give each person a row', async () => {
    await run(owner, 'tasks.create', { title: 'Whose is it', dueOn: '2029-05-01', assigneeId: adult.memberId });
    await run(owner, 'trips.create', { name: 'Whose trip', startDate: '2029-05-01', endDate: '2029-05-02' });
    const { items } = await run(owner, 'calendar.list', { from: '2029-05-01', to: '2029-05-02' });
    expect(items.map((i: { title: string; memberId: string | null }) => [i.title, i.memberId])).toEqual([
      ['Whose is it', adult.memberId],
      ['Whose trip', null],
    ]);
  });
});

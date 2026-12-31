import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { config } from '../core/config.ts';
import {
  acceptInvite,
  csrfToken,
  ctxForSession,
  invite,
  loadCtx,
  sessionCookie,
  setup,
  setupCode,
} from '../auth/service.ts';
import type { Ctx } from '../core/context.ts';
import { ensureFolder } from '../services/folders.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { ownerClient } from '../db/migrate.ts';
import { agentCtx } from '../services/approvals.ts';
import { SCOPES } from '../mcp/oauth.ts';
import type { Role } from '@lp/shared';

export const PASSWORD = 'correct horse battery staple';
/** Empty every table and the file folders, then set up a household with its Owner. */
export async function freshHousehold(): Promise<{ owner: Ctx; token: string; csrf: string }> {
  const c = ownerClient();
  await c.connect();
  const { rows } = await c.query<{ t: string }>(
    `select string_agg(format('%I', tablename), ', ') as t from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`,
  );
  await c.query(`truncate ${rows[0]!.t} cascade`);
  await c.end();
  for (const dir of [config().FILES_PATH, config().BACKUPS_PATH]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  }
  const { token: raw } = await setup({
    code: setupCode(),
    household: 'Test',
    timeZone: 'America/New_York',
    name: 'Olive',
    username: 'olive',
    password: PASSWORD,
  });
  // What the browser holds: the token sealed into the session cookie.
  const token = sessionCookie(raw),
    owner = (await ctxForSession(token))!.ctx;
  return { owner, token, csrf: csrfToken(owner.session!.id) };
}
export async function addMember(owner: Ctx, name: string, role: Exclude<Role, 'owner'>): Promise<Ctx> {
  // As members.create makes them: with their folder in Health.
  const { id } = await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
    const m = await db().insertInto('members').values({ name, role }).returning('id').executeTakeFirstOrThrow();
    await ensureFolder({ type: 'health', id: m.id });
    return m;
  });
  return (await withAuth(() => loadCtx(id)))!;
}
/** The same person, signed in on a device of their own. */
export async function signedIn(who: Ctx): Promise<Ctx> {
  const { id } = await withAuth(() =>
    db()
      .insertInto('sessions')
      .values({
        memberId: who.memberId,
        tokenHash: randomUUID(),
        method: 'password',
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return { ...who, session: { id, reauthenticatedAt: new Date() } };
}
/** An invitation to join, or to replace how they sign in: the token its link holds. */
export const inviteToken = async (owner: Ctx, who: Ctx, replace = false): Promise<string> =>
  (await invite(owner, who.memberId, replace)).url.split('#')[1]!;
/** Someone who joined by invitation, and signs in with their first name in small letters and PASSWORD. */
export async function joined(owner: Ctx, name: string, role: 'adult' | 'teen') {
  const token = await inviteToken(owner, await addMember(owner, name, role));
  const session = await acceptInvite({ token, username: name.toLowerCase(), password: PASSWORD }),
    cookie = sessionCookie(session.token);
  return { who: (await ctxForSession(cookie))!.ctx, session, cookie };
}
/** A passkey nothing can answer for: it stands in for a second factor. */
export const addPasskey = (who: Ctx, credentialId: string): Promise<unknown> =>
  withAuth(() =>
    db()
      .insertInto('passkeys')
      .values({ memberId: who.memberId, credentialId, publicKey: Buffer.from('x'), label: 'Test' })
      .onConflict((oc) => oc.doNothing())
      .execute(),
  );
export const as = <T>(ctx: Ctx, fn: () => Promise<T>): Promise<T> =>
  withScope(
    { kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId, agentScopes: ctx.agent?.scopes },
    fn,
  );
/** That person's agent, on a client given these areas. */
export async function agentFor(who: Ctx, scopes = SCOPES): Promise<Ctx> {
  const id = await withAuth(async () => {
    const a = await db()
      .insertInto('agents')
      .values({ householdId: who.householdId, memberId: who.memberId, name: `Agent ${who.memberName}` })
      .onConflict((oc) => oc.column('memberId').doUpdateSet({ enabled: true }))
      .returning('id')
      .executeTakeFirstOrThrow();
    const o = await db()
      .insertInto('oauthClients')
      .values({ name: 'Test', redirectUris: ['https://x.test'] })
      .returning('id')
      .executeTakeFirstOrThrow();
    return (
      await db()
        .insertInto('mcpClients')
        .values({ householdId: who.householdId, agentId: a.id, oauthClientId: o.id, clientName: 'Test', scopes })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  return (await agentCtx(id))!;
}

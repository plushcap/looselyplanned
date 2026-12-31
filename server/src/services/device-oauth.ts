import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError, conflict, invalid } from '../core/errors.ts';
import { db } from '../db/db.ts';
import { audit } from './audit.ts';
import { mayConnect, NeedsReconnect, system, type device } from './devices.ts';

/**
 * A tracker connected through OAuth: the Owner saves one app registration for the household, and each person signs in
 * at the service and comes back with a code. How the service is asked for tokens, and what its refusals look like, is
 * its own (whoop.ts, withings.ts).
 */
export interface App {
  clientId: string;
  clientSecret: string;
}
export interface Tokens {
  accessToken: string;
  /** Null where the service gave none: on a refresh, the old one still works. */
  refreshToken: string | null;
  expiresInSeconds: number;
  /** Whose account it is, where the service says so with the tokens. */
  userId?: string | null;
}
interface Spec {
  provider: 'whoop' | 'withings';
  name: string;
  tracker: ReturnType<typeof device>;
  /** Where the person signs in, and what is asked for. */
  authorize: string;
  scope: string;
  /** Asks for tokens, once. A refusal is an AppError with status 409, and anything else that fails is worth another try. */
  tokens: (app: App, params: Record<string, string>) => Promise<Tokens>;
  /** Whose account it is, for a service that has to be asked. */
  whoIs?: (accessToken: string) => Promise<string | null>;
}
/** Each state works once, for this long, for the person it was given to. */
const STATE_MS = 600_000;

export function oauthDevice({ provider, name, tracker, authorize, scope, tokens, whoIs }: Spec) {
  const code = (what: string) => `${provider.toUpperCase()}_${what}`,
    setting = `${provider}_app`,
    appContext = `system_settings:${setting}`,
    redirectUri = (): string => new URL(`/api/${provider}/callback`, config().APP_URL).href,
    states = new Map<string, { memberId: string; expires: number }>();

  // ── App registration ──
  async function readApp(): Promise<App | null> {
    const row = await db().selectFrom('systemSettings').select('value').where('key', '=', setting).executeTakeFirst();
    return row
      ? (JSON.parse(openSealed((row.value as { sealed: string }).sealed, appContext).toString()) as App)
      : null;
  }
  const saveApp = (ctx: Ctx, input: { clientId: string; clientSecret?: string | undefined }): Promise<void> =>
    system(ctx.householdId, async () => {
      const clientSecret = input.clientSecret || (await readApp())?.clientSecret;
      if (!clientSecret) throw invalid(`Enter the client secret from the ${name} app.`);
      const value = JSON.stringify({
        sealed: seal(JSON.stringify({ clientId: input.clientId, clientSecret }), appContext),
      });
      await db()
        .insertInto('systemSettings')
        .values({ key: setting, value })
        .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
        .execute();
      await audit(`${provider}.app_saved`, ctx);
    });
  /** The Owner's view of the registration: never the secret. */
  const appStatus = (householdId: string) =>
    system(householdId, async () => {
      const app = await readApp();
      const people = await db()
        .selectFrom('healthDeviceConnections as c')
        .innerJoin('members as m', 'm.id', 'c.memberId')
        .select(['m.name', 'c.status', 'c.lastSyncedAt'])
        .where('c.provider', '=', provider)
        .orderBy('m.name')
        .execute();
      return { configured: !!app, clientId: app?.clientId ?? null, redirectUri: redirectUri(), people };
    });
  async function requireApp(ctx: Ctx): Promise<App> {
    const app = await system(ctx.householdId, readApp);
    if (!app) throw conflict(`The Owner hasn’t set up ${name} yet.`, code('NOT_SET_UP'));
    return app;
  }

  // ── A person's connection ──
  const myStatus = (ctx: Ctx) =>
    system(ctx.householdId, async () => ({ configured: !!(await readApp()), ...(await tracker.status(ctx)) }));

  async function authorizationUrl(ctx: Ctx): Promise<string> {
    mayConnect(ctx, name);
    const app = await requireApp(ctx);
    for (const [k, v] of states) if (v.expires < Date.now()) states.delete(k);
    const state = randomBytes(32).toString('base64url');
    states.set(state, { memberId: ctx.memberId, expires: Date.now() + STATE_MS });
    return `${authorize}?${new URLSearchParams({ client_id: app.clientId, response_type: 'code', redirect_uri: redirectUri(), scope, state })}`;
  }
  const sealTokens = (id: string, t: Tokens, refresh: string) => ({
    accessTokenSealed: seal(t.accessToken, `health_device_connections:${id}:access`),
    refreshTokenSealed: seal(refresh, `health_device_connections:${id}:refresh`),
    tokenExpiresAt: new Date(Date.now() + t.expiresInSeconds * 1000),
  });
  async function finishConnecting(ctx: Ctx, authorizationCode: string, state: string): Promise<void> {
    const known = states.get(state);
    states.delete(state);
    if (!known || known.expires < Date.now() || known.memberId !== ctx.memberId)
      throw invalid('That sign-in took too long or was already used. Connect again.', code('STATE'));
    mayConnect(ctx, name);
    const app = await requireApp(ctx);
    const given = await tokens(app, {
      code: authorizationCode,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
    });
    const refresh = given.refreshToken;
    if (!refresh)
      throw new AppError(
        409,
        code('REFUSED'),
        `${name} didn’t allow lasting access. Connect again and allow every permission.`,
      );
    const externalUserId = whoIs ? await whoIs(given.accessToken) : given.userId;
    if (!externalUserId)
      throw new AppError(502, code('REFUSED'), `${name} didn’t say whose account it is. Connect again.`);
    const mine = () =>
      db()
        .selectFrom('healthDeviceConnections')
        .select(['id', 'externalUserId'])
        .where('memberId', '=', ctx.memberId)
        .where('provider', '=', provider)
        .executeTakeFirst();
    // A read still under way holds the old tokens: it finishes before the new ones are saved, so it can't overwrite them.
    const before = await system(ctx.householdId, mine);
    if (before) await tracker.running.get(before.id);
    const id = await system(ctx.householdId, async () => {
      const other = await db()
        .selectFrom('healthDeviceConnections')
        .select('memberId')
        .where('provider', '=', provider)
        .where('externalUserId', '=', externalUserId)
        .executeTakeFirst();
      if (other && other.memberId !== ctx.memberId)
        throw conflict(`That ${name} account is already connected for someone else here.`, code('TAKEN'));
      const old = await mine(),
        // Connecting again keeps the row, and with it what was already read: unless it's another account.
        keep = old?.externalUserId === externalUserId ? old : undefined;
      if (old && !keep) await db().deleteFrom('healthDeviceConnections').where('id', '=', old.id).execute();
      // The id is known before the row is written, since the tokens are sealed to it.
      const rowId = keep?.id ?? (await sql<{ id: string }>`select uuidv7() as id`.execute(db())).rows[0]!.id;
      const values = { ...sealTokens(rowId, given, refresh), status: 'active' as const, lastErrorCode: null };
      if (keep) await db().updateTable('healthDeviceConnections').set(values).where('id', '=', keep.id).execute();
      else {
        await db()
          .insertInto('healthDeviceConnections')
          .values({ id: rowId, memberId: ctx.memberId, provider, externalUserId, ...values })
          .execute();
        // A new connection starts private, and what an earlier one left shared would say otherwise.
        await tracker.cover(ctx.memberId, 'only_me');
      }
      await audit(`${provider}.connected`, ctx);
      return rowId;
    });
    // The whole history can take minutes: the person isn't kept waiting for it.
    void tracker.syncConnection(ctx.householdId, id);
  }

  /** The saved access token, or a new one where it has less than `spare` left or `fresh` asks for it. */
  async function accessToken(householdId: string, id: string, fresh = false, spare = 5 * 60_000): Promise<string> {
    const c = await system(householdId, () =>
      db().selectFrom('healthDeviceConnections').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!c) throw new NeedsReconnect('gone');
    if (!fresh && c.tokenExpiresAt!.getTime() - Date.now() > spare)
      return openSealed(c.accessTokenSealed, `health_device_connections:${id}:access`).toString();
    const app = await system(householdId, readApp);
    if (!app) throw new NeedsReconnect('no app');
    const old = openSealed(c.refreshTokenSealed!, `health_device_connections:${id}:refresh`).toString();
    let t: Tokens;
    try {
      // A refresh can replace the refresh token too: the new pair is saved before it is used.
      t = await tokens(app, { refresh_token: old, grant_type: 'refresh_token' });
    } catch (error) {
      if (error instanceof AppError && error.status === 409) throw new NeedsReconnect('refresh refused');
      throw error;
    }
    await system(householdId, () =>
      db()
        .updateTable('healthDeviceConnections')
        .set(sealTokens(id, t, t.refreshToken ?? old))
        .where('id', '=', id)
        .execute(),
    );
    return t.accessToken;
  }
  /** The access token for one read, asked for once, and again only where `fresh` says the service stopped taking it. */
  function tokenFor(householdId: string, id: string): Token {
    let current: string | undefined;
    return async (fresh = false) => (current = !fresh && current ? current : await accessToken(householdId, id, fresh));
  }
  return { saveApp, appStatus, myStatus, authorizationUrl, finishConnecting, accessToken, tokenFor };
}
export type Token = (fresh?: boolean) => Promise<string>;

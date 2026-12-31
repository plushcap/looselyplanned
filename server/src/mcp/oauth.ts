import { createHash } from 'node:crypto';
import { z } from 'zod';
import { config, mcpUrl } from '../core/config.ts';
import { SCOPE_AREAS, type Ctx } from '../core/context.ts';
import { stillSignedIn } from '../auth/service.ts';
import { hashToken, newToken, sameText } from '../core/crypto.ts';
import { AppError, conflict, forbidden, invalid } from '../core/errors.ts';
import { db, withAuth } from '../db/db.ts';
import { audit } from '../services/audit.ts';

/**
 * OAuth 2.1 for agents: public clients, PKCE S256, opaque tokens kept as keyed hashes. A
 * connection is one person's agent on one client, and ends on its own.
 */
export const SCOPES = SCOPE_AREAS.flatMap((a) => [`${a}:read`, `${a}:write`]);
const ACCESS_MS = 3_600_000,
  REFRESH_MS = 90 * 86_400_000,
  CODE_MS = 60_000;
export class OAuthProblem extends AppError {
  constructor(code: string, message: string, status = 400) {
    super(status, code, message);
  }
}
const isRedirect = (value: string): boolean => {
  try {
    const u = new URL(value);
    if (u.hash || u.username || u.password) return false;
    return (
      u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    );
  } catch {
    return false;
  }
};
const registration = z.object({
  redirect_uris: z.array(z.string().max(500)).min(1).max(10),
  client_name: z.string().max(100).default('Unnamed client'),
  token_endpoint_auth_method: z.string().optional(),
});
export async function registerClient(raw: unknown) {
  const body = registration.safeParse(raw);
  if (!body.success || !body.data.redirect_uris.every(isRedirect))
    throw new OAuthProblem('invalid_redirect_uri', 'Redirect addresses must be https, or http on this computer.');
  // Control and direction-changing characters could disguise the name on the consent page.
  const clientName =
    body.data.client_name
      .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')
      .trim()
      .slice(0, 60) || 'Unnamed client';
  const row = await withAuth(() =>
    db()
      .insertInto('oauthClients')
      .values({ name: clientName, redirectUris: body.data.redirect_uris })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return {
    client_id: row.id,
    client_name: clientName,
    redirect_uris: body.data.redirect_uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
}

export const authorizeParams = z.object({
  client_id: z.uuid(),
  redirect_uri: z.string().max(500),
  response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(2000).optional(),
  scope: z.string().max(1000).optional(),
  resource: z.string().max(500).optional(),
});
export type AuthorizeParams = z.infer<typeof authorizeParams>;
/** A loopback redirect may use any port (RFC 8252); anything else must match exactly. */
const redirectMatches = (registered: string, asked: string): boolean => {
  if (registered === asked) return true;
  if (!isRedirect(asked)) return false;
  const r = new URL(registered),
    a = new URL(asked);
  return (
    r.protocol === 'http:' &&
    a.protocol === 'http:' &&
    r.hostname === a.hostname &&
    r.pathname === a.pathname &&
    r.search === a.search
  );
};
async function checkRequest(p: AuthorizeParams): Promise<{ name: string }> {
  const client = await withAuth(() =>
    db().selectFrom('oauthClients').select(['name', 'redirectUris']).where('id', '=', p.client_id).executeTakeFirst(),
  );
  // Never redirect to an address that isn't registered: the answer stays on this page.
  if (!client || !client.redirectUris.some((r) => redirectMatches(r, p.redirect_uri)))
    throw invalid('This connection request isn’t valid. Start again from the app you are connecting.', 'OAUTH_CLIENT');
  if (
    p.resource &&
    (!URL.canParse(p.resource) || new URL(p.resource).href.replace(/\/$/, '') !== mcpUrl().replace(/\/$/, ''))
  )
    throw invalid('This connection request is for another server.', 'OAUTH_RESOURCE');
  return client;
}
/** What the consent page shows. */
export async function describeRequest(ctx: Ctx, p: AuthorizeParams) {
  const client = await checkRequest(p);
  if (ctx.role === 'kid' || ctx.access.agent === 'none') throw forbidden('Your role can’t have an agent.');
  const agent = await withAuth(() =>
    db().selectFrom('agents').select(['name', 'enabled']).where('memberId', '=', ctx.memberId).executeTakeFirst(),
  );
  const asked = (p.scope ?? '').split(' ').filter((s) => SCOPES.includes(s));
  return {
    clientName: client.name,
    returnsTo: new URL(p.redirect_uri).host,
    agentName: agent?.name ?? null,
    agentEnabled: agent?.enabled ?? true,
    asksAnAdult: ctx.access.agent === 'asks',
    areas: SCOPE_AREAS.filter((a) => ctx.access[a] !== 'none').map((area) => ({
      area,
      mayWrite: ctx.access[area] !== 'view',
      asked:
        !asked.length || asked.includes(`${area}:write`)
          ? ('write' as const)
          : asked.includes(`${area}:read`)
            ? ('read' as const)
            : ('none' as const),
    })),
  };
}
const redirectWith = (p: AuthorizeParams, params: Record<string, string>): string => {
  const u = new URL(p.redirect_uri);
  for (const [k, v] of Object.entries({ ...params, ...(p.state ? { state: p.state } : {}) })) u.searchParams.set(k, v);
  return u.href;
};
export async function approveRequest(
  ctx: Ctx,
  p: AuthorizeParams,
  scopes: string[],
  agentName: string,
): Promise<{ redirectTo: string }> {
  const client = await checkRequest(p);
  if (!scopes.length || scopes.some((s) => !SCOPES.includes(s)))
    throw invalid('Choose at least one thing this client may reach.');
  const code = newToken('lpc');
  await withAuth(async () => {
    const now = await stillSignedIn(ctx);
    if (now.agent || now.role === 'kid' || now.access.agent === 'none')
      throw forbidden('Your role can’t have an agent.');
    const agent = await db()
      .insertInto('agents')
      .values({ householdId: ctx.householdId, memberId: ctx.memberId, name: agentName })
      .onConflict((oc) => oc.column('memberId').doUpdateSet({ name: agentName }))
      .returning(['id', 'enabled'])
      .executeTakeFirstOrThrow();
    if (!agent.enabled) throw conflict('Your agent is turned off. Turn it on in Settings first.');
    const c = await db()
      .insertInto('mcpClients')
      .values({
        householdId: ctx.householdId,
        agentId: agent.id,
        oauthClientId: p.client_id,
        clientName: client.name,
        scopes: [...new Set(scopes)],
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('oauthCodes')
      .values({
        codeHash: hashToken(code),
        mcpClientId: c.id,
        redirectUri: p.redirect_uri,
        codeChallenge: p.code_challenge,
        resource: mcpUrl(),
        expiresAt: new Date(Date.now() + CODE_MS),
      })
      .execute();
    await audit('client.connected', ctx, { clientId: c.id, scopes });
  });
  return { redirectTo: redirectWith(p, { code, iss: new URL(config().APP_URL).origin }) };
}
export async function declineRequest(p: AuthorizeParams): Promise<{ redirectTo: string }> {
  await checkRequest(p);
  return { redirectTo: redirectWith(p, { error: 'access_denied' }) };
}

async function issue(mcpClientId: string, resource: string) {
  const access = newToken('lpat'),
    refresh = newToken('lprt'),
    now = Date.now();
  await db()
    .insertInto('oauthTokens')
    .values([
      { mcpClientId, kind: 'access', tokenHash: hashToken(access), resource, expiresAt: new Date(now + ACCESS_MS) },
      { mcpClientId, kind: 'refresh', tokenHash: hashToken(refresh), resource, expiresAt: new Date(now + REFRESH_MS) },
    ])
    .execute();
  const { scopes } = await db()
    .selectFrom('mcpClients')
    .select('scopes')
    .where('id', '=', mcpClientId)
    .executeTakeFirstOrThrow();
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: 'Bearer',
    expires_in: ACCESS_MS / 1000,
    scope: scopes.join(' '),
  };
}
const bad = (): OAuthProblem =>
  new OAuthProblem('invalid_grant', 'That code or token is not valid any more. Connect again.');
/** A code or refresh token seen twice was copied: the whole connection ends. */
async function endConnection(mcpClientId: string): Promise<void> {
  await db().deleteFrom('oauthTokens').where('mcpClientId', '=', mcpClientId).execute();
  await db()
    .updateTable('mcpClients')
    .set({ revokedAt: new Date() })
    .where('id', '=', mcpClientId)
    .where('revokedAt', 'is', null)
    .execute();
  await audit('client.token_reused', null, { clientId: mcpClientId });
}
const tokenBody = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code: z.string().max(200),
    client_id: z.uuid(),
    redirect_uri: z.string().max(500),
    code_verifier: z.string().min(43).max(128),
  }),
  z.object({ grant_type: z.literal('refresh_token'), refresh_token: z.string().max(200), client_id: z.uuid() }),
]);
export async function exchangeToken(raw: unknown) {
  const parsed = tokenBody.safeParse(raw);
  if (!parsed.success) throw new OAuthProblem('invalid_request', 'The token request is not complete.');
  const b = parsed.data;
  const result = await withAuth(async () => {
    const hash = hashToken(b.grant_type === 'refresh_token' ? b.refresh_token : b.code);
    const row =
      b.grant_type === 'refresh_token'
        ? await db()
            .selectFrom('oauthTokens as t')
            .innerJoin('mcpClients as c', 'c.id', 't.mcpClientId')
            .select(['t.mcpClientId', 't.usedAt', 't.expiresAt', 't.resource', 'c.oauthClientId', 'c.revokedAt'])
            .where('t.tokenHash', '=', hash)
            .where('t.kind', '=', 'refresh')
            .forUpdate('t')
            .executeTakeFirst()
        : await db()
            .selectFrom('oauthCodes as t')
            .innerJoin('mcpClients as c', 'c.id', 't.mcpClientId')
            .select([
              't.mcpClientId',
              't.usedAt',
              't.expiresAt',
              't.resource',
              't.codeChallenge',
              't.redirectUri',
              'c.oauthClientId',
              'c.revokedAt',
            ])
            .where('t.codeHash', '=', hash)
            .forUpdate('t')
            .executeTakeFirst();
    if (!row || row.oauthClientId !== b.client_id || row.revokedAt) return null;
    if (row.usedAt) {
      await endConnection(row.mcpClientId);
      return null;
    }
    if (row.expiresAt < new Date()) return null;
    if (b.grant_type === 'authorization_code') {
      const r = row as typeof row & { codeChallenge: string; redirectUri: string };
      if (
        r.redirectUri !== b.redirect_uri ||
        !sameText(createHash('sha256').update(b.code_verifier).digest('base64url'), r.codeChallenge)
      )
        return null;
      await db().updateTable('oauthCodes').set({ usedAt: new Date() }).where('codeHash', '=', hash).execute();
    } else await db().updateTable('oauthTokens').set({ usedAt: new Date() }).where('tokenHash', '=', hash).execute();
    return issue(row.mcpClientId, row.resource);
  });
  if (!result) throw bad();
  return result;
}
export const revokeToken = (token: unknown): Promise<void> =>
  withAuth(async () => {
    if (typeof token !== 'string') return;
    const row = await db()
      .selectFrom('oauthTokens')
      .select('mcpClientId')
      .where('tokenHash', '=', hashToken(token))
      .executeTakeFirst();
    if (!row) return;
    await db().deleteFrom('oauthTokens').where('mcpClientId', '=', row.mcpClientId).execute();
    await db().updateTable('mcpClients').set({ revokedAt: new Date() }).where('id', '=', row.mcpClientId).execute();
  });
/** The connection an access token belongs to, or null. */
export const clientOfToken = (token: string): Promise<{ clientId: string; expiresAt: Date } | null> =>
  withAuth(async () => {
    const row = await db()
      .selectFrom('oauthTokens as t')
      .innerJoin('mcpClients as c', 'c.id', 't.mcpClientId')
      .select(['t.mcpClientId', 't.expiresAt', 'c.lastUsedAt'])
      .where('t.tokenHash', '=', hashToken(token))
      // An OAuth access token, or a token a person made in Settings: never a refresh token.
      .where('t.kind', 'in', ['access', 'personal'])
      .where('t.expiresAt', '>', new Date())
      .where('t.resource', '=', mcpUrl())
      .where('c.revokedAt', 'is', null)
      .executeTakeFirst();
    if (!row) return null;
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000)
      await db().updateTable('mcpClients').set({ lastUsedAt: new Date() }).where('id', '=', row.mcpClientId).execute();
    return { clientId: row.mcpClientId, expiresAt: row.expiresAt };
  });

import { randomBytes } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError, conflict, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, withScope } from '../db/db.ts';
import { audit } from '../services/audit.ts';
import { isBackupFileName } from './format.ts';

/**
 * The copy off the server, as in plushcap Nuggets: every backup, already encrypted to the
 * owner's keys, goes to a personal Microsoft account's OneDrive, in Backups/Looselyplanned.
 * The app registration and the tokens are sealed in the database. Plain fetch against
 * Microsoft Graph: its SDK adds nothing these five calls need.
 */
const LOGIN = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const FOLDER = 'Backups/Looselyplanned';
// Narrower than Nuggets asks for: only the signed-in account's own files.
const SCOPES = 'Files.ReadWrite offline_access User.Read';
const CHUNK = 16 * 320 * 1024; // Graph wants multiples of 320 KiB

const system = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);
export const redirectUri = (): string => new URL('/api/backups/onedrive/callback', config().APP_URL).href;

let send: typeof fetch = (...args) => fetch(...args);
/** For tests: a stand-in for Microsoft. */
export const setOneDriveFetch = (f: typeof fetch): void => {
  send = f;
};

async function request(url: string, init: RequestInit, attempts = 4): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const wait = 1000 * 2 ** (attempt - 1);
    try {
      const response = await send(url, { ...init, signal: AbortSignal.timeout(120_000), redirect: 'error' });
      if ((response.status !== 429 && response.status < 500) || attempt >= attempts) return response;
      const after = Number(response.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Math.min(after > 0 ? after * 1000 : wait, 30_000)));
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// ── App registration ─────────────────────────────────────────────────────────────────
interface App {
  clientId: string;
  clientSecret: string;
}
async function readApp(): Promise<App | null> {
  const row = await db()
    .selectFrom('systemSettings')
    .select('value')
    .where('key', '=', 'onedrive_app')
    .executeTakeFirst();
  return row
    ? (JSON.parse(
        openSealed((row.value as { sealed: string }).sealed, 'system_settings:onedrive_app').toString(),
      ) as App)
    : null;
}
export const saveApp = (ctx: Ctx, input: { clientId: string; clientSecret?: string | undefined }): Promise<void> =>
  system(ctx.householdId, async () => {
    const clientSecret = input.clientSecret || (await readApp())?.clientSecret;
    if (!clientSecret) throw invalid('Enter the client secret from the app registration.');
    const value = JSON.stringify({
      sealed: seal(JSON.stringify({ clientId: input.clientId, clientSecret }), 'system_settings:onedrive_app'),
    });
    await db()
      .insertInto('systemSettings')
      .values({ key: 'onedrive_app', value })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
      .execute();
    await audit('onedrive.app_saved', ctx);
  });
export const oneDriveStatus = (householdId: string) =>
  system(householdId, async () => {
    const app = await readApp();
    const c = await db()
      .selectFrom('onedriveConnection')
      .select(['accountEmail', 'autoSync', 'createdAt'])
      .executeTakeFirst();
    return {
      configured: !!app,
      clientId: app?.clientId ?? null,
      redirectUri: redirectUri(),
      folder: FOLDER,
      connected: !!c,
      accountEmail: c?.accountEmail ?? null,
      autoSync: c?.autoSync ?? false,
      connectedAt: c?.createdAt ?? null,
    };
  });

// ── Connecting ───────────────────────────────────────────────────────────────────────
/** Each state works once, for ten minutes, for the person it was given to. */
const states = new Map<string, { memberId: string; expires: number }>();
export async function authorizationUrl(ctx: Ctx): Promise<string> {
  const app = await system(ctx.householdId, readApp);
  if (!app) throw conflict('Save the app registration first.');
  for (const [k, v] of states) if (v.expires < Date.now()) states.delete(k);
  const state = randomBytes(32).toString('base64url');
  states.set(state, { memberId: ctx.memberId, expires: Date.now() + 600_000 });
  return `${LOGIN}/authorize?${new URLSearchParams({ client_id: app.clientId, response_type: 'code', redirect_uri: redirectUri(), response_mode: 'query', scope: SCOPES, state })}`;
}
interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}
async function tokenRequest(app: App, params: Record<string, string>): Promise<Tokens> {
  const response = await request(`${LOGIN}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...params }),
  });
  // Microsoft's error text isn't logged: it can repeat parts of the request.
  if (!response.ok)
    throw new AppError(
      502,
      'ONEDRIVE_REFUSED',
      `Microsoft refused the connection (${response.status}). Connect OneDrive again.`,
    );
  return (await response.json()) as Tokens;
}
const sealed = (t: Tokens, refresh: string) => ({
  accessTokenSealed: seal(t.access_token, 'onedrive:access'),
  refreshTokenSealed: seal(refresh, 'onedrive:refresh'),
  tokenExpiresAt: new Date(Date.now() + t.expires_in * 1000),
});
export async function finishConnecting(ctx: Ctx, code: string, state: string): Promise<void> {
  const known = states.get(state);
  states.delete(state);
  if (!known || known.expires < Date.now() || known.memberId !== ctx.memberId)
    throw invalid('That sign-in took too long or was already used. Connect again.', 'ONEDRIVE_STATE');
  const app = await system(ctx.householdId, readApp);
  if (!app) throw conflict('Save the app registration first.');
  const tokens = await tokenRequest(app, { code, redirect_uri: redirectUri(), grant_type: 'authorization_code' });
  if (!tokens.refresh_token)
    throw new AppError(
      502,
      'ONEDRIVE_REFUSED',
      "Microsoft didn't allow lasting access. Connect again and accept every permission.",
    );
  const me = await request(`${GRAPH}/me?$select=mail,userPrincipalName`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = me.ok ? ((await me.json()) as { mail?: string; userPrincipalName?: string }) : {};
  await system(ctx.householdId, async () => {
    await db().deleteFrom('onedriveConnection').execute();
    await db()
      .insertInto('onedriveConnection')
      .values({
        connectedBy: ctx.memberId,
        accountEmail: profile.mail ?? profile.userPrincipalName ?? null,
        ...sealed(tokens, tokens.refresh_token!),
      })
      .execute();
    await audit('onedrive.connected', ctx);
  });
  // Can take minutes: the person isn't kept waiting for it.
  void copyMissing(ctx.householdId).catch((err: unknown) =>
    logger.error({ err }, 'Copying earlier backups to OneDrive failed'),
  );
}
export const disconnect = (ctx: Ctx): Promise<void> =>
  system(ctx.householdId, async () => {
    await db().deleteFrom('onedriveConnection').execute();
    await audit('onedrive.disconnected', ctx);
  });
export const setAutoSync = (ctx: Ctx, autoSync: boolean): Promise<void> =>
  system(ctx.householdId, async () => {
    await db().updateTable('onedriveConnection').set({ autoSync }).execute();
  });
let refreshing: Promise<string> | undefined;
async function accessToken(householdId: string): Promise<string> {
  const c = await system(householdId, () => db().selectFrom('onedriveConnection').selectAll().executeTakeFirst());
  if (!c) throw conflict('OneDrive is not connected.', 'ONEDRIVE_NOT_CONNECTED');
  if (c.tokenExpiresAt.getTime() - Date.now() > 5 * 60_000)
    return openSealed(c.accessTokenSealed, 'onedrive:access').toString();
  // Microsoft may replace the refresh token, so only one refresh runs at a time.
  return (refreshing ??= (async () => {
    const app = await system(householdId, readApp);
    if (!app) throw conflict('Save the app registration first.');
    const old = openSealed(c.refreshTokenSealed, 'onedrive:refresh').toString();
    const t = await tokenRequest(app, { refresh_token: old, grant_type: 'refresh_token' });
    await system(householdId, () =>
      db()
        .updateTable('onedriveConnection')
        .set(sealed(t, t.refresh_token ?? old))
        .where('id', '=', c.id)
        .execute(),
    );
    return t.access_token;
  })().finally(() => {
    refreshing = undefined;
  }));
}

// ── Copying ──────────────────────────────────────────────────────────────────────────
/** Always an upload session: it makes the folders, reads 5 MiB at a time, and takes any size. */
async function upload(householdId: string, fileName: string): Promise<void> {
  const path = join(config().BACKUPS_PATH, fileName),
    { size } = await stat(path);
  const auth = { authorization: `Bearer ${await accessToken(householdId)}`, 'content-type': 'application/json' };
  const item = `${GRAPH}/me/drive/root:/${FOLDER}/${fileName}`;
  const sizeThere = async (): Promise<number | null> => {
    const there = await request(`${item}?$select=size`, { headers: auth });
    return there.ok ? ((await there.json()) as { size: number }).size : null;
  };
  // Already there: copied before, by this server or the one this backup came from.
  if ((await sizeThere()) === size) return;
  const created = await request(`${item}:/createUploadSession`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
  });
  if (!created.ok) throw new Error(`OneDrive refused the upload (${created.status})`);
  const { uploadUrl } = (await created.json()) as { uploadUrl: string };
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(CHUNK);
    for (let at = 0; at < size;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(CHUNK, size - at), at);
      if (!bytesRead) throw new Error('The backup file became shorter during the upload');
      // The session URL carries its own permission: no Authorization header.
      const put = await request(uploadUrl, {
        method: 'PUT',
        headers: { 'content-range': `bytes ${at}-${at + bytesRead - 1}/${size}` },
        body: Buffer.from(buffer.subarray(0, bytesRead)),
      });
      if (!put.ok) throw new Error(`OneDrive refused part of the upload (${put.status})`);
      at += bytesRead;
    }
  } finally {
    await file.close();
  }
  if ((await sizeThere()) !== size) throw new Error('The copy on OneDrive is not the size of the backup');
}
async function copyOne(householdId: string, fileName: string): Promise<void> {
  const record = (set: { offServerAt?: Date; offServerError: string | null }) =>
    system(householdId, () => db().updateTable('backupRuns').set(set).where('fileName', '=', fileName).execute());
  try {
    await upload(householdId, fileName);
    await record({ offServerAt: new Date(), offServerError: null });
    logger.info({ fileName }, 'Backup copied to OneDrive');
  } catch (error) {
    await record({
      offServerError:
        error instanceof AppError ? error.message : 'The copy to OneDrive failed. It is tried again tonight.',
    });
    throw error;
  }
}
export async function copyOffServer(householdId: string, fileName: string): Promise<void> {
  const on = await system(householdId, () =>
    db().selectFrom('onedriveConnection').select('autoSync').executeTakeFirst(),
  );
  if (on?.autoSync) await copyOne(householdId, fileName);
}
/** Copy every backup that isn't on OneDrive yet: after connecting, nightly, and from the Copy now button. */
export async function copyMissing(householdId: string): Promise<{ copied: number; failed: number }> {
  const names = (await readdir(config().BACKUPS_PATH).catch(() => [] as string[]))
    .filter(isBackupFileName)
    .sort()
    .reverse();
  const done = new Set(
    (
      await system(householdId, () =>
        db().selectFrom('backupRuns').select('fileName').where('offServerAt', 'is not', null).execute(),
      )
    ).map((r) => r.fileName),
  );
  let copied = 0,
    failed = 0;
  for (const name of names.filter((n) => !done.has(n)))
    await copyOne(householdId, name).then(
      () => {
        copied++;
      },
      (err: unknown) => {
        failed++;
        logger.warn({ err, name }, 'Backup not copied to OneDrive');
      },
    );
  return { copied, failed };
}
/** Keep OneDrive to the same 30 days: delete there what retention deleted here. Only files this app names. */
export async function deleteOffServer(householdId: string, fileNames: string[]): Promise<void> {
  const connected = await system(
    householdId,
    async () => (await sql`select 1 from onedrive_connection where auto_sync`.execute(db())).rows.length > 0,
  );
  if (!connected || !fileNames.length) return;
  const authorization = `Bearer ${await accessToken(householdId)}`;
  for (const name of fileNames.filter(isBackupFileName))
    await request(`${GRAPH}/me/drive/root:/${FOLDER}/${name}`, { method: 'DELETE', headers: { authorization } });
}

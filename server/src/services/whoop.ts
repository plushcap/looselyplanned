import { randomBytes } from 'node:crypto';
import { fromUtc, syncIsDue, type SyncSchedule } from '@lp/shared';
import { sql } from 'kysely';
import { config } from '../core/config.ts';
import { isAdult, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError, conflict, forbidden, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, today, withScope } from '../db/db.ts';
import { audit } from './audit.ts';
import { notify } from './notify.ts';

/**
 * Whoop, through its official API (v2). The Owner saves one app registration for the household; each person who wears
 * a Whoop connects their own account, and says when the job reads it (every hour, unless they change it). Plain fetch:
 * four list calls, a token call and a profile call need no SDK. The server is not on the public internet, so Whoop's webhooks can't reach it,
 * and the sync reads the last few days again each time instead, which also catches what Whoop re-scored.
 */
const AUTH = 'https://api.prod.whoop.com/oauth/oauth2';
const API = 'https://api.prod.whoop.com/developer';
// offline is what makes Whoop give a refresh token: without it a connection ends after an hour.
const SCOPES = 'offline read:recovery read:cycles read:sleep read:workout read:profile read:body_measurement';
/** How long a read that failed waits at most to be tried again, however rare the schedule. */
const RETRY_MS = 60 * 60_000;
/** How far back each read looks again. */
const LOOK_BACK_DAYS = 3;
const PAGE = 25;

const system = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);
export const redirectUri = (): string => new URL('/api/whoop/callback', config().APP_URL).href;

let send: typeof fetch = (...args) => fetch(...args);
/** For tests: a stand-in for Whoop. */
export const setWhoopFetch = (f: typeof fetch): void => {
  send = f;
};
/** Ends every wait and call to Whoop at once, for a clean stop. */
const stopping = new AbortController();
let pause = (ms: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    stopping.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new AppError(503, 'WHOOP_STOPPED', 'The server is stopping.'));
      },
      { once: true },
    );
  });
/** For tests: no waiting between calls. */
export const setWhoopPause = (f: (ms: number) => Promise<void>): void => {
  pause = f;
};

/** Whoop allows 100 calls a minute: a call at most every 700 ms keeps well under it, whatever else is running. */
let nextSlot = 0;
async function paced(): Promise<void> {
  if (stopping.signal.aborted) throw new AppError(503, 'WHOOP_STOPPED', 'The server is stopping.');
  const now = Date.now(),
    at = Math.max(now, nextSlot);
  nextSlot = at + 700;
  if (at > now) await pause(at - now);
}
async function request(url: string, init: RequestInit, attempts = 4): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    await paced();
    const wait = 1000 * 2 ** (attempt - 1);
    try {
      const response = await send(url, {
        ...init,
        signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(60_000)]),
        redirect: 'error',
      });
      if ((response.status !== 429 && response.status < 500) || attempt >= attempts) return response;
      const after = Number(response.headers.get('retry-after'));
      await pause(Math.min(after > 0 ? after * 1000 : wait, 60_000));
    } catch (error) {
      if (attempt >= attempts) throw error;
      await pause(wait);
    }
  }
}

// ── App registration ─────────────────────────────────────────────────────────────────
interface App {
  clientId: string;
  clientSecret: string;
}
const APP_CONTEXT = 'system_settings:whoop_app';
async function readApp(): Promise<App | null> {
  const row = await db().selectFrom('systemSettings').select('value').where('key', '=', 'whoop_app').executeTakeFirst();
  return row ? (JSON.parse(openSealed((row.value as { sealed: string }).sealed, APP_CONTEXT).toString()) as App) : null;
}
export const saveApp = (ctx: Ctx, input: { clientId: string; clientSecret?: string | undefined }): Promise<void> =>
  system(ctx.householdId, async () => {
    const clientSecret = input.clientSecret || (await readApp())?.clientSecret;
    if (!clientSecret) throw invalid('Enter the client secret from the Whoop app.');
    const value = JSON.stringify({
      sealed: seal(JSON.stringify({ clientId: input.clientId, clientSecret }), APP_CONTEXT),
    });
    await db()
      .insertInto('systemSettings')
      .values({ key: 'whoop_app', value })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
      .execute();
    await audit('whoop.app_saved', ctx);
  });
/** The Owner's view of the registration: never the secret. */
export const appStatus = (householdId: string) =>
  system(householdId, async () => {
    const app = await readApp();
    const people = await db()
      .selectFrom('healthDeviceConnections as c')
      .innerJoin('members as m', 'm.id', 'c.memberId')
      .select(['m.name', 'c.status', 'c.lastSyncedAt'])
      .where('c.provider', '=', 'whoop')
      .orderBy('m.name')
      .execute();
    return { configured: !!app, clientId: app?.clientId ?? null, redirectUri: redirectUri(), people };
  });

// ── A person's connection ────────────────────────────────────────────────────────────
/** Whether this person may bring their own health in: anyone with Health who may change it. */
function mayConnect(ctx: Ctx): void {
  if (ctx.agent) throw forbidden('An agent can’t connect a Whoop account.');
  if (ctx.access.health !== 'all' && ctx.access.health !== 'own') throw forbidden('Your role doesn’t include Health.');
}
const scheduleOf = (c: { syncEveryMinutes: number | null; syncTimes: string[] }): SyncSchedule => ({
  everyMinutes: c.syncEveryMinutes,
  times: c.syncTimes.map((t) => t.slice(0, 5)),
});
const householdZone = async (): Promise<string> =>
  (await db().selectFrom('households').select('timeZone').executeTakeFirstOrThrow()).timeZone;
const running = new Map<string, Promise<void>>();
export const myStatus = (ctx: Ctx) =>
  system(ctx.householdId, async () => {
    const app = await readApp();
    const c = await db()
      .selectFrom('healthDeviceConnections')
      .select([
        'id',
        'status',
        'visibility',
        'lastSyncedAt',
        'backfilledAt',
        'lastErrorCode',
        'createdAt',
        'syncEveryMinutes',
        'syncTimes',
      ])
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .executeTakeFirst();
    return {
      configured: !!app,
      connected: !!c,
      status: c?.status ?? null,
      visibility: c?.visibility ?? 'only_me',
      lastSyncedAt: c?.lastSyncedAt ?? null,
      backfilled: !!c?.backfilledAt,
      lastErrorCode: c?.lastErrorCode ?? null,
      connectedAt: c?.createdAt ?? null,
      syncing: !!c && running.has(c.id),
      schedule: c ? scheduleOf(c) : null,
      timeZone: await householdZone(),
    };
  });

/** Each state works once, for ten minutes, for the person it was given to. */
const states = new Map<string, { memberId: string; expires: number }>();
export async function authorizationUrl(ctx: Ctx): Promise<string> {
  mayConnect(ctx);
  const app = await system(ctx.householdId, readApp);
  if (!app) throw conflict('The Owner hasn’t set up Whoop yet.', 'WHOOP_NOT_SET_UP');
  for (const [k, v] of states) if (v.expires < Date.now()) states.delete(k);
  const state = randomBytes(32).toString('base64url');
  states.set(state, { memberId: ctx.memberId, expires: Date.now() + 600_000 });
  return `${AUTH}/auth?${new URLSearchParams({ client_id: app.clientId, response_type: 'code', redirect_uri: redirectUri(), scope: SCOPES, state })}`;
}
interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}
async function tokenRequest(app: App, params: Record<string, string>): Promise<Tokens> {
  // Sent once: a refresh that Whoop carried out but whose answer was lost can't be sent again, as the old refresh token
  // is spent by then. A failure that isn't a refusal leaves the saved pair as it was, for the next hour to try.
  const response = await request(
    `${AUTH}/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...params }),
    },
    1,
  );
  // Whoop's error text isn't logged or shown: it can repeat parts of the request. Only a 400 or 401 is a refusal; a
  // rate limit or an outage is not the person's access ending.
  if (!response.ok)
    throw new AppError(
      response.status === 400 || response.status === 401 ? 409 : 502,
      response.status === 400 || response.status === 401 ? 'WHOOP_REFUSED' : 'WHOOP_UNAVAILABLE',
      `Whoop refused the connection (${response.status}).`,
    );
  const t = (await response.json()) as Partial<Tokens>;
  if (typeof t.access_token !== 'string' || typeof t.expires_in !== 'number')
    throw new AppError(502, 'WHOOP_REFUSED', 'Whoop answered with no access token.');
  return t as Tokens;
}
const sealTokens = (id: string, t: Tokens, refresh: string) => ({
  accessTokenSealed: seal(t.access_token, `health_device_connections:${id}:access`),
  refreshTokenSealed: seal(refresh, `health_device_connections:${id}:refresh`),
  tokenExpiresAt: new Date(Date.now() + t.expires_in * 1000),
});
export async function finishConnecting(ctx: Ctx, code: string, state: string): Promise<void> {
  const known = states.get(state);
  states.delete(state);
  if (!known || known.expires < Date.now() || known.memberId !== ctx.memberId)
    throw invalid('That sign-in took too long or was already used. Connect again.', 'WHOOP_STATE');
  mayConnect(ctx);
  const app = await system(ctx.householdId, readApp);
  if (!app) throw conflict('The Owner hasn’t set up Whoop yet.', 'WHOOP_NOT_SET_UP');
  const tokens = await tokenRequest(app, { code, redirect_uri: redirectUri(), grant_type: 'authorization_code' });
  if (!tokens.refresh_token)
    throw new AppError(
      409,
      'WHOOP_REFUSED',
      'Whoop didn’t allow lasting access. Connect again and allow every permission.',
    );
  const me = await request(`${API}/v2/user/profile/basic`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  const userId = me.ok ? ((await me.json()) as { user_id?: unknown }).user_id : undefined;
  if (typeof userId !== 'number' && typeof userId !== 'string')
    throw new AppError(502, 'WHOOP_REFUSED', 'Whoop didn’t say whose account it is. Connect again.');
  // A read still under way holds the old tokens: it finishes before the new ones are saved, so it can't overwrite them.
  const before = await system(ctx.householdId, () =>
    db()
      .selectFrom('healthDeviceConnections')
      .select('id')
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .executeTakeFirst(),
  );
  if (before) await running.get(before.id);
  const id = await system(ctx.householdId, async () => {
    const other = await db()
      .selectFrom('healthDeviceConnections')
      .select('memberId')
      .where('provider', '=', 'whoop')
      .where('externalUserId', '=', String(userId))
      .executeTakeFirst();
    if (other && other.memberId !== ctx.memberId)
      throw conflict('That Whoop account is already connected for someone else here.', 'WHOOP_TAKEN');
    const old = await db()
      .selectFrom('healthDeviceConnections')
      .select(['id', 'externalUserId', 'visibility'])
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .executeTakeFirst();
    // Connecting again keeps the row, and with it what was already read: unless it's another account.
    if (old && old.externalUserId !== String(userId))
      await db().deleteFrom('healthDeviceConnections').where('id', '=', old.id).execute();
    const keep = old && old.externalUserId === String(userId) ? old : undefined;
    // The id is known before the row is written, since the tokens are sealed to it.
    const rowId = keep?.id ?? (await sql<{ id: string }>`select uuidv7() as id`.execute(db())).rows[0]!.id;
    const values = {
      ...sealTokens(rowId, tokens, tokens.refresh_token!),
      status: 'active' as const,
      lastErrorCode: null,
    };
    if (keep) await db().updateTable('healthDeviceConnections').set(values).where('id', '=', keep.id).execute();
    else
      await db()
        .insertInto('healthDeviceConnections')
        .values({ id: rowId, memberId: ctx.memberId, provider: 'whoop', externalUserId: String(userId), ...values })
        .execute();
    await audit('whoop.connected', ctx);
    return rowId;
  });
  // The whole history can take minutes: the person isn't kept waiting for it.
  void syncConnection(ctx.householdId, id);
}

/** Ends the connection: Whoop is told first, where it still answers, and the readings stay unless deleted apart. */
export async function disconnect(ctx: Ctx): Promise<void> {
  const c = await system(ctx.householdId, () =>
    db()
      .selectFrom('healthDeviceConnections')
      .selectAll()
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .executeTakeFirst(),
  );
  if (!c) return;
  while (running.has(c.id)) await running.get(c.id);
  // It takes the place of a read until it is over, so none starts and spends the refresh token at the same time.
  const work = endConnection(ctx, c.id).finally(() => running.delete(c.id));
  running.set(
    c.id,
    work.catch(() => undefined),
  );
  await work;
}
async function endConnection(ctx: Ctx, id: string): Promise<void> {
  try {
    // Refreshed first only where it ran out: between reads hours apart, it usually has.
    const token = await accessToken(ctx.householdId, id, false, 0);
    const r = await request(
      `${API}/v2/user/access`,
      { method: 'DELETE', headers: { authorization: `Bearer ${token}` } },
      1,
    );
    if (!r.ok) logger.warn({ connectionId: id, status: r.status }, 'Whoop refused the disconnect');
  } catch (err) {
    logger.warn({ err }, 'Whoop was not told about the disconnect');
  }
  await system(ctx.householdId, async () => {
    await db().deleteFrom('healthDeviceConnections').where('id', '=', id).execute();
    await audit('whoop.disconnected', ctx);
  });
}

/** Who sees what Whoop brings in: the person's to choose, and it applies to everything already there. */
export const setVisibility = (ctx: Ctx, visibility: 'only_me' | 'person_and_adults' | 'adults' | 'everyone') =>
  system(ctx.householdId, async () => {
    mayConnect(ctx);
    if (visibility === 'adults' && !isAdult(ctx))
      throw invalid('“Adults only” would hide your readings from you. Choose another.');
    const c = await db()
      .updateTable('healthDeviceConnections')
      .set({ visibility })
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .returning('id')
      .executeTakeFirst();
    if (!c) throw conflict('Whoop isn’t connected.', 'WHOOP_NOT_CONNECTED');
    for (const t of ['healthReadings', 'healthWorkouts'] as const)
      await db()
        .updateTable(t)
        .set({ visibility })
        .where('memberId', '=', ctx.memberId)
        .where('source', '=', 'whoop')
        .execute();
    await audit('whoop.visibility', ctx, { visibility });
  });

/** When the person's Whoop is read by itself: every so often, at set times of the household's day, or both. */
export const setSchedule = (ctx: Ctx, s: SyncSchedule) =>
  system(ctx.householdId, async () => {
    mayConnect(ctx);
    if (s.everyMinutes === null && !s.times.length) throw invalid('Choose how often, or add a time.');
    const c = await db()
      .updateTable('healthDeviceConnections')
      .set({ syncEveryMinutes: s.everyMinutes, syncTimes: [...new Set(s.times)].sort() })
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .returning('id')
      .executeTakeFirst();
    if (!c) throw conflict('Whoop isn’t connected.', 'WHOOP_NOT_CONNECTED');
    await audit('whoop.schedule', ctx, { everyMinutes: s.everyMinutes, times: s.times.length });
  });

/** Read one person's Whoop now, from the Sync now button: answers at once, as a first read can take minutes. */
export async function syncNow(ctx: Ctx): Promise<void> {
  mayConnect(ctx);
  const c = await system(ctx.householdId, () =>
    db()
      .selectFrom('healthDeviceConnections')
      .select(['id', 'status'])
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'whoop')
      .executeTakeFirst(),
  );
  if (!c) throw conflict('Whoop isn’t connected.', 'WHOOP_NOT_CONNECTED');
  if (c.status !== 'active') throw conflict('Connect Whoop again first.', 'WHOOP_RECONNECT');
  void syncConnection(ctx.householdId, c.id);
}

// ── Reading ──────────────────────────────────────────────────────────────────────────
class NeedsReconnect extends Error {}
/** The saved access token, or a new one where it has less than `spare` left or `fresh` asks for it. */
async function accessToken(householdId: string, id: string, fresh = false, spare = 5 * 60_000): Promise<string> {
  const c = await system(householdId, () =>
    db().selectFrom('healthDeviceConnections').selectAll().where('id', '=', id).executeTakeFirst(),
  );
  if (!c) throw new NeedsReconnect('gone');
  if (!fresh && c.tokenExpiresAt.getTime() - Date.now() > spare)
    return openSealed(c.accessTokenSealed, `health_device_connections:${id}:access`).toString();
  const app = await system(householdId, readApp);
  if (!app) throw new NeedsReconnect('no app');
  const old = openSealed(c.refreshTokenSealed, `health_device_connections:${id}:refresh`).toString();
  let t: Tokens;
  try {
    // A refresh replaces the refresh token too: the new pair is saved before it is used.
    t = await tokenRequest(app, { refresh_token: old, grant_type: 'refresh_token', scope: 'offline' });
  } catch (error) {
    if (error instanceof AppError && error.status === 409) throw new NeedsReconnect('refresh refused');
    throw error;
  }
  await system(householdId, () =>
    db()
      .updateTable('healthDeviceConnections')
      .set(sealTokens(id, t, t.refresh_token ?? old))
      .where('id', '=', id)
      .execute(),
  );
  return t.access_token;
}

interface Scored<S> {
  score_state?: string;
  score?: S | null;
}
export interface Cycle extends Scored<{ strain?: number; kilojoule?: number; max_heart_rate?: number }> {
  id: number;
  start: string;
  end?: string | null;
  timezone_offset?: string | null;
  step_count?: number | null;
}
export interface Sleep extends Scored<{
  stage_summary?: Record<string, number | undefined>;
  respiratory_rate?: number;
  sleep_performance_percentage?: number;
  sleep_consistency_percentage?: number;
  sleep_efficiency_percentage?: number;
}> {
  id: string;
  cycle_id?: number;
  start: string;
  end: string;
  timezone_offset?: string | null;
  nap?: boolean;
}
export interface Recovery extends Scored<{
  recovery_score?: number;
  resting_heart_rate?: number;
  hrv_rmssd_milli?: number;
  spo2_percentage?: number;
  skin_temp_celsius?: number;
}> {
  cycle_id: number;
  sleep_id?: string;
  created_at: string;
}
export interface Workout extends Scored<{
  strain?: number;
  average_heart_rate?: number;
  max_heart_rate?: number;
  kilojoule?: number;
  percent_recorded?: number;
  distance_meter?: number | null;
  altitude_gain_meter?: number | null;
  zone_durations?: Record<string, number | undefined>;
}> {
  id: string;
  start: string;
  end: string;
  timezone_offset?: string | null;
  sport_name?: string;
}

/** The access token for a read, refreshed once if Whoop stops taking it before its time. */
type Token = (fresh?: boolean) => Promise<string>;
async function list<T>(token: Token, path: string, start: Date | null): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined,
    refreshed = false;
  do {
    const q = new URLSearchParams({ limit: String(PAGE) });
    if (start) q.set('start', start.toISOString());
    if (next) q.set('nextToken', next);
    const r = await request(`${API}${path}?${q}`, { headers: { authorization: `Bearer ${await token()}` } });
    if (r.status === 401 && !refreshed) {
      refreshed = true;
      await token(true);
      continue;
    }
    if (r.status === 401) throw new NeedsReconnect('unauthorized');
    if (!r.ok) throw new AppError(502, 'WHOOP_UNAVAILABLE', `Whoop didn’t answer (${r.status}).`);
    const page = (await r.json()) as { records?: T[]; next_token?: string | null };
    out.push(...(page.records ?? []));
    next = page.next_token ?? undefined;
  } while (next);
  return out;
}

// ── Turning records into readings ────────────────────────────────────────────────────
/** The markers Whoop feeds, by the catalogue's keys: the ones a Coralbase import brings, and Whoop's own. */
export const WHOOP_MARKERS = {
  'recovery-score': {
    name: 'Recovery Score',
    unit: 'score',
    category: 'recovery',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_avg',
  },
  'heart-rate-variability': {
    name: 'Heart Rate Variability (RMSSD)',
    unit: 'ms',
    category: 'recovery',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_avg',
  },
  'resting-heart-rate': {
    name: 'Resting Heart Rate',
    unit: 'bpm',
    category: 'cardiorespiratory',
    domain: 'vital_sign',
    direction: 'lower_is_better',
    agg: 'daily_min',
  },
  spo2: {
    name: 'Blood Oxygen Saturation',
    unit: '%',
    category: 'cardiorespiratory',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_avg',
  },
  'skin-temperature': {
    name: 'Skin Temperature',
    unit: 'C',
    category: 'recovery',
    domain: 'vital_sign',
    direction: 'in_range',
    agg: 'daily_avg',
  },
  'respiratory-rate': {
    name: 'Respiratory Rate',
    unit: 'breaths/min',
    category: 'cardiorespiratory',
    domain: 'vital_sign',
    direction: 'in_range',
    agg: 'daily_avg',
  },
  'sleep-duration': {
    name: 'Sleep Duration',
    unit: 'min',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'in_range',
    agg: 'daily_sum',
  },
  'light-sleep-duration': {
    name: 'Light Sleep Duration',
    unit: 'min',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'in_range',
    agg: 'daily_sum',
  },
  'deep-sleep-duration': {
    name: 'Deep Sleep Duration',
    unit: 'min',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_sum',
  },
  'rem-sleep-duration': {
    name: 'REM Sleep Duration',
    unit: 'min',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_sum',
  },
  'awake-time': {
    name: 'Wake After Sleep Onset',
    unit: 'min',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'lower_is_better',
    agg: 'daily_sum',
  },
  'sleep-efficiency': {
    name: 'Sleep Efficiency',
    unit: '%',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_avg',
  },
  'sleep-performance': {
    name: 'Sleep Performance',
    unit: '%',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_avg',
  },
  'sleep-consistency': {
    name: 'Sleep Consistency',
    unit: '%',
    category: 'sleep',
    domain: 'vital_sign',
    direction: 'higher_is_better',
    agg: 'daily_avg',
  },
  'day-strain': {
    name: 'Day Strain',
    unit: 'score',
    category: 'activity',
    domain: 'fitness',
    direction: 'in_range',
    agg: 'daily_max',
  },
  'total-calories': {
    name: 'Total Calories Burned',
    unit: 'kcal',
    category: 'activity',
    domain: 'fitness',
    direction: 'in_range',
    agg: 'daily_sum',
  },
  'max-heart-rate': {
    name: 'Maximum Heart Rate',
    unit: 'bpm',
    category: 'cardiorespiratory',
    domain: 'vital_sign',
    direction: 'in_range',
    agg: 'daily_max',
  },
  steps: {
    name: 'Steps',
    unit: 'steps',
    category: 'activity',
    domain: 'fitness',
    direction: 'higher_is_better',
    agg: 'daily_sum',
  },
  weight: {
    name: 'Body Weight',
    unit: 'lb',
    category: 'body_composition',
    domain: 'body_composition',
    direction: 'in_range',
    agg: 'point',
  },
} as const;
export type WhoopMarker = keyof typeof WHOOP_MARKERS;
export interface Reading {
  key: WhoopMarker;
  externalId: string;
  measuredOn: string;
  measuredAt: Date;
  value: number;
}

/** The calendar day an instant fell on where the person was, by the offset Whoop recorded with it. */
export function localDay(iso: string, offset: string | null | undefined): string {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset ?? '');
  const minutes = m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return fromUtc(new Date(Date.parse(iso) + minutes * 60_000));
}
const minutes = (ms: number | undefined): number | null => (typeof ms === 'number' ? Math.round(ms / 6000) / 10 : null);
const scored = <S>(r: Scored<S>): S | null => (r.score_state === 'SCORED' && r.score ? r.score : null);

/** Every reading in a batch of records. A night's sleep, its recovery and the day after it all go on the day woken. */
export function toReadings(cycles: Cycle[], sleeps: Sleep[], recoveries: Recovery[]): Reading[] {
  const out: Reading[] = [];
  const add = (key: WhoopMarker, externalId: string, measuredOn: string, at: string, v: number | null | undefined) => {
    if (typeof v === 'number' && Number.isFinite(v))
      out.push({ key, externalId, measuredOn, measuredAt: new Date(at), value: v });
  };
  const mainSleep = new Map<number, Sleep>(),
    sleepById = new Map<string, Sleep>();
  for (const s of sleeps) {
    sleepById.set(s.id, s);
    if (!s.nap && s.cycle_id !== undefined) mainSleep.set(s.cycle_id, s);
  }
  const cycleDay = new Map<number, string>();
  for (const c of cycles) {
    const s = mainSleep.get(c.id);
    // A cycle starts as its sleep does: without that sleep, the morning after its start stands for it.
    const day = s
      ? localDay(s.end, s.timezone_offset)
      : localDay(new Date(Date.parse(c.start) + 6 * 3_600_000).toISOString(), c.timezone_offset);
    cycleDay.set(c.id, day);
    const sc = scored(c),
      id = `cycle:${c.id}`;
    add('day-strain', id, day, c.start, sc?.strain);
    add('total-calories', id, day, c.start, sc?.kilojoule !== undefined ? Math.round(sc.kilojoule / 4.184) : null);
    add('max-heart-rate', id, day, c.start, sc?.max_heart_rate);
    add('steps', id, day, c.start, c.step_count);
  }
  for (const s of sleeps) {
    const sc = scored(s);
    if (s.nap || !sc) continue;
    const day = localDay(s.end, s.timezone_offset),
      id = `sleep:${s.id}`,
      st = sc.stage_summary ?? {};
    const light = st['total_light_sleep_time_milli'],
      deep = st['total_slow_wave_sleep_time_milli'],
      rem = st['total_rem_sleep_time_milli'];
    add(
      'sleep-duration',
      id,
      day,
      s.start,
      [light, deep, rem].every((x) => typeof x === 'number') ? minutes(light! + deep! + rem!) : null,
    );
    add('light-sleep-duration', id, day, s.start, minutes(light));
    add('deep-sleep-duration', id, day, s.start, minutes(deep));
    add('rem-sleep-duration', id, day, s.start, minutes(rem));
    add('awake-time', id, day, s.start, minutes(st['total_awake_time_milli']));
    add('respiratory-rate', id, day, s.start, sc.respiratory_rate);
    add('sleep-efficiency', id, day, s.start, sc.sleep_efficiency_percentage);
    add('sleep-performance', id, day, s.start, sc.sleep_performance_percentage);
    add('sleep-consistency', id, day, s.start, sc.sleep_consistency_percentage);
  }
  for (const r of recoveries) {
    const sc = scored(r);
    if (!sc) continue;
    const s = r.sleep_id ? sleepById.get(r.sleep_id) : undefined;
    const day = cycleDay.get(r.cycle_id) ?? (s ? localDay(s.end, s.timezone_offset) : localDay(r.created_at, null)),
      at = s?.start ?? r.created_at,
      id = `recovery:${r.cycle_id}`;
    add('recovery-score', id, day, at, sc.recovery_score);
    add('heart-rate-variability', id, day, at, sc.hrv_rmssd_milli);
    add('resting-heart-rate', id, day, at, sc.resting_heart_rate);
    add('spo2', id, day, at, sc.spo2_percentage);
    add('skin-temperature', id, day, at, sc.skin_temp_celsius);
  }
  return out;
}
export interface WorkoutRow {
  externalId: string;
  sport: string;
  measuredOn: string;
  startedAt: Date;
  endedAt: Date;
  strain: number | null;
  energyKcal: number | null;
  averageHeartRate: number | null;
  maxHeartRate: number | null;
  distanceM: number | null;
  altitudeGainM: number | null;
  zoneSeconds: number[] | null;
  percentRecorded: number | null;
}
const ZONES = ['zero', 'one', 'two', 'three', 'four', 'five'];
const n = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export function toWorkouts(workouts: Workout[]): WorkoutRow[] {
  return workouts.flatMap((w) => {
    const sc = scored(w);
    if (!sc) return [];
    const z = sc.zone_durations;
    return [
      {
        externalId: w.id,
        sport: (w.sport_name ?? 'activity').slice(0, 100).replace(/[-_]/g, ' ') || 'activity',
        measuredOn: localDay(w.start, w.timezone_offset),
        startedAt: new Date(w.start),
        endedAt: new Date(w.end),
        strain: n(sc.strain),
        energyKcal: sc.kilojoule !== undefined ? Math.round(sc.kilojoule / 4.184) : null,
        averageHeartRate: n(sc.average_heart_rate),
        maxHeartRate: n(sc.max_heart_rate),
        distanceM: n(sc.distance_meter),
        altitudeGainM: n(sc.altitude_gain_meter),
        zoneSeconds: z ? ZONES.map((k) => Math.round((z[`zone_${k}_milli`] ?? 0) / 1000)) : null,
        percentRecorded: n(sc.percent_recorded),
      },
    ];
  });
}

// ── Writing ──────────────────────────────────────────────────────────────────────────
/** The catalogue's marker for each key, made where the household has none: by key, else by name, as an import matches. */
async function markerIds(): Promise<Map<WhoopMarker, { id: string; unit: string | null }>> {
  const keys = Object.keys(WHOOP_MARKERS) as WhoopMarker[];
  const found = await db()
    .selectFrom('healthBiomarkers')
    .select(['id', 'key', 'name', 'canonicalUnit'])
    .where('deletedAt', 'is', null)
    .where((eb) =>
      eb.or([
        eb('key', 'in', keys),
        eb(
          sql`lower(name)`,
          'in',
          keys.map((k) => WHOOP_MARKERS[k].name.toLowerCase()),
        ),
      ]),
    )
    .execute();
  const out = new Map<WhoopMarker, { id: string; unit: string | null }>();
  for (const k of keys) {
    const m = WHOOP_MARKERS[k];
    const hit = found.find((f) => f.key === k) ?? found.find((f) => f.name.toLowerCase() === m.name.toLowerCase());
    if (hit) {
      out.set(k, { id: hit.id, unit: hit.canonicalUnit });
      continue;
    }
    const row = await db()
      .insertInto('healthBiomarkers')
      .values({
        key: k,
        name: m.name,
        domain: m.domain,
        category: m.category,
        canonicalUnit: m.unit,
        cadence: 'daily',
        defaultAggregation: m.agg,
        baselineType: 'personal_baseline',
        direction: m.direction,
        description: 'Read from Whoop each day.',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    out.set(k, { id: row.id, unit: m.unit });
  }
  return out;
}
/** Whoop's value in the catalogue's unit, where the household keeps that marker in another one; null when there's no way. */
export function inUnit(value: number, from: string, to: string | null): number | null {
  const round = (v: number) => Math.round(v * 100) / 100;
  if (!to || to === from) return value;
  if (from === 'C' && to === 'F') return round((value * 9) / 5 + 32);
  if (from === 'lb' && to === 'kg') return round(value / 2.20462);
  if (from === 'min' && to === 'h') return round(value / 60);
  if (from === 'kcal' && to === 'kJ') return round(value * 4.184);
  return null;
}

const CHUNK = 500;
interface Batch {
  readings: Reading[];
  workouts: WorkoutRow[];
  weightKg: number | null;
  /** Every record Whoop still has in the window, scored or not, by kind, so nothing it only re-scores is deleted. */
  seen: { readings: Record<'cycle' | 'sleep' | 'recovery', Set<string>>; workouts: Set<string> };
  /** The earliest cycle Whoop listed, or null when it listed none. */
  firstCycleAt: Date | null;
  /** Rows from here on that Whoop no longer has are deleted; null for the whole history. */
  since: Date | null;
}
/**
 * Who sees what is written, read in the writing transaction under a share lock: a change of it (which updates the row)
 * waits for the write, or the write for it, so nothing comes in under the choice it replaced.
 */
async function visibilityNow(id: string): Promise<'only_me' | 'person_and_adults' | 'adults' | 'everyone' | null> {
  const row = await db()
    .selectFrom('healthDeviceConnections')
    .select('visibility')
    .where('id', '=', id)
    .forShare()
    .executeTakeFirst();
  return (row?.visibility as 'only_me' | undefined) ?? null;
}
async function write(householdId: string, c: { id: string; memberId: string }, b: Batch) {
  const markers = await system(householdId, markerIds);
  // A marker the household keeps in a unit Whoop's can't be turned into is left alone rather than mislabelled.
  const rows = b.readings.flatMap((r) => {
    const m = markers.get(r.key)!,
      unit = WHOOP_MARKERS[r.key].unit,
      value = inUnit(r.value, unit, m.unit);
    return value === null ? [] : [{ r, m, unit, value }];
  });
  const skipped = new Set(b.readings.filter((r) => !rows.some((x) => x.r === r)).map((r) => r.key));
  if (skipped.size) logger.warn({ markers: [...skipped] }, 'Whoop readings left out: the marker keeps another unit');
  for (let i = 0; i < rows.length; i += CHUNK)
    await system(householdId, async () => {
      const visibility = await visibilityNow(c.id);
      if (!visibility) return;
      await db()
        .insertInto('healthReadings')
        .values(
          rows.slice(i, i + CHUNK).map(({ r, m, unit, value }) => ({
            memberId: c.memberId,
            biomarkerId: m.id,
            measuredOn: r.measuredOn,
            measuredAt: r.measuredAt,
            value: String(value),
            unit: m.unit ?? unit,
            source: 'whoop' as const,
            externalId: r.externalId,
            visibility,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['memberId', 'source', 'externalId', 'biomarkerId']).doUpdateSet((eb) => ({
            measuredOn: eb.ref('excluded.measuredOn'),
            measuredAt: eb.ref('excluded.measuredAt'),
            value: eb.ref('excluded.value'),
            unit: eb.ref('excluded.unit'),
            visibility: eb.ref('excluded.visibility'),
          })),
        )
        .execute();
    });
  for (let i = 0; i < b.workouts.length; i += CHUNK)
    await system(householdId, async () => {
      const visibility = await visibilityNow(c.id);
      if (!visibility) return;
      await db()
        .insertInto('healthWorkouts')
        .values(
          b.workouts.slice(i, i + CHUNK).map((w) => ({
            memberId: c.memberId,
            source: 'whoop' as const,
            visibility,
            ...w,
            strain: w.strain === null ? null : String(w.strain),
            energyKcal: w.energyKcal === null ? null : String(w.energyKcal),
            distanceM: w.distanceM === null ? null : String(w.distanceM),
            altitudeGainM: w.altitudeGainM === null ? null : String(w.altitudeGainM),
            percentRecorded: w.percentRecorded === null ? null : String(w.percentRecorded),
          })),
        )
        .onConflict((oc) =>
          oc.columns(['memberId', 'source', 'externalId']).doUpdateSet((eb) => ({
            sport: eb.ref('excluded.sport'),
            measuredOn: eb.ref('excluded.measuredOn'),
            startedAt: eb.ref('excluded.startedAt'),
            endedAt: eb.ref('excluded.endedAt'),
            strain: eb.ref('excluded.strain'),
            energyKcal: eb.ref('excluded.energyKcal'),
            averageHeartRate: eb.ref('excluded.averageHeartRate'),
            maxHeartRate: eb.ref('excluded.maxHeartRate'),
            distanceM: eb.ref('excluded.distanceM'),
            altitudeGainM: eb.ref('excluded.altitudeGainM'),
            zoneSeconds: eb.ref('excluded.zoneSeconds'),
            percentRecorded: eb.ref('excluded.percentRecorded'),
            visibility: eb.ref('excluded.visibility'),
          })),
        )
        .execute();
    });
  await system(householdId, async () => {
    const visibility = await visibilityNow(c.id);
    if (!visibility) return;
    // Weight has no history at Whoop, only today's: kept as a reading each day it changes.
    const m = markers.get('weight')!,
      value = b.weightKg === null ? null : inUnit(Math.round(b.weightKg * 2.20462 * 10) / 10, 'lb', m.unit);
    if (value !== null) {
      const last = await db()
        .selectFrom('healthReadings')
        .select('value')
        .where('memberId', '=', c.memberId)
        .where('biomarkerId', '=', m.id)
        .where('source', '=', 'whoop')
        .orderBy('measuredOn', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (!last || Number(last.value) !== value) {
        const on = await today();
        await db()
          .insertInto('healthReadings')
          .values({
            memberId: c.memberId,
            biomarkerId: m.id,
            measuredOn: on,
            measuredAt: new Date(),
            value: String(value),
            unit: m.unit ?? 'lb',
            source: 'whoop',
            externalId: `body:${on}`,
            visibility,
          })
          .onConflict((oc) =>
            oc.columns(['memberId', 'source', 'externalId', 'biomarkerId']).doUpdateSet({ value: String(value) }),
          )
          .execute();
      }
    }
    // Deleted at Whoop: what it no longer lists in the window goes here too. The window starts half a day after the
    // read's start, as Whoop and this server may draw its edge a little differently; a whole-history read starts at the
    // first cycle Whoop has, so what an account connected before brought in stays.
    const first = b.firstCycleAt;
    if (!first) return; // Every day has a cycle: an answer with none is Whoop having a bad moment.
    const edge = b.since ? new Date(b.since.getTime() + 12 * 3_600_000) : first;
    for (const [kind, seen] of Object.entries(b.seen.readings)) {
      // An empty list of one kind is trusted only where cycles show the window is there and Whoop answered it.
      if (!seen.size && kind !== 'cycle') continue;
      let q = db()
        .deleteFrom('healthReadings')
        .where('memberId', '=', c.memberId)
        .where('source', '=', 'whoop')
        .where('externalId', 'like', `${kind}:%`)
        .where('measuredAt', '>=', edge);
      if (seen.size) q = q.where(sql<boolean>`external_id <> all(${[...seen]}::text[])`);
      await q.execute();
    }
    // Workouts are often none in a few days, but a whole history without one is more likely a bad answer.
    if (b.seen.workouts.size || b.since) {
      let q = db()
        .deleteFrom('healthWorkouts')
        .where('memberId', '=', c.memberId)
        .where('source', '=', 'whoop')
        .where('startedAt', '>=', edge);
      if (b.seen.workouts.size) q = q.where(sql<boolean>`external_id <> all(${[...b.seen.workouts]}::text[])`);
      await q.execute();
    }
  });
}

/** Read one connection now: the whole history the first time, the last few days after. One read of a person at a time. */
export function syncConnection(householdId: string, id: string): Promise<void> {
  const already = running.get(id);
  if (already) return already;
  const work = readAndWrite(householdId, id)
    .catch((err: unknown) => logger.error({ err }, 'Whoop sync failed'))
    .finally(() => running.delete(id));
  running.set(id, work);
  return work;
}
async function readAndWrite(householdId: string, id: string): Promise<void> {
  const c = await system(householdId, () =>
    db()
      .selectFrom('healthDeviceConnections')
      .select(['id', 'memberId', 'visibility', 'lastSyncedAt', 'backfilledAt', 'status'])
      .where('id', '=', id)
      .executeTakeFirst(),
  );
  if (!c || c.status !== 'active') return;
  const startedAt = new Date();
  const since =
    c.backfilledAt && c.lastSyncedAt ? new Date(c.lastSyncedAt.getTime() - LOOK_BACK_DAYS * 86_400_000) : null;
  try {
    let current: string | undefined;
    const token: Token = async (fresh = false) =>
      (current = !fresh && current ? current : await accessToken(householdId, id, fresh));
    const cycles = await list<Cycle>(token, '/v2/cycle', since);
    const sleeps = await list<Sleep>(token, '/v2/activity/sleep', since);
    const recoveries = await list<Recovery>(token, '/v2/recovery', since);
    const workouts = await list<Workout>(token, '/v2/activity/workout', since);
    const body = await request(`${API}/v2/user/measurement/body`, {
      headers: { authorization: `Bearer ${await token()}` },
    });
    const weight = body.ok ? ((await body.json()) as { weight_kilogram?: number }).weight_kilogram : undefined;
    const readings = toReadings(cycles, sleeps, recoveries);
    await write(householdId, c, {
      readings,
      workouts: toWorkouts(workouts),
      weightKg: typeof weight === 'number' && weight > 0 && weight < 700 ? weight : null,
      seen: {
        readings: {
          cycle: new Set(cycles.map((x) => `cycle:${x.id}`)),
          sleep: new Set(sleeps.map((x) => `sleep:${x.id}`)),
          recovery: new Set(recoveries.map((x) => `recovery:${x.cycle_id}`)),
        },
        workouts: new Set(workouts.map((w) => w.id)),
      },
      firstCycleAt: cycles.length ? new Date(Math.min(...cycles.map((x) => Date.parse(x.start)))) : null,
      since,
    });
    await system(householdId, () =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ lastSyncedAt: startedAt, lastErrorCode: null, ...(c.backfilledAt ? {} : { backfilledAt: startedAt }) })
        .where('id', '=', id)
        .execute(),
    );
    lastFailed.delete(id);
    logger.info({ connectionId: id, readings: readings.length, workouts: workouts.length }, 'Whoop synced');
  } catch (error) {
    // Stopping isn't a failure: the next start reads on from what was kept.
    if (stopping.signal.aborted) return;
    lastFailed.set(id, new Date());
    const reconnect = error instanceof NeedsReconnect;
    await system(householdId, async () => {
      const row = await db()
        .updateTable('healthDeviceConnections')
        .set({
          lastErrorCode: reconnect ? 'WHOOP_RECONNECT' : error instanceof AppError ? error.code : 'WHOOP_FAILED',
          ...(reconnect ? { status: 'needs_reconnect' as const } : {}),
        })
        .where('id', '=', id)
        .returning('memberId')
        .executeTakeFirst();
      if (row && reconnect)
        await notify([row.memberId], {
          kind: 'whoop',
          title: 'Connect Whoop again',
          body: 'Whoop stopped accepting this server’s access, so new readings aren’t coming in.',
          link: '/wellness/fitness',
          sourceKey: `whoop:reconnect:${await today()}`,
          area: 'health',
        });
    });
    if (!reconnect) throw error;
  }
}

/** When each connection's last read failed in this process, so it isn't tried again every minute. */
const lastFailed = new Map<string, Date>();
/** From the job clock: reads every active connection whose own schedule says it is time. */
export async function syncDue(householdId: string): Promise<void> {
  const active = () =>
    db()
      .selectFrom('healthDeviceConnections as c')
      .innerJoin('members as m', 'm.id', 'c.memberId')
      .select(['c.id', 'c.lastSyncedAt', 'c.syncEveryMinutes', 'c.syncTimes'])
      .where('c.status', '=', 'active')
      .where('m.deletedAt', 'is', null);
  for (const { id } of await system(householdId, () => active().execute())) {
    if (stopping.signal.aborted) return;
    // Looked at again in its turn: the read before it can take minutes, and Sync now or a new schedule come meanwhile.
    const { zone, c } = await system(householdId, async () => ({
      zone: await householdZone(),
      c: await active().where('c.id', '=', id).executeTakeFirst(),
    }));
    if (!c) continue;
    const now = new Date(),
      failed = lastFailed.get(id),
      due = (last: Date | null) => syncIsDue(scheduleOf(c), last, now, zone);
    if (!due(c.lastSyncedAt)) continue;
    // After a failure: at the schedule's next time, or in an hour where that is sooner.
    if (failed && !due(failed) && now.getTime() - failed.getTime() < RETRY_MS) continue;
    await syncConnection(householdId, id);
  }
}
/** For tests: forget which connections failed, and when. */
export const forgetTries = (): void => lastFailed.clear();
/** Waits for every read under way: for tests. */
export const settled = async (): Promise<void> => {
  await Promise.all(running.values());
};
/** For a clean stop: reads under way end at their next call to Whoop, keeping what they wrote, and the next start reads on. */
export async function halt(): Promise<void> {
  stopping.abort();
  await settled();
}

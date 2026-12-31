import { BODY_MEASURES } from '@lp/shared';
import { sql, type ExpressionBuilder } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db } from '../db/db.ts';
import type { DB } from '../db/schema.generated.ts';
import { oauthDevice, type App, type Token, type Tokens } from './device-oauth.ts';
import {
  BODY_WEIGHT,
  markerIds,
  saveReadings,
  type DeviceReading,
  type FedMarker,
  type MarkerIds,
} from './device-readings.ts';
import {
  dayIn,
  device,
  deviceClient,
  householdZone,
  momentOf,
  NeedsReconnect,
  system,
  visibilityNow,
  type DeviceConnection,
} from './devices.ts';

/**
 * Withings, through its public API: every time a person stood on their scale, with what it made of them. The Owner saves
 * one app registration for the household, and each person signs in with their own account. Withings can call a public
 * server when there is something new; this one isn't, so it asks on the schedule the person chose.
 *
 * No agent sees any of it (the policy on health_readings says so): Withings' terms have rules of their own for AI.
 */
const API = 'https://wbsapi.withings.net';
/** What changed is asked for from this long before the last read, so what Withings was still saving then isn't missed. */
const LOOK_BACK_MS = 86_400_000;
/** Withings doesn't say what was deleted there, so each read lists these last days in full, and what is gone goes here. */
const RECHECK_MS = 30 * 86_400_000;
/** How far past the days that count Withings is asked, as it may draw its edges a little differently. */
const EDGE_MS = 43_200_000;
/** Far more than anyone has: an answer that never ends must not keep a read, and a disconnect waiting on it, for good. */
const MOST_PAGES = 500;

/** Withings allows 120 calls a minute. */
const client = deviceClient('Withings', 600);
export const { setFetch: setWithingsFetch, setPause: setWithingsPause } = client;
const withings = device({
  provider: 'withings',
  name: 'Withings',
  client,
  tables: ['healthReadings'],
  reconnect: {
    body: 'Withings stopped accepting this server’s access, so new weigh-ins aren’t coming in.',
    link: '/wellness/body',
  },
  read: (householdId, c) => readAndWrite(householdId, c),
});
export const { setVisibility, setSchedule, syncNow, syncDue, settled, forgetTries, halt } = withings;
/** Withings keeps the app in the person's list of connected apps, to remove there: ending it from here needs nothing of it. */
export const disconnect = (ctx: Ctx): Promise<void> => withings.disconnect(ctx);

// ── Asking ───────────────────────────────────────────────────────────────────────────
/** Withings answers everything with 200, and says how it went in the body. These say that access has ended. */
const ENDED = new Set([100, 101, 102, 200, 214, 277, 401, 2553, 2554, 2555]);
/** What a token call answers to a code, a refresh token or an app it doesn't take: "Invalid Params: invalid code". */
const BAD_PARAMS = 503;
interface Answer {
  status: number;
  body: Record<string, unknown>;
  /** What it said was invalid, where it said so: the server's own app, or what the person gave. */
  invalid: 'app' | 'access' | null;
}
const unavailable = (what: string) => new AppError(502, 'WITHINGS_UNAVAILABLE', what);
async function ask(path: string, params: Record<string, string>, token?: string, attempts?: number): Promise<Answer> {
  const r = await client.request(
    `${API}${path}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: new URLSearchParams(params),
    },
    attempts,
  );
  if (!r.ok) throw unavailable(`Withings didn’t answer (${r.status}).`);
  const a = (await r.json().catch(() => null)) as { status?: unknown; body?: unknown; error?: unknown } | null;
  if (typeof a?.status !== 'number') throw unavailable('Withings’ answer wasn’t understood.');
  return {
    status: a.status,
    body: typeof a.body === 'object' && a.body !== null ? (a.body as Record<string, unknown>) : {},
    // The text itself isn't logged or shown: it can repeat parts of the request.
    invalid:
      typeof a.error !== 'string' || !/invalid/i.test(a.error) ? null : /client/i.test(a.error) ? 'app' : 'access',
  };
}
async function tokenRequest(app: App, params: Record<string, string>): Promise<Tokens> {
  // Sent once, as a code works once. A failure that isn't a refusal leaves the saved tokens as they were, to try again.
  const { status, body, invalid } = await ask(
    '/v2/oauth2',
    { action: 'requesttoken', client_id: app.clientId, client_secret: app.clientSecret, ...params },
    undefined,
    1,
  );
  // The Owner's to mend, and then every connection works again: no reason for anyone to sign in anew.
  if (status === BAD_PARAMS && invalid === 'app' && params['grant_type'] === 'refresh_token')
    throw new AppError(502, 'WITHINGS_APP_REFUSED', 'Withings didn’t accept the client ID and secret in Settings.');
  if (ENDED.has(status) || (status === BAD_PARAMS && invalid))
    throw new AppError(409, 'WITHINGS_REFUSED', `Withings refused the connection (${status}).`);
  if (status !== 0) throw unavailable(`Withings didn’t answer (${status}).`);
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: seconds, userid } = body;
  if (typeof accessToken !== 'string' || !accessToken || typeof seconds !== 'number')
    throw unavailable('Withings answered with no access token.');
  return {
    accessToken,
    refreshToken: typeof refreshToken === 'string' && refreshToken ? refreshToken : null,
    expiresInSeconds: seconds,
    userId: (typeof userid === 'string' && userid) || typeof userid === 'number' ? String(userid) : null,
  };
}
const oauth = oauthDevice({
  provider: 'withings',
  name: 'Withings',
  tracker: withings,
  authorize: 'https://account.withings.com/oauth2_user/authorize2',
  scope: 'user.metrics',
  tokens: tokenRequest,
});
export const { saveApp, appStatus, myStatus, authorizationUrl, finishConnecting } = oauth;

// ── What a scale measures ────────────────────────────────────────────────────────────
const body = (key: keyof typeof BODY_MEASURES, unit: string | null, direction: string): FedMarker => ({
  name: BODY_MEASURES[key],
  unit,
  category: 'body_composition',
  domain: 'body_composition',
  direction,
  agg: 'point',
});
/** The markers Withings feeds, by the catalogue's keys: the ones a Coralbase import brings where they mean the same. */
const WITHINGS_MARKERS = {
  weight: BODY_WEIGHT,
  'body-fat-percent': body('body-fat-percent', '%', 'in_range'),
  'fat-mass': body('fat-mass', 'lb', 'lower_is_better'),
  'muscle-mass': body('muscle-mass', 'lb', 'higher_is_better'),
  'bone-mass': body('bone-mass', 'lb', 'in_range'),
  'body-water': body('body-water', 'lb', 'in_range'),
  // An index of the scale's own, not the fat's weight, which the catalogue's "Visceral Fat" is.
  'visceral-fat-index': body('visceral-fat-index', null, 'lower_is_better'),
  'basal-metabolic-rate': body('basal-metabolic-rate', 'kcal', 'in_range'),
  'metabolic-age': body('metabolic-age', 'years', 'lower_is_better'),
} as const satisfies Record<keyof typeof BODY_MEASURES, FedMarker>;
type WithingsMarker = keyof typeof WITHINGS_MARKERS;
/** Withings' number for each measure, the unit it comes in, and the most that makes sense. */
const MEASURES: Record<number, { key: WithingsMarker; unit?: string; most: number }> = {
  1: { key: 'weight', unit: 'kg', most: 700 },
  6: { key: 'body-fat-percent', most: 100 },
  8: { key: 'fat-mass', unit: 'kg', most: 700 },
  76: { key: 'muscle-mass', unit: 'kg', most: 700 },
  88: { key: 'bone-mass', unit: 'kg', most: 100 },
  77: { key: 'body-water', unit: 'kg', most: 700 },
  170: { key: 'visceral-fat-index', most: 100 },
  226: { key: 'basal-metabolic-rate', most: 20_000 },
  227: { key: 'metabolic-age', most: 150 },
};
/** A weigh-in the scale couldn't tell whose it was. */
const UNSURE_WHOSE = 1;
/** Where a person typed in a target rather than stood on the scale. */
const REAL = 1;
export interface Group {
  grpid: number | string;
  attrib?: number;
  category?: number;
  /** Seconds since 1970. */
  date: number;
  model?: string | null;
  timezone?: string;
  measures?: Measure[];
}
interface Measure {
  type: number;
  value: number;
  unit: number;
}
const idOf = (g: Group): string | null => {
  const id = typeof g.grpid === 'number' && Number.isSafeInteger(g.grpid) ? String(g.grpid) : g.grpid;
  return typeof id === 'string' && /^[\w-]{1,100}$/.test(id) ? id : null;
};
/** Surely not theirs, which Withings can say of one it had given them before. */
const notTheirs = (g: Group) => g.attrib === UNSURE_WHOSE || (typeof g.category === 'number' && g.category !== REAL);
const timeOf = (g: Group) => (typeof g.date === 'number' ? momentOf(g.date * 1000) : null);
/** Whether all of a weigh-in is in the shape Withings gives: what isn't there in one that isn't may still be there. */
const understood = (g: Group): boolean =>
  !!timeOf(g) &&
  typeof (g.category ?? REAL) === 'number' &&
  typeof (g.attrib ?? 0) === 'number' &&
  Array.isArray(g.measures) &&
  g.measures.length > 0 &&
  g.measures.every((m) => isMeasure(m) && (!MEASURES[m.type] || valueOf(m) !== null));
const isMeasure = (m: Measure | null): boolean =>
  typeof m?.type === 'number' && typeof m.value === 'number' && Number.isInteger(m.unit);
/** What a measure says, where it makes sense. 72500 and -3 are 72.5: to a hundredth, which drops what a power of ten adds. */
function valueOf(m: Measure): number | null {
  const value = Math.round(m.value * 10 ** m.unit * 100) / 100;
  return value > 0 && value <= MEASURES[m.type]!.most ? value : null;
}
/** The readings of one weigh-in, on its day where the person was: none for one that isn't surely theirs. */
export function toReadings(g: Group, zone: string): DeviceReading<WithingsMarker>[] {
  const externalId = idOf(g),
    measuredAt = timeOf(g);
  if (!externalId || !measuredAt || g.attrib === UNSURE_WHOSE || (g.category ?? REAL) !== REAL) return [];
  // Nor can it be told of one that says whose it is in a way this doesn't know.
  if (typeof (g.attrib ?? 0) !== 'number') return [];
  const there = typeof g.timezone === 'string' ? dayIn(measuredAt, g.timezone) : null,
    timeZone = there ? g.timezone! : zone,
    measuredOn = there ?? dayIn(measuredAt, zone)!,
    device = typeof g.model === 'string' && /^[\p{L}\p{N} .+()-]{1,100}$/u.test(g.model.trim()) ? g.model.trim() : null,
    out = new Map<WithingsMarker, DeviceReading<WithingsMarker>>();
  for (const m of Array.isArray(g.measures) ? g.measures : []) {
    const is = isMeasure(m) && MEASURES[m.type];
    if (!is) continue;
    const value = valueOf(m);
    if (value === null) continue;
    out.set(is.key, {
      key: is.key,
      externalId,
      measuredOn,
      measuredAt,
      timeZone,
      value,
      ...(is.unit && { unit: is.unit }),
      device,
    });
  }
  return [...out.values()];
}

// ── Reading ──────────────────────────────────────────────────────────────────────────
/** Every weigh-in an ask lists. The access token is refreshed once if Withings stops taking it before its time. */
async function list(token: Token, which: Record<string, string>): Promise<Group[]> {
  const out: Group[] = [];
  let offset: string | null = null,
    refreshed = false;
  for (let page = 0; page < MOST_PAGES; page++) {
    const params = { action: 'getmeas', category: '1', meastypes: Object.keys(MEASURES).join(','), ...which },
      { status, body: b }: Answer = await ask('/measure', { ...params, ...(offset && { offset }) }, await token());
    if (ENDED.has(status)) {
      if (refreshed) throw new NeedsReconnect('unauthorized');
      refreshed = true;
      await token(true);
      continue;
    }
    // An answer in another shape is a failed read, never "there is nothing": that could pass for everything deleted.
    if (status !== 0) throw unavailable(`Withings didn’t answer (${status}).`);
    const groups = b['measuregrps'];
    if (!Array.isArray(groups) || !groups.every((g: Group | null) => g && idOf(g)))
      throw unavailable('Withings’ answer wasn’t understood.');
    out.push(...(groups as Group[]));
    if (!b['more']) return out;
    const next = String(b['offset']);
    if (!/^\d+$/.test(next) || next === offset) throw unavailable('Withings’ answer wasn’t understood.');
    offset = next;
  }
  throw unavailable('Withings’ answer didn’t end.');
}
const seconds = (at: Date | number): string => String(Math.floor(Number(at) / 1000));

async function readAndWrite(householdId: string, c: DeviceConnection): Promise<Record<string, number>> {
  const token = oauth.tokenFor(householdId, c.id),
    now = Date.now(),
    zone = await system(householdId, householdZone);
  let recent: Group[] = [],
    changed: Group[] = [];
  if (c.readUpTo) {
    changed = await list(token, { lastupdate: seconds(c.readUpTo.getTime() - LOOK_BACK_MS) });
    recent = await list(token, { startdate: seconds(now - RECHECK_MS - EDGE_MS), enddate: seconds(now + 86_400_000) });
  } else changed = await list(token, {});
  const groups = new Map([...changed, ...recent].map((g) => [idOf(g)!, g])),
    odd = [...groups].filter(([, g]) => !notTheirs(g) && !understood(g)).map(([id]) => id);
  if (odd.length) logger.warn({ connectionId: c.id, weighIns: odd.length }, 'Withings weigh-ins not understood');
  const readings = [...groups.values()].flatMap((g) => toReadings(g, zone)),
    markers = await system(householdId, () => markerIds(WITHINGS_MARKERS, 'Read from Withings.'));
  await saveReadings(householdId, c, 'withings', readings, WITHINGS_MARKERS, markers);
  // The days it listed in full: after a first read, all of them.
  let full: Days | null = c.readUpTo
    ? { from: new Date(now - RECHECK_MS), to: new Date(now + EDGE_MS) }
    : { from: new Date(0), to: new Date(8.64e15) };
  // Nothing where there was something is more likely Withings having a bad moment, unless it still lists what is older.
  if (!(c.readUpTo ? recent : changed).length) {
    const all = c.readUpTo && (await anyIn(householdId, c, full)) ? await list(token, {}) : [],
      { from, to } = full,
      inside = (at: Date | null) => !at || (at >= from && at < to);
    if (!all.length || all.some((g) => inside(timeOf(g)))) full = null;
  }
  const gone = await drop(householdId, c, { listed: [...groups.keys()], odd, full }, readings, markers);
  if (gone) logger.info({ connectionId: c.id, readings: gone }, 'Withings readings no longer there were deleted');
  return { weighIns: groups.size, readings: readings.length };
}
type Days = { from: Date; to: Date };
/** What this account brought in. */
const broughtIn = (c: DeviceConnection) => (eb: ExpressionBuilder<DB, 'healthReadings'>) =>
  eb.and({ memberId: c.memberId, source: 'withings', account: c.account });
const during =
  ({ from, to }: Days) =>
  (eb: ExpressionBuilder<DB, 'healthReadings'>) =>
    eb.and([eb('measuredAt', '>=', from), eb('measuredAt', '<', to)]);
const anyIn = (householdId: string, c: DeviceConnection, days: Days): Promise<boolean> =>
  system(
    householdId,
    async () =>
      !!(await db()
        .selectFrom('healthReadings')
        .select('id')
        .where(broughtIn(c))
        .where(during(days))
        .limit(1)
        .executeTakeFirst()),
  );
/**
 * Deletes what Withings no longer has: a measure taken out of a weigh-in it listed or moved to someone else, and a
 * weigh-in missing from the days it listed in full. Only what this account brought in: another one's stays. So does a weigh-in in a shape this doesn't know.
 */
async function drop(
  householdId: string,
  c: DeviceConnection,
  { listed, odd, full }: { listed: string[]; odd: string[]; full: Days | null },
  readings: readonly DeviceReading<WithingsMarker>[],
  markers: MarkerIds<WithingsMarker>,
): Promise<number> {
  const has = readings.map((r) => `${r.externalId} ${markers.get(r.key)!.id}`);
  return system(householdId, async () => {
    if (!(await visibilityNow(c.id))) return 0;
    const { numDeletedRows } = await db()
      .deleteFrom('healthReadings')
      .where(broughtIn(c))
      .where((eb) => eb.or([sql<boolean>`external_id = any(${listed}::text[])`, ...(full ? [during(full)(eb)] : [])]))
      .where(sql<boolean>`external_id <> all(${odd}::text[])`)
      .where(sql<boolean>`external_id || ' ' || biomarker_id <> all(${has}::text[])`)
      .executeTakeFirstOrThrow();
    return Number(numDeletedRows);
  });
}

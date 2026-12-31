import { fromUtc, inUnit } from '@lp/shared';
import { sql } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, today } from '../db/db.ts';
import { oauthDevice, type App, type Token, type Tokens } from './device-oauth.ts';
import { BODY_WEIGHT, markerIds, saveReadings, type DeviceReading, type FedMarker } from './device-readings.ts';
import { device, deviceClient, NeedsReconnect, system, visibilityNow, type DeviceConnection } from './devices.ts';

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
/** How far back each read looks again. */
const LOOK_BACK_DAYS = 3;
const PAGE = 25;

/** Whoop allows 100 calls a minute: a call at most every 700 ms keeps well under it, whatever else is running. */
const client = deviceClient('Whoop', 700),
  { request } = client;
export const { setFetch: setWhoopFetch, setPause: setWhoopPause } = client;
const whoop = device({
  provider: 'whoop',
  name: 'Whoop',
  client,
  tables: ['healthReadings', 'healthWorkouts'],
  reconnect: {
    body: 'Whoop stopped accepting this server’s access, so new readings aren’t coming in.',
    link: '/wellness/fitness',
  },
  read: (householdId, c) => readAndWrite(householdId, c),
});
export const { setVisibility, setSchedule, syncNow, syncDue, settled, forgetTries, halt } = whoop;

// ── Signing in ───────────────────────────────────────────────────────────────────────
async function tokenRequest(app: App, params: Record<string, string>): Promise<Tokens> {
  // Sent once: a refresh that Whoop carried out but whose answer was lost can't be sent again, as the old refresh token
  // is spent by then. A failure that isn't a refusal leaves the saved pair as it was, for the next hour to try.
  const response = await request(
    `${AUTH}/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        ...params,
        ...(params['grant_type'] === 'refresh_token' && { scope: 'offline' }),
      }),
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
  const t = (await response.json()) as { access_token?: unknown; refresh_token?: string; expires_in?: unknown };
  if (typeof t.access_token !== 'string' || typeof t.expires_in !== 'number')
    throw new AppError(502, 'WHOOP_REFUSED', 'Whoop answered with no access token.');
  return { accessToken: t.access_token, refreshToken: t.refresh_token ?? null, expiresInSeconds: t.expires_in };
}
async function whoIs(accessToken: string): Promise<string | null> {
  const me = await request(`${API}/v2/user/profile/basic`, { headers: { authorization: `Bearer ${accessToken}` } });
  const id = me.ok ? ((await me.json()) as { user_id?: unknown }).user_id : undefined;
  return typeof id === 'number' || typeof id === 'string' ? String(id) : null;
}
const oauth = oauthDevice({
  provider: 'whoop',
  name: 'Whoop',
  tracker: whoop,
  authorize: `${AUTH}/auth`,
  scope: SCOPES,
  tokens: tokenRequest,
  whoIs,
});
export const { saveApp, appStatus, myStatus, authorizationUrl, finishConnecting } = oauth;

/** Ends the connection: Whoop is told first, where it still answers, and the readings stay unless deleted apart. */
export const disconnect = (ctx: Ctx): Promise<void> => whoop.disconnect(ctx, (id) => tellWhoop(ctx.householdId, id));
async function tellWhoop(householdId: string, id: string): Promise<void> {
  try {
    // Refreshed first only where it ran out: between reads hours apart, it usually has.
    const token = await oauth.accessToken(householdId, id, false, 0);
    const r = await request(
      `${API}/v2/user/access`,
      { method: 'DELETE', headers: { authorization: `Bearer ${token}` } },
      1,
    );
    if (!r.ok) logger.warn({ connectionId: id, status: r.status }, 'Whoop refused the disconnect');
  } catch (err) {
    logger.warn({ err }, 'Whoop was not told about the disconnect');
  }
}

// ── Reading ──────────────────────────────────────────────────────────────────────────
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

/** Everything on one list. The access token is refreshed once if Whoop stops taking it before its time. */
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
  weight: BODY_WEIGHT,
} as const satisfies Record<string, FedMarker>;
export type WhoopMarker = keyof typeof WHOOP_MARKERS;
export type Reading = DeviceReading<WhoopMarker>;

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
async function write(householdId: string, c: DeviceConnection, b: Batch) {
  const markers = await system(householdId, () => markerIds(WHOOP_MARKERS, 'Read from Whoop each day.'));
  await saveReadings(householdId, c, 'whoop', b.readings, WHOOP_MARKERS, markers);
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
      lb = b.weightKg === null ? null : Math.round(b.weightKg * 2.20462 * 10) / 10;
    if (lb !== null) {
      // In pounds where the marker's unit is one they can't be turned into, as saveReadings does.
      const turned = inUnit(lb, 'lb', m.unit),
        value = turned ?? lb,
        unit = turned === null ? 'lb' : (m.unit ?? 'lb');
      const last = await db()
        .selectFrom('healthReadings')
        .select(['value', 'unit'])
        .where('memberId', '=', c.memberId)
        .where('biomarkerId', '=', m.id)
        .where('source', '=', 'whoop')
        .orderBy('measuredOn', 'desc')
        .limit(1)
        .executeTakeFirst();
      // One from before the household changed the marker's unit is in the old one.
      if (!last || inUnit(Number(last.value), last.unit, unit) !== value) {
        const on = await today(),
          now = { value: String(value), unit };
        await db()
          .insertInto('healthReadings')
          .values({
            memberId: c.memberId,
            biomarkerId: m.id,
            measuredOn: on,
            measuredAt: new Date(),
            ...now,
            source: 'whoop',
            externalId: `body:${on}`,
            visibility,
          })
          .onConflict((oc) => oc.columns(['memberId', 'source', 'externalId', 'biomarkerId']).doUpdateSet(now))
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

async function readAndWrite(householdId: string, c: DeviceConnection): Promise<Record<string, number>> {
  const since = c.readUpTo && new Date(c.readUpTo.getTime() - LOOK_BACK_DAYS * 86_400_000);
  const token = oauth.tokenFor(householdId, c.id);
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
  return { readings: readings.length, workouts: workouts.length };
}

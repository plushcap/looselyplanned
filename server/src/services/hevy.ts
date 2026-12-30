import type { StoredSet, WeightUnit } from '@lp/shared';
import { sql } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError, conflict, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db } from '../db/db.ts';
import { audit } from './audit.ts';
import {
  device,
  deviceClient,
  householdZone,
  mayConnect,
  NeedsReconnect,
  system,
  visibilityNow,
  type DeviceConnection,
} from './devices.ts';

/**
 * Hevy, a lifting log, through its API (v1): workouts with each exercise's sets, reps and weight. Each person who uses it
 * pastes the key Hevy gives them (Pro accounts only). The first read takes every workout; the ones after ask only for
 * what was changed or deleted there since. Nothing is ever written to Hevy.
 */
const API = 'https://api.hevyapp.com/v1';
/** The most Hevy gives a page of each. */
const WORKOUTS = 10,
  TEMPLATES = 100;
/** How far before the last read the next one looks, so what Hevy was still saving then isn't missed. */
const LOOK_BACK_MS = 86_400_000;
/** The names and muscles of exercises are read again this often, for the ones a person changed. */
const TEMPLATES_EVERY_MS = 7 * 86_400_000;
const CHUNK = 50;
/** Far more than anyone has: an answer that never ends must not keep a read, and a disconnect waiting on it, for good. */
const MOST_PAGES = 2000;

const client = deviceClient('Hevy', 500);
export const { setFetch: setHevyFetch, setPause: setHevyPause } = client;
const hevy = device({
  provider: 'hevy',
  name: 'Hevy',
  client,
  tables: ['healthWorkouts', 'healthExercises'],
  reconnect: {
    body: 'Hevy stopped accepting your API key, so new workouts aren’t coming in.',
    link: '/wellness/workouts',
  },
  read: (householdId, c) => readAndWrite(householdId, c),
});
export const { setVisibility, setSchedule, syncNow, syncDue, settled, forgetTries, halt } = hevy;
export const myStatus = (ctx: Ctx) => system(ctx.householdId, () => hevy.status(ctx));
export const disconnect = (ctx: Ctx): Promise<void> => hevy.disconnect(ctx);

const sealedTo = (id: string) => `health_device_connections:${id}:access`;
async function ask<T>(key: string, path: string, q: Record<string, string | number> = {}): Promise<T> {
  const query = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));
  const r = await client.request(`${API}${path}${query.size ? `?${query}` : ''}`, {
    headers: { 'api-key': key, accept: 'application/json' },
  });
  if (r.status === 401 || r.status === 403) throw new NeedsReconnect('refused');
  if (!r.ok) throw new AppError(502, 'HEVY_UNAVAILABLE', `Hevy didn’t answer (${r.status}).`);
  return (await r.json()) as T;
}
interface User {
  id?: string;
  weight_unit?: string;
}
const userOf = async (key: string): Promise<User> => {
  const body = await ask<{ data?: User } & User>(key, '/user/info');
  return body.data ?? body;
};
const unitOf = (u: User): WeightUnit => (u.weight_unit === 'kg' ? 'kg' : 'lb');

/** Connects the person's own account with the key Hevy gave them, or takes a new key for it, and reads it. */
export async function connect(ctx: Ctx, key: string): Promise<void> {
  mayConnect(ctx, 'Hevy');
  const user = await userOf(key).catch((error: unknown) => {
    if (error instanceof NeedsReconnect)
      throw invalid('Hevy didn’t accept that key. Copy it again from Hevy’s developer settings.', 'HEVY_REFUSED');
    throw error instanceof AppError
      ? error
      : new AppError(502, 'HEVY_UNAVAILABLE', 'Hevy didn’t answer. Try again in a moment.');
  });
  if (typeof user.id !== 'string' || !user.id || user.id.length > 100)
    throw new AppError(502, 'HEVY_UNAVAILABLE', 'Hevy didn’t say whose key that is. Try again in a moment.');
  const externalUserId = user.id;
  const mine = () =>
    db()
      .selectFrom('healthDeviceConnections')
      .select(['id', 'externalUserId'])
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'hevy')
      .executeTakeFirst();
  // A read still under way holds the old key: it ends first.
  const before = await system(ctx.householdId, mine);
  if (before) await hevy.running.get(before.id);
  const id = await system(ctx.householdId, async () => {
    const other = await db()
      .selectFrom('healthDeviceConnections')
      .select('memberId')
      .where('provider', '=', 'hevy')
      .where('externalUserId', '=', externalUserId)
      .executeTakeFirst();
    if (other && other.memberId !== ctx.memberId)
      throw conflict('That Hevy account is already connected for someone else here.', 'HEVY_TAKEN');
    const old = await mine(),
      keep = old?.externalUserId === externalUserId ? old : undefined;
    // Another account starts afresh, and is read from its beginning.
    if (old && !keep) await db().deleteFrom('healthDeviceConnections').where('id', '=', old.id).execute();
    // The id is known before the row is written, since the key is sealed to it.
    const rowId = keep?.id ?? (await sql<{ id: string }>`select uuidv7() as id`.execute(db())).rows[0]!.id,
      values = { accessTokenSealed: seal(key, sealedTo(rowId)), status: 'active' as const, lastErrorCode: null };
    if (keep) await db().updateTable('healthDeviceConnections').set(values).where('id', '=', keep.id).execute();
    else {
      await db()
        .insertInto('healthDeviceConnections')
        .values({ id: rowId, memberId: ctx.memberId, provider: 'hevy', externalUserId, ...values })
        .execute();
      // A new connection starts private, and what an earlier one left shared would say otherwise.
      await hevy.cover(ctx.memberId, 'only_me');
    }
    await audit('hevy.connected', ctx);
    return rowId;
  });
  hevy.forgetTries(id);
  // The whole history can take a minute: the person isn't kept waiting for it.
  void hevy.syncConnection(ctx.householdId, id);
}

// ── What Hevy answers ────────────────────────────────────────────────────────────────
export interface HevyWorkout {
  id: string;
  title?: string | null;
  description?: string | null;
  start_time: string;
  end_time: string;
  exercises?: {
    title?: string | null;
    notes?: string | null;
    exercise_template_id: string;
    superset_id?: number | null;
    sets?: {
      type?: string;
      weight_kg?: number | null;
      reps?: number | null;
      distance_meters?: number | null;
      duration_seconds?: number | null;
      rpe?: number | null;
      custom_metric?: number | null;
    }[];
  }[];
}
export type HevyEvent = { type: 'updated'; workout: HevyWorkout } | { type: 'deleted'; id: string };
export interface HevyTemplate {
  id: string;
  title: string;
  type: string;
  primary_muscle_group?: string | null;
  secondary_muscle_groups?: string[];
  equipment?: string | null;
}

/** Text as it can be kept: no NUL, which the database can't hold, and no longer than there is room for. */
const text = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replaceAll('\u0000', '').trim().slice(0, max).toWellFormed() : '';
/** An id as it can be kept and found again, or null. */
const idOf = (v: unknown): string | null => {
  const s = typeof v === 'number' ? String(v) : v;
  // oxlint-disable-next-line no-control-regex
  return typeof s === 'string' && /^[^\u0000-\u001f]{1,200}$/.test(s) && s.isWellFormed() ? s : null;
};
/** The objects in a list, and none where it isn't one: one odd record is left out, and never stops the rest. */
const listOf = <T>(v: readonly T[] | null | undefined): T[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'object' && x !== null) : [];
/** A moment a workout can have been at, or null. */
const momentOf = (v: unknown): Date | null => {
  const at = typeof v === 'string' ? new Date(v) : null,
    year = at?.getUTCFullYear() ?? 0;
  return year >= 1970 && year < 2100 ? at : null;
};
const amount = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const KINDS = ['normal', 'warmup', 'failure', 'dropset'] as const;
const toSet = (s: NonNullable<NonNullable<HevyWorkout['exercises']>[number]['sets']>[number]): StoredSet => ({
  kind: KINDS.find((k) => k === s.type) ?? 'normal',
  weightKg: amount(s.weight_kg),
  reps: amount(s.reps),
  distanceM: amount(s.distance_meters),
  seconds: amount(s.duration_seconds),
  rpe: amount(s.rpe),
  count: amount(s.custom_metric),
});
/** A workout as it is kept, or null for one with no usable id or start. Hevy gives instants, so its day is the household's. */
export function toWorkout(w: HevyWorkout, timeZone: string) {
  const externalId = idOf(w.id),
    startedAt = momentOf(w.start_time);
  if (!externalId || !startedAt) return null;
  const ended = momentOf(w.end_time) ?? startedAt;
  const exercises = listOf(w.exercises)
    .slice(0, 200)
    .flatMap((e) => {
      const template = idOf(e.exercise_template_id);
      if (!template) return [];
      return [
        {
          template,
          name: text(e.title, 200) || 'Exercise',
          notes: text(e.notes, 10_000),
          superset: Number.isInteger(e.superset_id) && Math.abs(e.superset_id!) < 32_768 ? e.superset_id! : null,
          sets: listOf(e.sets).slice(0, 200).map(toSet),
        },
      ];
    });
  const sets = exercises.flatMap((e) => e.sets),
    lifting = sets.some((s) => s.reps),
    distance = sets.reduce((sum, s) => sum + (s.distanceM ?? 0), 0);
  return {
    externalId,
    title: text(w.title, 200) || 'Workout',
    notes: text(w.description, 10_000),
    sport: lifting ? 'weightlifting' : 'activity',
    measuredOn: new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }).format(startedAt),
    startedAt,
    endedAt: ended < startedAt ? startedAt : ended,
    distanceM: distance ? String(distance) : null,
    exercises,
  };
}
type Kept = NonNullable<ReturnType<typeof toWorkout>>;

// ── Reading ──────────────────────────────────────────────────────────────────────────
async function pages<T>(
  key: string,
  path: string,
  size: number,
  name: string,
  more: Record<string, string> = {},
): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1, last = 1; page <= last; page++) {
    const body = await ask<Record<string, unknown>>(key, path, { page, pageSize: size, ...more });
    // An answer in another shape is a failed read, never "there is nothing": that could pass for everything deleted.
    if (!Array.isArray(body[name]) || typeof body['page_count'] !== 'number')
      throw new AppError(502, 'HEVY_UNAVAILABLE', 'Hevy’s answer wasn’t understood.');
    const here = body[name] as T[];
    if (!here.length) break;
    if (page === MOST_PAGES) throw new AppError(502, 'HEVY_UNAVAILABLE', 'Hevy’s answer didn’t end.');
    out.push(...listOf(here));
    last = body['page_count'];
  }
  return out;
}
/**
 * Every workout there is, read over until two rounds agree: one deleted there meanwhile moves the pages along, and the
 * one that slid from a page not read yet onto one already read is missed. `whole` says Hevy counts no more than that.
 */
async function everything(key: string): Promise<{ workouts: HevyWorkout[]; whole: boolean }> {
  let before: Set<string> | null = null;
  for (let round = 1; round <= 5; round++) {
    const found = new Map<string, HevyWorkout>();
    for (const w of await pages<HevyWorkout>(key, '/workouts', WORKOUTS, 'workouts')) {
      const id = idOf(w.id);
      if (id) found.set(id, w);
    }
    const ids = new Set(found.keys());
    if (before?.size === ids.size && [...ids].every((id) => before!.has(id))) {
      const { workout_count: count } = await ask<{ workout_count?: number }>(key, '/workouts/count');
      return { workouts: [...found.values()], whole: typeof count === 'number' && found.size >= count };
    }
    before = ids;
  }
  throw new AppError(502, 'HEVY_UNAVAILABLE', 'Workouts kept changing at Hevy while they were read.');
}
/** What was changed or deleted since, the newest word on each workout. */
async function changes(key: string, since: Date): Promise<{ workouts: HevyWorkout[]; gone: string[] }> {
  const workouts: HevyWorkout[] = [],
    gone: string[] = [],
    seen = new Set<string>();
  for (const e of await pages<HevyEvent>(key, '/workouts/events', WORKOUTS, 'events', { since: since.toISOString() })) {
    const id = idOf(e.type === 'deleted' ? e.id : e.workout?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (e.type === 'deleted') gone.push(id);
    else workouts.push(e.workout);
  }
  return { workouts, gone };
}

async function readAndWrite(householdId: string, c: DeviceConnection): Promise<Record<string, number>> {
  const { sealed, zone, known } = await system(householdId, async () => ({
    sealed: await db()
      .selectFrom('healthDeviceConnections')
      .select('accessTokenSealed')
      .where('id', '=', c.id)
      .executeTakeFirst(),
    zone: await householdZone(),
    known: await db()
      .selectFrom('healthExercises')
      .select(['externalId', 'updatedAt'])
      .where('memberId', '=', c.memberId)
      .where('source', '=', 'hevy')
      .execute(),
  }));
  if (!sealed) return {};
  const key = openSealed(sealed.accessTokenSealed, sealedTo(c.id)).toString(),
    unit = unitOf(await userOf(key));
  const all = c.readUpTo ? null : await everything(key),
    { workouts, gone } = c.readUpTo
      ? await changes(key, new Date(c.readUpTo.getTime() - LOOK_BACK_MS))
      : { workouts: all!.workouts, gone: [] };
  const kept = workouts.map((w) => toWorkout(w, zone)).filter((w) => w !== null);
  if (kept.length < workouts.length)
    logger.warn(
      { connectionId: c.id, workouts: workouts.length - kept.length },
      'Hevy workouts left out: no usable id or start',
    );
  const used = new Map(kept.flatMap((w) => w.exercises).map((e) => [e.template, e.name])),
    have = new Set(known.map((k) => k.externalId)),
    stale = known.some((k) => k.updatedAt.getTime() < Date.now() - TEMPLATES_EVERY_MS);
  const templates =
    stale || [...used.keys()].some((t) => !have.has(t))
      ? await pages<HevyTemplate>(key, '/exercise_templates', TEMPLATES, 'exercise_templates')
      : [];
  const ids = await saveExercises(householdId, c, used, have, templates);
  if (!ids) return {};
  for (let i = 0; i < kept.length; i += CHUNK) await save(householdId, c, kept.slice(i, i + CHUNK), ids, unit);
  await system(householdId, async () => {
    if (!(await visibilityNow(c.id))) return;
    const mine = () =>
      db().deleteFrom('healthWorkouts').where('memberId', '=', c.memberId).where('source', '=', 'hevy');
    if (gone.length) await mine().where('externalId', 'in', gone).execute();
    // Connected again: what was deleted there meanwhile goes too, from the account's first workout on, so what another
    // account brought in before that stays.
    if (all?.whole && kept.length)
      await mine()
        .where('startedAt', '>=', new Date(Math.min(...kept.map((w) => w.startedAt.getTime()))))
        .where(sql<boolean>`external_id <> all(${workouts.flatMap((w) => idOf(w.id) ?? [])}::text[])`)
        .execute();
    await db()
      .updateTable('healthWorkouts')
      .set({ weightUnit: unit })
      .where('memberId', '=', c.memberId)
      .where('source', '=', 'hevy')
      .where('weightUnit', '<>', unit)
      .execute();
  });
  return { workouts: kept.length, deleted: gone.length };
}

// ── Writing ──────────────────────────────────────────────────────────────────────────
/** Saves the exercises the workouts use, and those kept before that were read again. Null where the connection is gone. */
function saveExercises(
  householdId: string,
  c: DeviceConnection,
  used: ReadonlyMap<string, string>,
  have: ReadonlySet<string>,
  templates: readonly HevyTemplate[],
): Promise<Map<string, string> | null> {
  const found = new Map(templates.map((t) => [idOf(t.id), t]));
  const rows = [...new Set([...used.keys(), ...have])].flatMap((id) => {
    const t = found.get(id);
    // One deleted at Hevy, or not listed: it keeps what is known, or takes its name from the workout.
    if (!t && have.has(id)) return [];
    return [
      {
        externalId: id,
        name: text(t?.title, 200) || used.get(id) || 'Exercise',
        measure: text(t?.type, 60) || 'weight_reps',
        muscle: text(t?.primary_muscle_group, 60) || null,
        otherMuscles: (Array.isArray(t?.secondary_muscle_groups) ? t.secondary_muscle_groups : [])
          .map((m) => text(m, 60))
          .filter(Boolean)
          .slice(0, 30),
        equipment: text(t?.equipment, 60) || null,
      },
    ];
  });
  return system(householdId, async () => {
    const visibility = await visibilityNow(c.id);
    if (!visibility) return null;
    for (let i = 0; i < rows.length; i += 200)
      await db()
        .insertInto('healthExercises')
        .values(rows.slice(i, i + 200).map((r) => ({ ...r, memberId: c.memberId, source: 'hevy', visibility })))
        .onConflict((oc) =>
          oc.columns(['memberId', 'source', 'externalId']).doUpdateSet((eb) => ({
            name: eb.ref('excluded.name'),
            measure: eb.ref('excluded.measure'),
            muscle: eb.ref('excluded.muscle'),
            otherMuscles: eb.ref('excluded.otherMuscles'),
            equipment: eb.ref('excluded.equipment'),
            visibility: eb.ref('excluded.visibility'),
          })),
        )
        .execute();
    // Every one counts as looked at, the ones Hevy no longer lists too, or they would be asked for at each read.
    if (templates.length)
      await db()
        .updateTable('healthExercises')
        .set({ visibility })
        .where('memberId', '=', c.memberId)
        .where('source', '=', 'hevy')
        .execute();
    const saved = await db()
      .selectFrom('healthExercises')
      .select(['id', 'externalId'])
      .where('memberId', '=', c.memberId)
      .where('source', '=', 'hevy')
      .execute();
    return new Map(saved.map((e) => [e.externalId, e.id]));
  });
}
/** Writes workouts with their exercises, each replacing what was kept of it. */
const save = (
  householdId: string,
  c: DeviceConnection,
  workouts: readonly Kept[],
  exerciseIds: ReadonlyMap<string, string>,
  weightUnit: WeightUnit,
): Promise<void> =>
  system(householdId, async () => {
    const visibility = await visibilityNow(c.id);
    if (!visibility) return;
    const saved = await db()
      .insertInto('healthWorkouts')
      .values(
        workouts.map(({ exercises: _e, ...w }) => ({
          ...w,
          memberId: c.memberId,
          source: 'hevy',
          weightUnit,
          visibility,
        })),
      )
      .onConflict((oc) =>
        oc.columns(['memberId', 'source', 'externalId']).doUpdateSet((eb) => ({
          title: eb.ref('excluded.title'),
          notes: eb.ref('excluded.notes'),
          sport: eb.ref('excluded.sport'),
          measuredOn: eb.ref('excluded.measuredOn'),
          startedAt: eb.ref('excluded.startedAt'),
          endedAt: eb.ref('excluded.endedAt'),
          distanceM: eb.ref('excluded.distanceM'),
          weightUnit: eb.ref('excluded.weightUnit'),
          visibility: eb.ref('excluded.visibility'),
        })),
      )
      .returning(['id', 'externalId'])
      .execute();
    const ids = new Map(saved.map((w) => [w.externalId, w.id]));
    await db()
      .deleteFrom('healthWorkoutExercises')
      .where('workoutId', 'in', [...ids.values()])
      .execute();
    const rows = workouts.flatMap((w) =>
      w.exercises.map((e, position) => ({
        memberId: c.memberId,
        workoutId: ids.get(w.externalId)!,
        exerciseId: exerciseIds.get(e.template)!,
        position,
        superset: e.superset,
        notes: e.notes,
        sets: JSON.stringify(e.sets),
        visibility,
      })),
    );
    for (let i = 0; i < rows.length; i += 500)
      await db()
        .insertInto('healthWorkoutExercises')
        .values(rows.slice(i, i + 500))
        .execute();
  });

import {
  addDays,
  bestSet,
  compareRanks,
  daysBetween,
  liftedIn,
  rankOf,
  sessionsOf,
  weightIn,
  type StoredSet,
  type WeightUnit,
  type WorkoutSet,
  type WorkoutSource,
} from '@lp/shared';
import { z } from 'zod';
import { action, id, page } from '../core/action.ts';
import { notFound } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { num, person, personOf } from './health.ts';

/** Which source is asked first: a tracker on the wrist for the body's figures, the log for what the person wrote. */
const BODY: readonly WorkoutSource[] = ['whoop', 'hevy'],
  LOG: readonly WorkoutSource[] = ['hevy', 'whoop'];
/** What a tracker calls lifting, for a workout no log has the sets of. */
const LIFTS = /functional fitness|weight ?lifting|power ?lifting|strength/i;

interface Row {
  source: WorkoutSource;
  title: string | null;
  sport: string;
  measuredOn: string;
  startedAt: Date;
  endedAt: Date;
}
const inOrder = <T extends { source: WorkoutSource }>(records: readonly T[], order: readonly WorkoutSource[]): T[] =>
  records.toSorted((a, b) => order.indexOf(a.source) - order.indexOf(b.source));
/** What a session is called and when it was: the log's word, but the day of whichever knew where the person was. */
export function headOf(records: readonly Row[]) {
  const log = inOrder(records, LOG)[0]!,
    sport = log.sport.charAt(0).toUpperCase() + log.sport.slice(1);
  return {
    name: log.title ?? sport,
    on: inOrder(records, BODY)[0]!.measuredOn,
    startedAt: log.startedAt,
    endedAt: log.endedAt,
  };
}

/**
 * Everything the caller may see of a person's workouts, oldest first, a session once however many sources recorded it.
 * Each source's rows are its own, so whatever changes in one place shows here with nothing to reconcile. Read whole, as
 * a personal best is one only against everything before it: a few hundred short rows a year.
 */
async function training(memberId: string) {
  const rows = await db()
    .selectFrom('healthWorkouts')
    .select([
      'id',
      'source',
      'title',
      'notes',
      'sport',
      'measuredOn',
      'startedAt',
      'endedAt',
      'strain',
      'energyKcal',
      'averageHeartRate',
      'maxHeartRate',
      'distanceM',
      'altitudeGainM',
      'zoneSeconds',
      'weightUnit',
    ])
    .where('memberId', '=', memberId)
    .orderBy('startedAt')
    .orderBy('id')
    .execute();
  // Not joined: the planner would go through all of a person's rows again for each one.
  const names = new Map(
    (
      await db()
        .selectFrom('healthExercises')
        .select(['id', 'name', 'measure', 'muscle', 'otherMuscles', 'equipment'])
        .where('memberId', '=', memberId)
        .execute()
    ).map((e) => [e.id, e]),
  );
  const done = Map.groupBy(
    names.size
      ? await db()
          .selectFrom('healthWorkoutExercises')
          .select(['workoutId', 'exerciseId', 'superset', 'notes', 'sets'])
          .where('memberId', '=', memberId)
          .orderBy('workoutId')
          .orderBy('position')
          .execute()
      : [],
    (e) => e.workoutId,
  );
  const unit = (rows.findLast((r) => r.weightUnit)?.weightUnit ?? 'lb') as WeightUnit;
  const tops = new Map<string, { rank: number[]; set: WorkoutSet; on: string }>(),
    lasts = new Map<string, { set: WorkoutSet; on: string }>();
  const sessions = sessionsOf(rows.map((r) => ({ ...r, source: r.source as WorkoutSource }))).map((records) => {
    const head = headOf(records),
      body = inOrder(records, BODY),
      first = <T>(get: (r: (typeof records)[number]) => T | null): T | null =>
        body.reduce<T | null>((v, r) => v ?? get(r), null);
    const exercises = inOrder(records, LOG)
      .flatMap((r) => done.get(r.id) ?? [])
      .flatMap((e) => {
        const x = names.get(e.exerciseId);
        if (!x) return [];
        const sets = (e.sets as unknown as StoredSet[]).map(({ weightKg, ...s }): WorkoutSet => ({
          ...s,
          weight: weightKg === null ? null : weightIn(weightKg, unit),
        }));
        const top = bestSet(x.measure, sets);
        return [
          {
            exercise: x,
            notes: e.notes,
            superset: e.superset,
            sets,
            /** Its best set, by index; -1 where none counts. */
            top,
            best: false,
            lifted: liftedIn(x.measure, sets),
            lastTime: lasts.get(x.id) ?? null,
          },
        ];
      });
    // Settled once the whole session is known, so an exercise done twice in it has one best, and no "last time" of the
    // same day.
    for (const list of Map.groupBy(
      exercises.filter((e) => e.top >= 0),
      (e) => e.exercise.id,
    ).values()) {
      const ranked = list.map((e) => ({ e, set: e.sets[e.top]!, rank: rankOf(e.exercise.measure, e.sets[e.top]!)! })),
        best = ranked.reduce((a, b) => (compareRanks(b.rank, a.rank) > 0 ? b : a)),
        exerciseId = best.e.exercise.id,
        before = tops.get(exerciseId);
      if (before) best.e.best = compareRanks(best.rank, before.rank) > 0;
      if (!before || best.e.best) tops.set(exerciseId, { rank: best.rank, set: best.set, on: head.on });
      lasts.set(exerciseId, { set: best.set, on: head.on });
    }
    const sets = exercises.flatMap((e) => e.sets);
    return {
      id: inOrder(records, LOG)[0]!.id,
      ids: records.map((r) => r.id),
      ...head,
      kind: (sets.length ? sets.some((s) => s.reps) : LIFTS.test(records.map((r) => r.sport).join()))
        ? ('lifting' as const)
        : ('cardio' as const),
      minutes: Math.round((head.endedAt.getTime() - head.startedAt.getTime()) / 60_000),
      sources: LOG.filter((s) => records.some((r) => r.source === s)),
      notes: records.map((r) => r.notes).find((n) => n) ?? '',
      strain: first((r) => num(r.strain)),
      energyKcal: first((r) => num(r.energyKcal)),
      averageHeartRate: first((r) => r.averageHeartRate),
      maxHeartRate: first((r) => r.maxHeartRate),
      zoneSeconds: first((r) => r.zoneSeconds),
      distanceM: first((r) => num(r.distanceM)),
      altitudeGainM: first((r) => num(r.altitudeGainM)),
      setCount: sets.length,
      lifted: Math.round(exercises.reduce((sum, e) => sum + e.lifted, 0) * 10) / 10,
      bests: exercises.filter((e) => e.best).length,
      exercises,
    };
  });
  return { unit, sessions, exercises: names, tops, lasts };
}
type Session = Awaited<ReturnType<typeof training>>['sessions'][number];
const inBrief = ({ ids: _i, exercises: _e, notes: _n, zoneSeconds: _z, altitudeGainM: _a, ...s }: Session) => s;
const KIND = z.enum(['lifting', 'cardio']);

/** One exercise's every time, newest first. */
const timesOf = (sessions: readonly Session[], exerciseId: string) =>
  sessions.flatMap((s) => s.exercises.filter((e) => e.exercise.id === exerciseId).map((e) => ({ s, e }))).reverse();

export const healthWorkouts = {
  'health.list_workouts': action({
    summary:
      'A person’s workouts, newest first: name, time, sets, weight lifted, personal bests, and strain, heart rate and calories where a tracker has them. One recorded by both a log (Hevy) and a tracker (Whoop) is listed once. Weights are in the unit given',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, kind: KIND.optional(), ...page }),
    run: async (ctx, i) => {
      const { unit, sessions } = await training(await personOf(ctx, i.memberId));
      return {
        unit,
        workouts: sessions
          .filter((s) => !i.kind || s.kind === i.kind)
          .reverse()
          .slice(i.offset, i.offset + i.limit)
          .map(inBrief),
      };
    },
  }),
  'health.get_workout': action({
    summary:
      'One workout with every exercise and set (weight, reps, distance, seconds), the best set of each exercise the time before, which sets are personal bests, and heart rate zones in seconds, 0 to 5. Heart rate is for the whole workout, never for one exercise',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, id }),
    run: async (ctx, i) => {
      const { unit, sessions } = await training(await personOf(ctx, i.memberId)),
        s = sessions.find((x) => x.ids.includes(i.id));
      if (!s) throw notFound('workout');
      return {
        ...inBrief(s),
        unit,
        notes: s.notes,
        zoneSeconds: s.zoneSeconds,
        altitudeGainM: s.altitudeGainM,
        exercises: s.exercises.map(({ exercise, top, ...e }) => ({
          ...exercise,
          ...e,
          best: e.best ? top : null,
        })),
      };
    },
  }),
  'health.list_exercises': action({
    summary:
      'Every exercise a person has done, with its main muscle, how many workouts had it, and the best set of the last time',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const { unit, sessions, exercises, lasts } = await training(await personOf(ctx, i.memberId)),
        times = new Map<string, { workouts: number; on: string }>();
      for (const s of sessions)
        for (const exerciseId of new Set(s.exercises.map((e) => e.exercise.id)))
          times.set(exerciseId, { workouts: (times.get(exerciseId)?.workouts ?? 0) + 1, on: s.on });
      return {
        unit,
        exercises: [...exercises.values()]
          .flatMap((x) => {
            const t = times.get(x.id);
            return t ? [{ ...x, workouts: t.workouts, lastOn: t.on, last: lasts.get(x.id)?.set ?? null }] : [];
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
  }),
  'health.get_exercise': action({
    summary:
      'One exercise over time: the best set ever, the estimated one-rep max, and every workout that had it with its sets, newest first',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, id }),
    run: async (ctx, i) => {
      const { unit, sessions, exercises, tops, lasts } = await training(await personOf(ctx, i.memberId)),
        x = exercises.get(i.id);
      if (!x) throw notFound('exercise');
      const top = tops.get(x.id);
      return {
        ...x,
        unit,
        best: top ? { set: top.set, on: top.on } : null,
        last: lasts.get(x.id) ?? null,
        times: timesOf(sessions, x.id).map(({ s, e }) => ({
          workoutId: s.id,
          workout: s.name,
          on: s.on,
          sets: e.sets,
          best: e.best ? e.top : null,
          lifted: e.lifted,
          top: e.top < 0 ? null : e.sets[e.top]!,
          oneRepMax: x.measure === 'weight_reps' && e.top >= 0 ? rankOf(x.measure, e.sets[e.top]!)![0]! : null,
        })),
      };
    },
  }),
  'health.workout_trends': action({
    summary:
      'A person’s training over time: workouts and weight lifted each week (weeks start on Monday), sets for each main muscle in the last 28 days, and the newest personal bests',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      weeks: z.number().int().min(4).max(104).default(13).describe('How many weeks back, this one included'),
    }),
    run: async (ctx, i) => {
      const { unit, sessions } = await training(await personOf(ctx, i.memberId)),
        now = await today(),
        // 1970-01-05 was a Monday.
        monday = addDays(now, -(((daysBetween('1970-01-05', now) % 7) + 7) % 7)),
        muscles = new Map<string, number>();
      for (const e of sessions.filter((s) => s.on > addDays(now, -28)).flatMap((s) => s.exercises)) {
        const sets = e.sets.filter((s) => s.kind !== 'warmup').length;
        if (sets) muscles.set(e.exercise.muscle ?? 'other', (muscles.get(e.exercise.muscle ?? 'other') ?? 0) + sets);
      }
      return {
        unit,
        total: sessions.length,
        weeks: Array.from({ length: i.weeks }, (_, n) => {
          const on = addDays(monday, (n - i.weeks + 1) * 7),
            here = sessions.filter((s) => s.on >= on && s.on < addDays(on, 7));
          return {
            on,
            lifting: here.filter((s) => s.kind === 'lifting').length,
            cardio: here.filter((s) => s.kind === 'cardio').length,
            lifted: Math.round(here.reduce((sum, s) => sum + s.lifted, 0)),
          };
        }),
        muscles: [...muscles].map(([muscle, sets]) => ({ muscle, sets })).sort((a, b) => b.sets - a.sets),
        bests: sessions
          .toReversed()
          .flatMap((s) =>
            s.exercises
              .filter((e) => e.best)
              .map((e) => ({
                exerciseId: e.exercise.id,
                name: e.exercise.name,
                measure: e.exercise.measure,
                on: s.on,
                set: e.sets[e.top]!,
              })),
          )
          .slice(0, 8),
      };
    },
  }),
};

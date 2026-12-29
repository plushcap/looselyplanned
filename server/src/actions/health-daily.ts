import { addDays, average, byWeek, isFitness, sameUnit } from '@lp/shared';
import { z } from 'zod';
import { action, page } from '../core/action.ts';
import { forbidden } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { key, num, person, personOf } from './health.ts';

/** How far back a marker's usual value looks: the days before its latest one. */
const BASELINE_DAYS = 30;

const round = (v: number) => Math.round(v * 100) / 100;
/** Two of a marker on one day (two cycles, a reading by hand) add up, or give the day's least or most, as the marker says. */
const ofDay = (values: number[], how: string | null): number =>
  how === 'daily_sum'
    ? values.reduce((a, b) => a + b, 0)
    : how === 'daily_min'
      ? Math.min(...values)
      : how === 'daily_max'
        ? Math.max(...values)
        : average(values);

/**
 * What a tracker, a scale or a cuff measured, one value a marker a day, from the two places it is kept: the readings a
 * connected tracker brings in, and results, where an imported tracker's history and anything added by hand are. On a day
 * with both, the reading counts. A result counts only as a number in its marker's unit: not text, a bound such as
 * "<0.2", or a value in another unit that was never converted. Given two dates, only the days from one to the other.
 */
export async function measuredDays(
  memberId: string,
  markers: { id: string; domain: string; unit: string | null; defaultAggregation: string | null }[],
  between?: { from: string; to: string },
) {
  const all = markers.map((m) => m.id),
    fitness = markers.filter((m) => isFitness(m.domain)).map((m) => m.id);
  // The markers aren't joined: the planner would go through all of a person's results again for each one.
  const [readings, results] = await Promise.all([
    all.length
      ? db()
          .selectFrom('healthReadings')
          .select(['biomarkerId', 'measuredOn as on', 'value', 'source'])
          .where('memberId', '=', memberId)
          .where('biomarkerId', 'in', all)
          .$if(!!between, (q) => q.where('measuredOn', '>=', between!.from).where('measuredOn', '<=', between!.to))
          .execute()
      : [],
    fitness.length
      ? db()
          .selectFrom('healthResults as r')
          .innerJoin('healthTests as t', 't.id', 'r.testId')
          .select([
            'r.biomarkerId',
            't.collectedOn as on',
            'r.valueNumeric',
            'r.valueCanonical',
            'r.unit',
            'r.comparator',
          ])
          .where('r.memberId', '=', memberId)
          .where('t.deletedAt', 'is', null)
          .where('r.biomarkerId', 'in', fitness)
          .$if(!!between, (q) =>
            q.where('t.collectedOn', '>=', between!.from).where('t.collectedOn', '<=', between!.to),
          )
          .execute()
      : [],
  ]);
  const read = Map.groupBy(readings, (r) => r.biomarkerId),
    resulted = Map.groupBy(results, (r) => r.biomarkerId);
  return markers.map((m) => {
    const days = new Map<string, number>(),
      fill = (rows: { on: string; value: number }[]) => {
        for (const [on, list] of Map.groupBy(rows, (r) => r.on))
          days.set(
            on,
            round(
              ofDay(
                list.map((r) => r.value),
                m.defaultAggregation,
              ),
            ),
          );
      },
      mine = read.get(m.id) ?? [],
      other = resulted.get(m.id) ?? [];
    fill(
      other.flatMap((r) => {
        const value = num(r.valueCanonical) ?? (sameUnit(r.unit, m.unit) ? num(r.valueNumeric) : null);
        return value === null || (r.comparator ?? 'eq') !== 'eq' ? [] : [{ on: r.on, value }];
      }),
    );
    fill(mine.map((r) => ({ on: r.on, value: num(r.value)! })));
    const list = [...days].map(([on, value]) => ({ on, value })).sort((a, b) => (a.on < b.on ? -1 : 1)),
      whoop = mine.reduce<string | null>(
        (least, r) => (r.source === 'whoop' && (!least || r.on < least) ? r.on : least),
        null,
      );
    return {
      days: list,
      // Where Whoop's days start, when something else measured it before: the two don't always agree.
      whoopFrom: whoop && list[0]!.on < whoop ? whoop : null,
      latestOther: other.reduce<string | null>((last, r) => (!last || r.on > last ? r.on : last), null),
    };
  });
}
export const healthDaily = {
  'health.daily': action({
    summary:
      'A person’s fitness data (recovery, HRV, resting heart rate, sleep, strain, steps, weight) from every tracker and by hand: each marker’s days in the range, its latest value ever and the usual value over the 30 days before that. Check the latest value’s date: a marker nothing measures any more has an old one and no days',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      days: z.number().int().min(7).max(36_500).default(90).describe('How many days back. 90 if left out.'),
      by: z
        .enum(['day', 'week'])
        .default('day')
        .describe('week gives the average of each week, on its Monday: better for a year or more'),
      key: key.optional().describe('Only this marker'),
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId),
        now = await today(),
        start = addDays(now, -i.days);
      const markers = await db()
        .selectFrom('healthBiomarkers')
        .select([
          'id',
          'key',
          'name',
          'category',
          'direction',
          'domain',
          'active',
          'defaultAggregation',
          'canonicalUnit as unit',
        ])
        .$if(i.key !== undefined, (q) => q.where('key', '=', i.key!))
        .where('deletedAt', 'is', null)
        .orderBy('name')
        .execute();
      const found = (await measuredDays(memberId, markers)).map((d, n) => ({ ...d, m: markers[n]! })),
        named = ({ m }: (typeof found)[number]) => ({ id: m.id, key: m.key, name: m.name });
      return {
        memberId,
        from: start,
        to: now,
        by: i.by,
        markers: found
          .filter((f) => f.days.length)
          .map(({ m, days: all, whoopFrom }) => {
            const latest = all.at(-1)!,
              before = all.filter((d) => d.on < latest.on && d.on >= addDays(latest.on, -BASELINE_DAYS)),
              shown = all.filter((d) => d.on >= start);
            return {
              id: m.id,
              key: m.key,
              name: m.name,
              category: m.category,
              direction: m.direction,
              unit: m.unit,
              latest,
              usual: before.length ? round(average(before.map((d) => d.value))) : null,
              whoopFrom,
              days: i.by === 'week' ? byWeek(shown).map((d) => ({ ...d, value: round(d.value) })) : shown,
            };
          }),
        // Written down, but never as a number that can be drawn: health.get_biomarker has the results.
        notNumeric: found
          .filter((f) => !f.days.length && f.latestOther)
          .map((f) => ({ ...named(f), latestOn: f.latestOther! })),
        notMeasured: found
          .filter((f) => !f.days.length && !f.latestOther && f.m.active && isFitness(f.m.domain))
          .map(named),
      };
    },
  }),
  'health.list_workouts': action({
    summary: 'A person’s workouts from a tracker, newest first: sport, time, strain, heart rate, calories, distance',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, ...page }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const rows = await db()
        .selectFrom('healthWorkouts')
        .select([
          'id',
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
          'source',
          'visibility',
        ])
        .where('memberId', '=', memberId)
        .orderBy('startedAt', 'desc')
        .orderBy('id')
        .limit(i.limit)
        .offset(i.offset)
        .execute();
      return rows.map((w) => ({
        ...w,
        strain: num(w.strain),
        energyKcal: num(w.energyKcal),
        distanceM: num(w.distanceM),
        altitudeGainM: num(w.altitudeGainM),
      }));
    },
  }),
  'health.delete_device_data': action({
    summary:
      'Delete every daily reading and workout a tracker brought in for you. While it is connected, it keeps bringing in new days.',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ source: z.enum(['whoop']) }),
    ownOnly: () => true,
    run: async (ctx, i) => {
      if (ctx.access.health !== 'all' && ctx.access.health !== 'own') throw forbidden();
      const readings = await db()
        .deleteFrom('healthReadings')
        .where('memberId', '=', ctx.memberId)
        .where('source', '=', i.source)
        .executeTakeFirst();
      const workouts = await db()
        .deleteFrom('healthWorkouts')
        .where('memberId', '=', ctx.memberId)
        .where('source', '=', i.source)
        .executeTakeFirst();
      return { readings: Number(readings.numDeletedRows), workouts: Number(workouts.numDeletedRows) };
    },
  }),
};

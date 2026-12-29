import { FITNESS_DOMAINS, addDays, average, byWeek } from '@lp/shared';
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { action, page } from '../core/action.ts';
import { forbidden } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { key, num, person, personOf } from './health.ts';

/** How far back a marker's usual value looks: the days before its latest one. */
const BASELINE_DAYS = 30;

/**
 * A result's value in its marker's unit. Nothing when it is in another unit and was never converted, when it is only
 * text, or when it is a bound such as "<0.2", which isn't a measurement.
 */
const IN_UNIT = sql<string | null>`case when coalesce(r.comparator, 'eq') = 'eq' then coalesce(r.value_canonical,
  case when r.unit is null or b.canonical_unit is null or r.unit = b.canonical_unit then r.value_numeric end) end`;
const round = (v: number) => Math.round(v * 100) / 100;
/** Two of a marker on one day (two cycles, a reading by hand) add up, or give the day's least or most, as the marker says. */
const ofDay = (value: RawBuilder<unknown>) =>
  sql<string | null>`case b.default_aggregation when 'daily_sum' then sum(${value}) when 'daily_min' then min(${value})
    when 'daily_max' then max(${value}) else avg(${value}) end`;

/**
 * What a tracker, a scale or a cuff measured, one value a marker a day, from the two places it is kept: the readings a
 * connected tracker brings in, and results, where an imported tracker's history and anything added by hand are. On a day
 * with both, the reading counts.
 */
async function fitnessDays(memberId: string) {
  const [readings, results] = await Promise.all([
    db()
      .selectFrom('healthReadings as r')
      .innerJoin('healthBiomarkers as b', 'b.id', 'r.biomarkerId')
      .select([
        'b.id',
        'r.measuredOn as on',
        ofDay(sql.ref('r.value')).as('value'),
        sql<boolean>`bool_or(r.source = 'whoop')`.as('whoop'),
      ])
      .where('r.memberId', '=', memberId)
      .groupBy(['b.id', 'r.measuredOn'])
      .execute(),
    db()
      .selectFrom('healthResults as r')
      .innerJoin('healthTests as t', 't.id', 'r.testId')
      .innerJoin('healthBiomarkers as b', 'b.id', 'r.biomarkerId')
      .select(['b.id', 't.collectedOn as on', ofDay(IN_UNIT).as('value')])
      .where('r.memberId', '=', memberId)
      .where('t.deletedAt', 'is', null)
      .where('b.domain', 'in', FITNESS_DOMAINS)
      .groupBy(['b.id', 't.collectedOn'])
      .execute(),
  ]);
  const markers = new Map<string, { days: Map<string, number>; whoopFrom: string | null }>();
  const of = (id: string) => {
    let m = markers.get(id);
    if (!m) markers.set(id, (m = { days: new Map(), whoopFrom: null }));
    return m;
  };
  const other = new Map<string, string>();
  for (const r of results)
    if (r.value !== null) of(r.id).days.set(r.on, round(num(r.value)!));
    else if (r.on > (other.get(r.id) ?? '')) other.set(r.id, r.on);
  for (const r of readings) {
    const m = of(r.id);
    m.days.set(r.on, round(num(r.value)!));
    if (r.whoop && (!m.whoopFrom || r.on < m.whoopFrom)) m.whoopFrom = r.on;
  }
  const measured = new Map(
    [...markers].map(([id, m]) => {
      const days = [...m.days].map(([on, value]) => ({ on, value })).sort((a, b) => (a.on < b.on ? -1 : 1));
      return [id, { days, whoopFrom: m.whoopFrom && days[0]!.on < m.whoopFrom ? m.whoopFrom : null }];
    }),
  );
  return { measured, other };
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
      days: z.number().int().min(7).max(3650).default(90).describe('How many days back. 90 if left out.'),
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
      const [{ measured, other }, markers] = await Promise.all([
        fitnessDays(memberId),
        db()
          .selectFrom('healthBiomarkers')
          .select(['id', 'key', 'name', 'category', 'direction', 'canonicalUnit as unit'])
          .$if(i.key !== undefined, (q) => q.where('key', '=', i.key!))
          .where('deletedAt', 'is', null)
          .orderBy('name')
          .execute(),
      ]);
      return {
        memberId,
        from: start,
        to: now,
        by: i.by,
        markers: markers
          .filter((m) => measured.has(m.id))
          .map((m) => {
            const { days: all, whoopFrom } = measured.get(m.id)!,
              latest = all.at(-1)!,
              before = all.filter((d) => d.on < latest.on && d.on >= addDays(latest.on, -BASELINE_DAYS)),
              shown = all.filter((d) => d.on >= start);
            return {
              ...m,
              latest,
              usual: before.length ? round(average(before.map((d) => d.value))) : null,
              // Where Whoop's days start, when something else measured it before: the two don't always agree.
              whoopFrom,
              days: i.by === 'week' ? byWeek(shown).map((d) => ({ ...d, value: round(d.value) })) : shown,
            };
          }),
        // Written down, but never as a number that can be drawn: health.get_biomarker has the results.
        notNumeric: markers
          .filter((m) => other.has(m.id) && !measured.has(m.id))
          .map((m) => ({ id: m.id, key: m.key, name: m.name, latestOn: other.get(m.id)! })),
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

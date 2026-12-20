import { addDays } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, page } from '../core/action.ts';
import { forbidden } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { num, person, personOf } from './health.ts';

/** How far back a marker's usual value looks: the days before its latest one. */
const BASELINE_DAYS = 30;

/**
 * Daily readings: what a tracker such as Whoop brings in each day. One value a marker a day (the day's average where
 * there are more), the latest, and the person's own usual value over the month before it, to compare with.
 */
export const healthDaily = {
  'health.daily': action({
    summary:
      'A person’s daily readings from a tracker (recovery, HRV, resting heart rate, sleep, strain, steps): each marker’s days, latest value and 30-day usual value',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      days: z.number().int().min(7).max(3650).default(90).describe('How many days back. 90 if left out.'),
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId),
        now = await today(),
        from = addDays(now, -(i.days + BASELINE_DAYS));
      const rows = await db()
        .selectFrom('healthReadings as r')
        .innerJoin('healthBiomarkers as b', 'b.id', 'r.biomarkerId')
        .select([
          'b.id',
          'b.key',
          'b.name',
          'b.category',
          'b.direction',
          'b.canonicalUnit as unit',
          'r.measuredOn as on',
          // Two of a marker on one day (two cycles, a reading by hand) add up, or give the day's least or most, as the marker says.
          sql<string>`case b.default_aggregation when 'daily_sum' then sum(r.value) when 'daily_min' then min(r.value)
            when 'daily_max' then max(r.value) else avg(r.value) end`.as('value'),
        ])
        .where('r.memberId', '=', memberId)
        .where('r.measuredOn', '>=', from)
        .groupBy(['b.id', 'r.measuredOn'])
        .orderBy('b.name')
        .orderBy('r.measuredOn')
        .execute();
      const start = addDays(now, -i.days);
      const markers = new Map<
        string,
        {
          id: string;
          key: string | null;
          name: string;
          category: string;
          direction: string | null;
          unit: string | null;
          days: { on: string; value: number }[];
        }
      >();
      for (const r of rows) {
        let m = markers.get(r.id);
        if (!m) {
          const { on: _on, value: _value, ...rest } = r;
          m = { ...rest, days: [] };
          markers.set(r.id, m);
        }
        m.days.push({ on: r.on, value: Math.round(num(r.value)! * 100) / 100 });
      }
      return {
        memberId,
        from: start,
        to: now,
        markers: [...markers.values()]
          .map(({ days, ...m }) => {
            const latest = days.at(-1)!,
              before = days.filter((d) => d.on < latest.on && d.on >= addDays(latest.on, -BASELINE_DAYS));
            const usual = before.length
              ? Math.round((before.reduce((s, d) => s + d.value, 0) / before.length) * 100) / 100
              : null;
            return { ...m, latest, usual, days: days.filter((d) => d.on >= start) };
          })
          .filter((m) => m.days.length),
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

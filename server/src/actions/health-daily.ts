import { addDays, average, bodyMeasure, byWeek, inUnit, inUnitOrOwn, isFitness, resultIn } from '@lp/shared';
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
 * with both, the reading counts. From the first day on a Withings scale, what Whoop says of the same marker doesn't: its
 * weight is the one typed into its profile, the same every day. A result counts only as a number that is in its marker's
 * unit or can be turned into it: not text, or a bound such as "<0.2". Given two dates, only the days from one to the
 * other. `as` asks for a unit other than the marker's own.
 */
export async function measuredDays(
  memberId: string,
  markers: { id: string; domain: string; unit: string | null; defaultAggregation: string | null; as?: string }[],
  between?: { from: string; to: string },
) {
  const all = markers.map((m) => m.id),
    fitness = markers.filter((m) => isFitness(m.domain)).map((m) => m.id);
  // The markers aren't joined: the planner would go through all of a person's results again for each one.
  const [readings, results] = await Promise.all([
    all.length
      ? db()
          .selectFrom('healthReadings')
          .select(['biomarkerId', 'measuredOn as on', 'value', 'unit', 'source', 'device'])
          .where('memberId', '=', memberId)
          .where('biomarkerId', 'in', all)
          .$if(!!between, (q) => q.where('measuredOn', '>=', between!.from).where('measuredOn', '<=', between!.to))
          .orderBy('measuredOn')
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
            'r.canonicalUnit',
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
      other = resulted.get(m.id) ?? [],
      // The unit a result was kept in, which the household may have changed the marker's from since.
      keptIn = (r: (typeof other)[number]) => (r.valueCanonical !== null ? r.canonicalUnit : r.unit) || m.unit,
      // A marker without a unit is in that of its newest reading, else of its newest result.
      newest = other.filter(keptIn).toSorted((a, b) => (a.on < b.on ? 1 : -1))[0],
      unit = m.as || m.unit || mine.at(-1)?.unit || (newest && keptIn(newest)) || null;
    const wrote = other.flatMap((r) => {
        const value = num(r.valueNumeric),
          valueCanonical = num(r.valueCanonical);
        if ((value === null && valueCanonical === null) || (r.comparator ?? 'eq') !== 'eq') return [];
        const all = {
          value,
          unit: r.unit || (valueCanonical === null ? m.unit : null),
          valueCanonical,
          canonicalUnit: r.canonicalUnit || m.unit,
        };
        return [{ on: r.on, unit: keptIn(r), value: resultIn(all, unit) }];
      }),
      inIt = (rows: { on: string; value: number | null }[]) =>
        rows.flatMap(({ on, value }) => (value === null ? [] : [{ on, value }]));
    fill(inIt(wrote));
    const weighedFrom = mine.find((r) => r.source === 'withings')?.on,
      counted = mine.filter((r) => r.source !== 'whoop' || !weighedFrom || r.on < weighedFrom);
    // One from before the household changed the marker's unit is in the old one.
    const turned = counted.map((r) => ({ on: r.on, unit: r.unit, value: inUnit(num(r.value)!, r.unit, unit) }));
    fill(inIt(turned));
    const list = [...days].map(([on, value]) => ({ on, value })).sort((a, b) => (a.on < b.on ? -1 : 1)),
      firsts = new Map<string, string>();
    for (const r of counted) {
      // A weight typed in at Withings has no scale to name.
      const name = r.device ?? (r.source === 'whoop' ? 'Whoop' : null);
      if (name && !firsts.has(name)) firsts.set(name, r.on);
    }
    return {
      days: list,
      unit,
      /** The unit of what is left out because they can't be turned into the marker's. */
      otherUnit: [...wrote, ...turned].findLast((r) => r.value === null)?.unit ?? null,
      // Where a tracker or a scale took over from what measured it before: no two quite agree.
      takeovers: [...firsts].map(([name, on]) => ({ name, on })).filter((t) => list[0] && t.on > list[0].on),
      latestOther: other.reduce<string | null>((last, r) => (!last || r.on > last ? r.on : last), null),
    };
  });
}
export const healthDaily = {
  'health.daily': action({
    summary:
      'A person’s fitness data (recovery, HRV, resting heart rate, sleep, strain, steps, weight) from every tracker and by hand: each marker’s days in the range, its latest value ever and the usual value over the 30 days before that. Check the latest value’s date: a marker nothing measures any more has an old one and no days. Agents are never shown what Withings measured, so a weight or body measure that is old or missing here may only be hidden',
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
      tab: z
        .enum(['fitness', 'body'])
        .optional()
        .describe('body: only weight and what a body is made of. fitness: only the rest'),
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
        .$if(i.tab !== undefined, (q) => q.where('domain', i.tab === 'body' ? '=' : '!=', 'body_composition'))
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
          .map(({ m, days: all, takeovers, unit }) => {
            const latest = all.at(-1)!,
              before = all.filter((d) => d.on < latest.on && d.on >= addDays(latest.on, -BASELINE_DAYS)),
              shown = all.filter((d) => d.on >= start);
            return {
              id: m.id,
              key: m.key,
              name: m.name,
              category: m.category,
              direction: m.direction,
              unit,
              latest,
              usual: before.length ? round(average(before.map((d) => d.value))) : null,
              takeovers,
              days: i.by === 'week' ? byWeek(shown).map((d) => ({ ...d, value: round(d.value) })) : shown,
            };
          }),
        // Written down, but never as a number that can be drawn: health.get_biomarker has the results.
        notNumeric: found
          .filter((f) => !f.days.length && f.latestOther && !f.otherUnit)
          .map((f) => ({ ...named(f), latestOn: f.latestOther! })),
        // Measured, but in a unit that can't be turned into the one the marker is set to: its unit has to be mended.
        otherUnit: found
          .filter((f) => f.otherUnit)
          .map((f) => ({ ...named(f), unit: f.unit!, measuredIn: f.otherUnit!, isSet: !!f.m.unit })),
        notMeasured: found
          .filter((f) => !f.days.length && !f.latestOther && !f.otherUnit && f.m.active && isFitness(f.m.domain))
          .map(named),
      };
    },
  }),
  'health.list_weigh_ins': action({
    summary: 'Every time a person stood on their Withings scale, newest first, with all it measured',
    area: 'health',
    effect: 'read',
    // The policy hides these from agents: an open tool would tell one that there are none.
    mcp: 'app_only',
    input: z.strictObject({ ...person, ...page }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const mine = () =>
        db().selectFrom('healthReadings').where('memberId', '=', memberId).where('source', '=', 'withings');
      // One more than asked for: the last one shown is compared with the one before it.
      const times = await mine()
        .select(['externalId', 'measuredOn', 'measuredAt', 'timeZone', 'device'])
        .groupBy(['externalId', 'measuredOn', 'measuredAt', 'timeZone', 'device'])
        .orderBy('measuredAt', 'desc')
        .orderBy('externalId', 'desc')
        .limit(i.limit + 1)
        .offset(i.offset)
        .execute();
      const values = times.length
        ? await mine()
            .innerJoin('healthBiomarkers as b', 'b.id', 'healthReadings.biomarkerId')
            .select([
              'healthReadings.externalId',
              'b.key',
              'b.name',
              'healthReadings.value',
              'healthReadings.unit',
              'b.canonicalUnit',
            ])
            .where('b.deletedAt', 'is', null)
            .where(
              'healthReadings.externalId',
              'in',
              times.map((t) => t.externalId!),
            )
            .execute()
        : [];
      const by = Map.groupBy(values, (v) => v.externalId),
        weighIns = times.map((t) => ({
          id: t.externalId!,
          on: t.measuredOn,
          at: t.measuredAt!,
          timeZone: t.timeZone,
          scale: t.device,
          measures: (by.get(t.externalId) ?? []).map((v) => ({
            key: bodyMeasure(v),
            ...inUnitOrOwn(num(v.value)!, v.unit, v.canonicalUnit),
          })),
        }));
      const weight = (n: number) => weighIns[n]?.measures.find((m) => m.key === 'weight');
      return weighIns.slice(0, i.limit).map((w, n) => {
        const now = weight(n),
          before = weight(n + 1);
        return { ...w, change: now && before && now.unit === before.unit ? round(now.value - before.value) : null };
      });
    },
  }),
  'health.delete_device_data': action({
    summary:
      'Delete every daily reading and workout one tracker brought in for you. What another one recorded of the same workout stays. While it is connected, it keeps bringing in new days.',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ source: z.enum(['whoop', 'hevy', 'withings']) }),
    ownOnly: () => true,
    // Asked before any request for approval is made: what an agent can't see, nobody can let it delete.
    consent: (_ctx, i) => {
      if (i.source === 'withings') throw forbidden('An agent can’t delete what Withings brought in.');
      return null;
    },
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
      // Nothing names them once their workouts are gone.
      if (i.source === 'hevy')
        await db()
          .deleteFrom('healthExercises')
          .where('memberId', '=', ctx.memberId)
          .where('source', '=', i.source)
          .execute();
      return { readings: Number(readings.numDeletedRows), workouts: Number(workouts.numDeletedRows) };
    },
  }),
};

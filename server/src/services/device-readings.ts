import { BODY_MEASURES, isFitness, plainUnit, sameUnit } from '@lp/shared';
import { sql } from 'kysely';
import { db } from '../db/db.ts';
import { system, visibilityNow, type DeviceConnection } from './devices.ts';

// Readings from any tracker: the marker of the household's catalogue each one is kept under, in the unit the household
// keeps it in.

/** A marker a tracker feeds, as it is made where the household has none. */
export interface FedMarker {
  name: string;
  unit: string | null;
  category: string;
  domain: string;
  direction: string;
  agg: string;
}
/** A person's weight, which Whoop and Withings both feed. */
export const BODY_WEIGHT = {
  name: BODY_MEASURES.weight,
  unit: 'lb',
  category: 'body_composition',
  domain: 'body_composition',
  direction: 'in_range',
  agg: 'point',
} as const satisfies FedMarker;
export interface DeviceReading<K extends string> {
  key: K;
  /** The provider's own id for the record it is from. */
  externalId: string;
  measuredOn: string;
  measuredAt: Date;
  value: number;
  /** The unit it is in, where that isn't its marker's own. */
  unit?: string;
  /** The time zone it was measured in, where the provider says. */
  timeZone?: string | null;
  /** The device that measured it, where the provider says. */
  device?: string | null;
}
export type MarkerIds<K extends string> = Map<K, { id: string; unit: string | null }>;

/** The catalogue's marker for each key, made where the household has none: by key, else by name, as an import matches. */
export async function markerIds<K extends string>(
  markers: Record<K, FedMarker>,
  description: string,
): Promise<MarkerIds<K>> {
  const keys = Object.keys(markers) as K[];
  // Two first reads at once would each make the same marker, and one of them would fail.
  await sql`select pg_advisory_xact_lock(hashtext('lp-markers'))`.execute(db());
  const found = await db()
    .selectFrom('healthBiomarkers')
    .select(['id', 'key', 'name', 'domain', 'canonicalUnit'])
    .where('deletedAt', 'is', null)
    .where((eb) =>
      eb.or([
        eb('key', 'in', keys),
        eb(
          sql`lower(name)`,
          'in',
          keys.map((k) => markers[k].name.toLowerCase()),
        ),
      ]),
    )
    .execute();
  const out: MarkerIds<K> = new Map();
  for (const k of keys) {
    const m = markers[k];
    const hit = found.find((f) => f.key === k) ?? found.find((f) => f.name.toLowerCase() === m.name.toLowerCase());
    if (hit) {
      out.set(k, { id: hit.id, unit: hit.canonicalUnit });
      // Added by hand among the rest of Fitness, before what a scale measures had a tab of its own.
      if (m.domain === 'body_composition' && hit.domain !== m.domain && isFitness(hit.domain))
        await db().updateTable('healthBiomarkers').set({ domain: m.domain }).where('id', '=', hit.id).execute();
      continue;
    }
    // Every mass in the unit the household weighs in.
    const weighs = m.unit === 'lb' ? out.get('weight' as K)?.unit : null,
      unit = weighs && sameUnit(weighs, 'kg') ? 'kg' : m.unit;
    const row = await db()
      .insertInto('healthBiomarkers')
      .values({
        key: k,
        name: m.name,
        domain: m.domain,
        category: m.category,
        canonicalUnit: unit,
        cadence: 'daily',
        defaultAggregation: m.agg,
        baselineType: 'personal_baseline',
        direction: m.direction,
        description,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    out.set(k, { id: row.id, unit });
  }
  return out;
}
const round = (v: number, places = 100) => Math.round(v * places) / places;
/** How a value goes from one unit to another. Each has its way back, for a household that changes its mind. */
const TURNS: Record<string, (v: number) => number> = {
  'c f': (v) => round((v * 9) / 5 + 32),
  'f c': (v) => round(((v - 32) * 5) / 9),
  'lb kg': (v) => round(v / 2.20462),
  // As a scale shows it.
  'kg lb': (v) => round(v * 2.20462, 10),
  'min h': (v) => round(v / 60),
  'h min': (v) => round(v * 60),
  'kcal kj': (v) => round(v * 4.184),
  'kj kcal': (v) => round(v / 4.184),
};
/** A tracker's value in the catalogue's unit, where the household keeps that marker in another one; null when there's no way. */
export function inUnit(value: number, from: string | null, to: string | null): number | null {
  if (!from || !to || sameUnit(from, to)) return value;
  return TURNS[`${plainUnit(from)} ${plainUnit(to)}`]?.(value) ?? null;
}

const CHUNK = 500;
/**
 * Saves a tracker's readings, each under the visibility the person has chosen by then. One that was there is updated.
 * One that can't be turned into the marker's unit keeps its own: what reads them says so, and shows it once that is mended.
 */
export async function saveReadings<K extends string>(
  householdId: string,
  c: DeviceConnection,
  source: 'whoop' | 'withings',
  readings: readonly DeviceReading<K>[],
  fed: Record<K, FedMarker>,
  markers: MarkerIds<K>,
): Promise<void> {
  const rows = readings.map((r) => {
    const m = markers.get(r.key)!,
      own = r.unit ?? fed[r.key].unit,
      unit = m.unit ?? fed[r.key].unit,
      value = inUnit(r.value, own, unit);
    return value === null ? { r, m, unit: own, value: r.value } : { r, m, unit, value };
  });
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
            unit,
            source,
            account: c.account,
            externalId: r.externalId,
            device: r.device ?? null,
            timeZone: r.timeZone ?? null,
            visibility,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns(['memberId', 'source', 'externalId', 'biomarkerId'])
            .doUpdateSet((eb) => ({
              measuredOn: eb.ref('excluded.measuredOn'),
              measuredAt: eb.ref('excluded.measuredAt'),
              value: eb.ref('excluded.value'),
              unit: eb.ref('excluded.unit'),
              device: eb.ref('excluded.device'),
              timeZone: eb.ref('excluded.timeZone'),
              account: eb.ref('excluded.account'),
              visibility: eb.ref('excluded.visibility'),
            }))
            // Each read lists the last days again: a row that says the same already isn't written again.
            .where(
              sql<boolean>`(health_readings.measured_on, health_readings.measured_at, health_readings.value, health_readings.unit, health_readings.device, health_readings.time_zone, health_readings.visibility, health_readings.account)
              IS DISTINCT FROM (excluded.measured_on, excluded.measured_at, excluded.value, excluded.unit, excluded.device, excluded.time_zone, excluded.visibility, excluded.account)`,
            ),
        )
        .execute();
    });
}

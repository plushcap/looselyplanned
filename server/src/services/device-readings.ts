import { sameUnit } from '@lp/shared';
import { sql } from 'kysely';
import { logger } from '../core/logger.ts';
import { db } from '../db/db.ts';
import { system, visibilityNow } from './devices.ts';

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
  name: 'Body Weight',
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
      // Added by hand on the Fitness tab, before what a scale measures had a tab of its own.
      if (m.domain === 'body_composition' && hit.domain === 'fitness')
        await db().updateTable('healthBiomarkers').set({ domain: m.domain }).where('id', '=', hit.id).execute();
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
        description,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    out.set(k, { id: row.id, unit: m.unit });
  }
  return out;
}
/** A tracker's value in the catalogue's unit, where the household keeps that marker in another one; null when there's no way. */
export function inUnit(value: number, from: string | null, to: string | null): number | null {
  const round = (v: number, places = 100) => Math.round(v * places) / places;
  if (!to || sameUnit(from, to)) return value;
  if (from === 'C' && to === 'F') return round((value * 9) / 5 + 32);
  if (from === 'lb' && to === 'kg') return round(value / 2.20462);
  // As a scale shows it.
  if (from === 'kg' && to === 'lb') return round(value * 2.20462, 10);
  if (from === 'min' && to === 'h') return round(value / 60);
  if (from === 'kcal' && to === 'kJ') return round(value * 4.184);
  return null;
}

const CHUNK = 500;
/**
 * Saves a tracker's readings, each under the visibility the person has chosen by then. One that was there is updated.
 * A marker the household keeps in a unit the tracker's can't be turned into is left alone rather than mislabelled.
 */
export async function saveReadings<K extends string>(
  householdId: string,
  c: { id: string; memberId: string },
  source: 'whoop' | 'withings',
  readings: readonly DeviceReading<K>[],
  fed: Record<K, FedMarker>,
  markers: MarkerIds<K>,
): Promise<void> {
  const skipped = new Set<string>();
  const rows = readings.flatMap((r) => {
    const m = markers.get(r.key)!,
      unit = r.unit ?? fed[r.key].unit,
      value = inUnit(r.value, unit, m.unit);
    if (value !== null) return [{ r, m, unit, value }];
    skipped.add(r.key);
    return [];
  });
  if (skipped.size) logger.warn({ markers: [...skipped], source }, 'Readings left out: the marker keeps another unit');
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
            source,
            connectionId: c.id,
            externalId: r.externalId,
            device: r.device ?? null,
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
              connectionId: eb.ref('excluded.connectionId'),
              visibility: eb.ref('excluded.visibility'),
            }))
            // Each read lists the last days again: a row that says the same already isn't written again.
            .where(
              sql<boolean>`(health_readings.measured_on, health_readings.measured_at, health_readings.value, health_readings.unit, health_readings.device, health_readings.visibility, health_readings.connection_id)
              IS DISTINCT FROM (excluded.measured_on, excluded.measured_at, excluded.value, excluded.unit, excluded.device, excluded.visibility, excluded.connection_id)`,
            ),
        )
        .execute();
    });
}

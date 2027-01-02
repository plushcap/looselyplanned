import { createHash } from 'node:crypto';
import { ASSET_AREAS, LOOK_BACK, mi, mileageOn, type AssetKind, type Mileage, type Reading } from '@lp/shared';
import { sql, type Selectable } from 'kysely';
import { requireAccess, requireWriteScope, type Ctx } from '../core/context.ts';
import { invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import type { Assets } from '../db/schema.generated.ts';

/** A car, a house, or other stuff of the household: one table, each with pages of its own. */
export type Asset = Omit<Selectable<Assets>, 'kind'> & { kind: AssetKind };
const CALLED: Record<AssetKind, string> = { auto: 'car', house: 'house', stuff: 'thing' };
/** For an action on any of the three, whose area is known only once it is found. The policies say the same. */
export function mayChange(ctx: Ctx, { kind }: { kind: AssetKind }): void {
  requireAccess(ctx, ASSET_AREAS[kind], 'change');
  requireWriteScope(ctx, ASSET_AREAS[kind]);
}

/** Hold these while anything of them changes, so two that change one together are put in order. Always in this order. */
export async function holdAssets(ids: string[]): Promise<void> {
  if (ids.length)
    await db().selectFrom('assets').select('id').where('id', 'in', ids).orderBy('id').forNoKeyUpdate().execute();
}
/** One that is here, of the kind it has to be. To `hold` it keeps others from changing anything of it until this is done. */
export async function getAsset(assetId: string, kind: AssetKind | null = null, hold = false): Promise<Asset> {
  const row = await db()
    .selectFrom('assets')
    .selectAll()
    .where('id', '=', assetId)
    .where('deletedAt', 'is', null)
    .$if(!!kind, (q) => q.where('kind', '=', kind!))
    .$if(hold, (q) => q.forNoKeyUpdate())
    .executeTakeFirst();
  if (!row) throw notFound(CALLED[kind ?? 'stuff']);
  return row as Asset;
}
export const holdAsset = (assetId: string, kind: AssetKind | null = null): Promise<Asset> =>
  getAsset(assetId, kind, true);
type PartOf = 'rooms' | 'paints' | 'parts' | 'partKinds' | 'routines' | 'autoReadings' | 'assetHistory' | 'warranties';
async function wholeId(table: PartOf, rowId: string, what: string): Promise<string> {
  const column = table === 'rooms' ? 'homeId' : table === 'autoReadings' ? 'autoId' : 'assetId';
  const { rows } = await (
    table === 'paints'
      ? sql<{
          id: string;
        }>`select r.home_id as id from paints x join rooms r on r.id = x.room_id where x.id = ${rowId}`
      : sql<{ id: string }>`select ${sql.ref(column)} as id from ${sql.table(table)} where id = ${rowId}`
  ).execute(db());
  if (!rows[0]) throw notFound(what);
  return rows[0].id;
}
/** What has a part, a room, a routine or a line of history. */
export const assetWith = async (table: PartOf, rowId: string, what: string): Promise<Asset> =>
  getAsset(await wholeId(table, rowId, what));
/** The same, held, and that row still there after waiting for whoever held it. */
export async function holdOf(table: PartOf, rowId: string, what: string): Promise<Asset> {
  const was = await wholeId(table, rowId, what),
    asset = await holdAsset(was);
  if ((await wholeId(table, rowId, what)) !== was) throw notFound(what);
  return asset;
}
/** Hold the house a thing is going in. Before the thing itself, as whoever deletes the house does. */
export async function holdPlace(i: { homeId?: string | null | undefined; roomId?: string | null | undefined }) {
  const homeId = i.roomId
    ? (await db().selectFrom('rooms').select('homeId').where('id', '=', i.roomId).executeTakeFirst())?.homeId
    : i.homeId;
  if (homeId) await holdAssets([homeId]);
}
/** Where a thing is: in a house, and in one of its rooms. A room says which house, and another house empties the room. holdPlace first. */
export async function placeIn(
  was: Pick<Asset, 'homeId'> | null,
  i: { homeId?: string | null | undefined; roomId?: string | null | undefined },
): Promise<{ homeId?: string | null; roomId?: string | null }> {
  if (i.homeId === undefined && i.roomId === undefined) return {};
  let homeId = i.homeId;
  if (i.roomId) {
    const room = await db().selectFrom('rooms').select('homeId').where('id', '=', i.roomId).executeTakeFirst();
    if (!room) throw invalid("That room isn't here any more.");
    if (homeId !== undefined && homeId !== room.homeId) throw invalid('That room is in another house.');
    ({ homeId } = room);
  }
  if (homeId === undefined) return { roomId: null };
  if (homeId) {
    await getAsset(homeId, 'house');
    // Where it is already: its room stays, unless that was sent too.
    if (was?.homeId === homeId && i.roomId === undefined) return {};
  }
  return { homeId, roomId: i.roomId ?? null };
}

/** These purchases were for these. Each is money spent, and shows on all that it was for. */
export async function buyFor(assetIds: string[], purchaseIds: string[]): Promise<void> {
  if (assetIds.length && purchaseIds.length)
    await db()
      .insertInto('assetPurchases')
      .values(assetIds.flatMap((assetId) => purchaseIds.map((purchaseId) => ({ assetId, purchaseId }))))
      .onConflict((oc) => oc.doNothing())
      .execute();
}
export const notAhead = async (on: string | undefined): Promise<void> => {
  if (on && on > (await today())) throw invalid('Choose a day that has come.');
};

/** What a photo is called where it is shown: another photo has another name, and neither says where it is kept. */
export const photoVersion = (key: string | null): string | null =>
  key && createHash('sha256').update(key).digest('base64url').slice(0, 10);

// ── Mileage ──────────────────────────────────────────────────────────────────────────
/**
 * All that is known of cars' mileage: what was typed in or read, and what each work was done at. Work isn't copied to a
 * reading, so correcting or deleting it can't leave one behind, or take one that was typed. A
 * mileage that was only worked out, when a task was ticked, isn't known.
 */
export const readingsOf = (autoIds: string[]) => sql<
  Reading & { id: string; autoId: string; source: string }
>`select id, auto_id, read_on, miles, source from auto_readings where auto_id = any(${autoIds}::uuid[])
  union all select id, asset_id, done_on, miles, 'work' from asset_history
    where asset_id = any(${autoIds}::uuid[]) and miles is not null and not miles_guessed`;

/** What a car is thought to have gone on a day, and whether that is what the odometer said then. */
export const milesOn = (
  car: Pick<Asset, 'id' | 'haEntity'>,
  on: string,
): Promise<(Mileage & { known: boolean }) | null> =>
  elevate('system', async () => {
    const { rows } = await sql<Reading>`with r as (${readingsOf([car.id])})
      select read_on, miles from r where read_on <= ${on} and read_on >= (select max(read_on) from r where read_on <= ${on}) - ${LOOK_BACK}::int`.execute(
        db(),
      ),
      { rows: after } = await sql<{ miles: number | null }>`with r as (${readingsOf([car.id])})
        select min(miles) as miles from r where read_on > ${on}`.execute(db()),
      m = mileageOn(rows, !car.haEntity, on);
    if (!m) return null;
    // What was read later is as far as it can have gone by then.
    return { ...m, miles: Math.min(m.miles, after[0]?.miles ?? Infinity), known: !m.estimated && m.readOn === on };
  });
/**
 * An odometer only goes up: refuse a mileage that the ones on days before and after it say is wrong. `but` is the work
 * that is being corrected, and `tell` whether to say what the odometer said: only to who may see the car.
 */
export async function checkMiles(
  autoId: string,
  on: string,
  miles: number,
  but: string | null = null,
  tell = true,
): Promise<void> {
  const { rows } = await sql<Reading & { source: string }>`
    with r as (${readingsOf([autoId])})
    (select * from r where read_on < ${on} and id is distinct from ${but}::uuid order by miles desc limit 1)
    union all (select * from r where read_on > ${on} and id is distinct from ${but}::uuid order by miles limit 1)`.execute(
    db(),
  );
  for (const r of rows) {
    const before = r.readOn < on;
    if (before ? miles >= r.miles : miles <= r.miles) continue;
    if (!tell) throw invalid('Its mileage doesn’t fit that day. Correct it in the car’s history.');
    throw invalid(
      `The odometer ${before ? 'already said' : 'said only'} ${mi(r.miles)}${before ? '' : ' later,'} on ${r.readOn}. If that one is wrong, ${
        r.source === 'work' ? 'correct it in the History' : 'delete it under Mileage and reminders'
      }.`,
    );
  }
}
export async function saveReading(
  autoId: string,
  readOn: string,
  miles: number,
  source: 'hand' | 'home_assistant',
): Promise<void> {
  await db()
    .insertInto('autoReadings')
    .values({ autoId, readOn, miles, source })
    .onConflict((oc) => oc.columns(['autoId', 'readOn']).doUpdateSet({ miles, source }))
    .execute();
}

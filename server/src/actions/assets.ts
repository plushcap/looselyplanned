import { addMonths, ASSET_AREAS, costOf, daysBetween, type AssetKind } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, drops, dropsAny, given, id, name, some, text } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { invalid } from '../core/errors.ts';
import { afterCommit, db, today } from '../db/db.ts';
import {
  assetWith,
  getAsset,
  holdAsset,
  holdOf,
  mayChange,
  photoVersion,
  buyFor,
  type Asset,
} from '../services/assets.ts';
import { cutPhoto, discard, storePhoto } from '../services/files.ts';
import { dropsFiles, findFolder, lockFolders, settleFiles } from '../services/folders.ts';
import { assertVisible } from '../services/links.ts';
import { dropRoutines, historyOf, routineIdsOf, withRoutines, type Kept } from '../services/maintenance.ts';
import {
  createPart,
  kindsOf,
  partFields,
  saveSpecs,
  specFields,
  specsKept,
  specsOf,
  storeUrls,
  updatePart,
  takeParts,
} from '../services/parts.ts';
import { requireTasks } from '../services/planning.ts';
import { linksOfEach, linksOn } from '../services/web-links.ts';
import { spending } from './milestones.ts';
import { allTasksOf, files, progress } from './plans.ts';
import { withReceipt } from './records.ts';

// What a car, a house and other stuff all have: parts, sizes, warranties, a photo, and a page that says it all.

/** A car, a house or a thing as it is shown anywhere. */
export const shown = ({
  householdId: _h,
  deletedAt: _d,
  updatedAt: _u,
  createdBy: _b,
  photoKey,
  ...a
}: Omit<Kept, 'routines' | 'mileage'>) => ({
  ...a,
  photo: photoVersion(photoKey),
});

// ── Warranties ───────────────────────────────────────────────────────────────────────
interface Ends {
  coveredUntil: string | null;
  endsMiles: number | null;
}
/** Whether it still covers anything: to a day, to a mileage, or to whichever comes first. */
export function coverage({ coveredUntil, endsMiles }: Ends, now: string, miles: number | null = null) {
  const days = coveredUntil === null ? null : daysBetween(now, coveredUntil),
    left = endsMiles === null || miles === null ? null : endsMiles - miles;
  return {
    daysLeft: days,
    milesLeft: left,
    coverage:
      (days !== null && days < 0) || (left !== null && left <= 0)
        ? ('ended' as const)
        : (days !== null && days <= 90) || (left !== null && left <= 1000)
          ? ('ends_soon' as const)
          : ('covered' as const),
  };
}
/** The warranties of these, those that last longest first. */
export const warrantiesOf = async (assetIds: string[]) =>
  assetIds.length
    ? await db()
        .selectFrom('warranties as w')
        .leftJoin('contacts as c', (j) => j.onRef('c.id', '=', 'w.claimContactId').on('c.deletedAt', 'is', null))
        .leftJoin('purchases as p', (j) => j.onRef('p.id', '=', 'w.purchaseId').on('p.deletedAt', 'is', null))
        .select([
          'w.id',
          'w.assetId',
          'w.name',
          'w.lengthMonths',
          'w.coveredUntil',
          'w.endsMiles',
          'w.provider',
          'w.planNo',
          'c.id as claimContactId',
          'c.displayName as claimContactName',
          'p.id as purchaseId',
          'p.item as purchaseName',
        ])
        .where('w.assetId', 'in', assetIds)
        .orderBy('w.coveredUntil', (o) => o.desc().nullsLast())
        .orderBy('w.id')
        .execute()
    : [];

/** What a list says of them: the one that lasts longest says whether anything still covers it. */
export function coverOf(covers: ({ assetId: string } & Ends)[], assetId: string, now: string) {
  const w = covers.find((x) => x.assetId === assetId);
  return { coveredUntil: w?.coveredUntil ?? null, coverage: w ? coverage(w, now).coverage : ('none' as const) };
}

// ── All there is about one ───────────────────────────────────────────────────────────
/** What is in a house. */
export const thingsIn = async (homeId: string) =>
  db()
    .selectFrom('assets')
    .select(['id', 'name', 'make', 'model', 'categoryId', 'roomId', 'photoKey', 'status'])
    .where('homeId', '=', homeId)
    .where('deletedAt', 'is', null)
    .orderBy('name')
    .orderBy('id')
    .execute();
const filesOnEach = async (column: 'routineId' | 'historyId' | 'roomId', ids: string[]) => {
  const rows = ids.length
    ? await db()
        .selectFrom('documentLinks as l')
        .innerJoin('documents as d', 'd.id', 'l.documentId')
        .select((eb) => [`l.${column} as of`, eb.fn.countAll<number>().as('n')])
        .where('d.deletedAt', 'is', null)
        .where(`l.${column}`, 'in', ids)
        .groupBy(`l.${column}`)
        .execute()
    : [];
  return (x: string): number => Number(rows.find((r) => r.of === x)?.n ?? 0);
};
export const filesOnRooms = (roomIds: string[]) => filesOnEach('roomId', roomIds);
/**
 * All that the page of a car, a house or a thing shows that the three share. A house's maintenance is that of what is in
 * it too, so nothing of the house is overlooked; its warranties and purchases are its own.
 */
export async function detailsOf(ctx: Ctx, assetId: string, kind: AssetKind) {
  const a = await getAsset(assetId, kind),
    now = await today(),
    things = kind === 'house' ? await thingsIn(a.id) : [],
    those = [a.id, ...things.map((t) => t.id)],
    kept = await withRoutines({ ids: those }),
    { routines: _r, mileage, ...self } = kept.find((k) => k.id === a.id)!,
    // What is gone asks nothing of the house it was in.
    routines = kept.filter((k) => k.id === a.id || k.status !== 'gone').flatMap((k) => k.routines),
    routineIds = routines.map((r) => r.id),
    history = await historyOf(those),
    bought = await db()
      .selectFrom('assetPurchases as l')
      .innerJoin('purchases as p', 'p.id', 'l.purchaseId')
      .select(['p.id', 'p.item as name', 'p.store', 'p.purchasedOn', 'p.priceCents', 'p.orderNo'])
      .where('l.assetId', '=', a.id)
      .where('p.deletedAt', 'is', null)
      .orderBy('p.purchasedOn', 'desc')
      .orderBy('p.id')
      .execute(),
    boughtIds = bought.map((p) => p.id);
  const [links, specs, rooms, routineFiles, historyFiles, receipts, { rows: boughtFor }, { rows: projects }] = [
    await linksOfEach('routine', routineIds),
    routineIds.length
      ? await db()
          .selectFrom('routineSpecs')
          .select(['routineId', 'lineId'])
          .where('routineId', 'in', routineIds)
          .execute()
      : [],
    routines.length
      ? await db()
          .selectFrom('taskRooms')
          .select(['taskId', 'roomId'])
          .where(
            'taskId',
            'in',
            routines.map((r) => r.taskId),
          )
          .execute()
      : [],
    await filesOnEach('routineId', routineIds),
    await filesOnEach(
      'historyId',
      history.map((h) => h.id),
    ),
    await withReceipt(boughtIds),
    await sql<{ purchaseId: string; id: string; name: string }>`select l.purchase_id, t.id, t.title as name
      from task_purchases l join tasks t on t.id = l.task_id
      where l.purchase_id = any(${boughtIds}::uuid[]) and t.deleted_at is null order by t.id`.execute(db()),
    await sql<{
      id: string;
      name: string;
      status: string;
      startedOn: string;
      targetDate: string | null;
    }>`select p.id, p.name, p.status, p.started_on, p.target_date from projects p where p.deleted_at is null
        and (p.id in (select project_id from project_assets where asset_id = any(${those}::uuid[]))
          or p.id in (select l.project_id from project_rooms l join rooms r on r.id = l.room_id where r.home_id = ${a.id}))
      order by p.status = 'done', p.started_on desc, p.id desc limit 200`.execute(db()),
  ];
  const projectIds = projects.map((p) => p.id),
    done = await progress('project', projectIds),
    spent = await spending(projectIds),
    tasks = await allTasksOf(ctx, kind, a.id, { but: 'routines', open: true });
  return {
    ...shown(self),
    mileage,
    routines: routines.map((r) => ({
      ...r,
      links: links.get(r.id) ?? [],
      specs: specs.filter((s) => s.routineId === r.id).map((s) => s.lineId),
      roomIds: rooms.filter((l) => l.taskId === r.taskId).map((l) => l.roomId),
      files: routineFiles(r.id),
    })),
    /** Its other tasks, still to do. Those that are done are in the history. */
    tasks,
    history: history.map((h) => ({ ...h, files: historyFiles(h.id) })),
    kinds: await kindsOf(a),
    ...(await specsOf(a.id)),
    warranties: (await warrantiesOf([a.id])).map(({ assetId: _a, ...w }) => ({
      ...w,
      ...coverage(w, now, mileage?.miles ?? null),
    })),
    purchases: bought.map((p) => ({
      ...p,
      hasReceipt: receipts.has(p.id),
      tasks: boughtFor.filter((t) => t.purchaseId === p.id).map(({ purchaseId: _p, ...t }) => t),
    })),
    /** Each purchase once, and what was typed in the history where there is none. */
    spentCents:
      bought.reduce((n, p) => n + (p.priceCents ?? 0), 0) +
      costOf(
        history.filter((h) => h.assetId === a.id),
        boughtIds,
      ),
    projects: projects.map((p) => ({
      ...p,
      progress: done.get(p.id) ?? { done: 0, total: 0 },
      spentCents: spent.filter((s) => s.projectId === p.id).reduce((n, s) => n + s.cents, 0),
    })),
    links: await linksOn(kind, a.id),
    folder: ctx.access.documents === 'none' ? null : ((await findFolder({ type: kind, id: a.id })) ?? null),
  };
}

// ── What is the same for all three ───────────────────────────────────────────────────
const CALLED = { auto: 'a car', house: 'a house', stuff: 'something' } as const;
const open = (kind: AssetKind) => ({ area: ASSET_AREAS[kind], mcp: 'open' }) as const;
export const setPhoto = (kind: AssetKind) =>
  action({
    ...open(kind),
    summary: `Set the photo of ${CALLED[kind]}, or take it away`,
    effect: 'write',
    input: z.strictObject({
      id,
      imageBase64: z.base64().max(14_000_000).nullable().describe('A JPEG, PNG or WebP. null removes the photo.'),
    }),
    consent: async (_ctx, i) => {
      const { photoKey } = await getAsset(i.id, kind);
      return photoKey ? drops('Deletes the photo it has now.', [], [photoKey]) : null;
    },
    prepare: async (ctx, i) => (i.imageBase64 ? cutPhoto(ctx, Buffer.from(i.imageBase64, 'base64'), 'car') : null),
    run: async (_ctx, i, photo) => {
      const { photoKey: old } = await getAsset(i.id, kind);
      const photoKey = photo && (await storePhoto(photo));
      await db().updateTable('assets').set({ photoKey }).where('id', '=', i.id).execute();
      if (old) afterCommit(() => discard(old));
    },
  });
const TAKES = {
  auto: 'Delete a car, with its maintenance, parts, sizes, warranties and history.',
  house:
    'Delete a house, with its rooms, paint, maintenance, supplies, sizes, warranties and history. What is in it stays, in no house.',
  stuff: 'Delete something, with its maintenance, parts, sizes, warranties and history.',
} as const;
export const deleteAsset = (kind: AssetKind) =>
  action({
    ...open(kind),
    summary: `${TAKES[kind]} What was bought for it stays, and so do its tasks but those of its routine maintenance. An agent needs to be allowed to change tasks too, if it has any`,
    effect: 'delete',
    input: z.strictObject({ id, files }),
    consent: async (ctx, i) => {
      if ((await routineIdsOf(i.id)).length) requireTasks(ctx);
      return dropsFiles(kind)(ctx, i);
    },
    run: async (ctx, i) => {
      // Before it is held, as whoever adds a file to it does.
      await lockFolders();
      await holdAsset(i.id, kind);
      const routines = await routineIdsOf(i.id);
      if (routines.length) requireTasks(ctx);
      await dropRoutines(routines);
      if (kind === 'house') {
        for (const t of await thingsIn(i.id)) await takeParts(t.id, i.id);
        await db().updateTable('assets').set({ homeId: null, roomId: null }).where('homeId', '=', i.id).execute();
        await db().deleteFrom('rooms').where('homeId', '=', i.id).execute();
      }
      // What was on the house's shelf for it stays there.
      await db().updateTable('parts').set({ applianceId: null }).where('applianceId', '=', i.id).execute();
      await settleFiles(ctx, { type: kind, id: i.id }, i.files);
      await db().updateTable('assets').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  });

// ── Parts, sizes and warranties, of any of them ──────────────────────────────────────
/** One, or what has one, that this person may change. Found before anyone is asked to approve, and held as it runs. */
export const held = async (ctx: Ctx, assetId: string): Promise<Asset> => {
  const a = await holdAsset(assetId);
  mayChange(ctx, a);
  return a;
};
type Table = Parameters<typeof holdOf>[0];
export const heldWith = async (ctx: Ctx, table: Table, rowId: string, what: string): Promise<Asset> => {
  const a = await holdOf(table, rowId, what);
  mayChange(ctx, a);
  return a;
};
/** Refuses what would be refused, before anyone is asked to approve it. */
export const mayDrop =
  (table: Table, what: string) =>
  async (ctx: Ctx, i: { id: string }): Promise<null> => {
    mayChange(ctx, await assetWith(table, i.id, what));
    return null;
  };
/** In the area of whatever it is of, so these have none of their own. */
const any = { area: null, mcp: 'open' } as const;
export const assetId = id.describe('A car, a house or something else, from autos.list, house.list or stuff.list.');

const partInput = {
  ...partFields,
  applianceId: id.nullable().describe('For a house’s: what in the house it is for, such as the dishwasher.'),
};
/** A supply is for something in the same house. */
async function checkAppliance(of: Asset, applianceId: string | null | undefined): Promise<void> {
  if (!applianceId) return;
  if ((await getAsset(applianceId).catch(() => null))?.homeId !== of.id) throw invalid('That isn’t in this house.');
}
export const parts = {
  'parts.create': action({
    ...any,
    summary:
      'Add a part that fits a car or something else, or a supply a house keeps on hand, with how many there are and where to buy it. A part for something in a house goes on the house’s shelf',
    effect: 'write',
    input: z.strictObject({ assetId, ...some(partInput), kind: partInput.kind, name: partInput.name }),
    run: async (ctx, { assetId: of, ...i }) => {
      const a = await held(ctx, of);
      await checkAppliance(a, i.applianceId);
      return createPart(a, i);
    },
  }),
  'parts.update': action({
    ...any,
    summary:
      'Change a part or supply, how many are on hand, or where to buy it. Stores that are sent replace the whole list',
    effect: 'write',
    input: z.strictObject({ id, ...some(partInput) }),
    consent: async (ctx, i) => {
      await mayDrop('parts', 'part')(ctx, i);
      return dropsAny(ctx, [['stores', i.stores?.map((s) => s.url), () => storeUrls(i.id)]]);
    },
    run: async (ctx, { id: partId, ...i }) => {
      await checkAppliance(await heldWith(ctx, 'parts', partId, 'part'), i.applianceId);
      await updatePart(partId, i);
    },
  }),
  'parts.delete': action({
    ...any,
    summary: 'Delete a part or supply',
    effect: 'delete',
    input: byId,
    consent: mayDrop('parts', 'part'),
    run: async (ctx, i) => {
      await heldWith(ctx, 'parts', i.id, 'part');
      await db().deleteFrom('parts').where('id', '=', i.id).execute();
    },
  }),
  'parts.rename_kind': action({
    ...any,
    summary: 'Rename a kind of part or supply',
    effect: 'write',
    input: z.strictObject({ id, name: name() }),
    run: async (ctx, i) => {
      await heldWith(ctx, 'partKinds', i.id, 'kind of part');
      await db().updateTable('partKinds').set({ name: i.name }).where('id', '=', i.id).execute();
    },
  }),
  'parts.delete_kind': action({
    ...any,
    summary: 'Delete a kind of part or supply, with every one of that kind. Routine maintenance stops asking for it',
    effect: 'delete',
    input: byId,
    consent: mayDrop('partKinds', 'kind of part'),
    run: async (ctx, i) => {
      await heldWith(ctx, 'partKinds', i.id, 'kind of part');
      await db().deleteFrom('partKinds').where('id', '=', i.id).execute();
    },
  }),
  'specs.save': action({
    ...any,
    summary:
      'Save the sizes and specs of a car, a house or something else: every card and line, in order. Send the ids of those that stay: any left out is deleted',
    effect: 'write',
    input: z.strictObject({ assetId, ...specFields }),
    consent: async (ctx, i) => {
      mayChange(ctx, await getAsset(i.assetId));
      return dropsAny(ctx, specsKept(i.assetId, i.cards));
    },
    run: async (ctx, { assetId: of, ...i }) => {
      await held(ctx, of);
      await saveSpecs(of, i);
    },
  }),
};

const warrantyFields = {
  name: name().describe('What it covers, such as Manufacturer, parts and labor.'),
  purchaseId: id.nullable().describe('The purchase it came with, or the plan that was bought.'),
  lengthMonths: z.number().int().min(1).max(1200).nullable(),
  coveredUntil: date.nullable(),
  endsMiles: z
    .number()
    .int()
    .min(1)
    .max(2_000_000)
    .nullable()
    .describe('A car’s: the odometer it ends at. With a date, whichever comes first.'),
  provider: text(120),
  planNo: text(100),
  claimContactId: id.nullable().describe('Who to call for a claim, from Contacts.'),
};
type Warranty = { [K in keyof typeof warrantyFields]?: z.output<(typeof warrantyFields)[K]> | undefined };
/** What can't be is refused. A purchase it is newly said to have come with was for this. */
async function checkWarranty(a: Asset, i: Warranty, was: string | null = null): Promise<string | null> {
  if (i.endsMiles && a.kind !== 'auto') throw invalid('Only a car’s warranty ends at a mileage.');
  if (i.claimContactId) await assertVisible({ type: 'contact', id: i.claimContactId });
  if (!i.purchaseId) return null;
  if (i.purchaseId !== was) {
    await assertVisible({ type: 'purchase', id: i.purchaseId });
    await buyFor([a.id], [i.purchaseId]);
  }
  // One it came with already may be of an area this client wasn't given.
  const bought = await db()
    .selectFrom('purchases')
    .select('purchasedOn')
    .where('id', '=', i.purchaseId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  return bought?.purchasedOn ?? null;
}
const ENDS = 'Give the date it ends, or how many months it lasts and the purchase it counts from.';
export const warranties = {
  'warranties.add': action({
    ...any,
    summary:
      'Add a warranty to a car, a house or something else. Give the day it ends, its length from the day of its purchase, or for a car the mileage it ends at',
    effect: 'write',
    input: z.strictObject({ assetId, ...some(warrantyFields), name: warrantyFields.name }),
    run: async (ctx, i) => {
      const a = await held(ctx, i.assetId),
        from = await checkWarranty(a, i),
        coveredUntil = i.coveredUntil ?? (i.lengthMonths && from ? addMonths(from, i.lengthMonths) : null);
      if (!coveredUntil && !i.endsMiles) throw invalid(ENDS);
      return db()
        .insertInto('warranties')
        .values({ ...given(i), assetId: a.id, name: i.name, coveredUntil })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'warranties.update': action({
    ...any,
    summary: 'Change a warranty',
    effect: 'write',
    input: z.strictObject({ id, ...some(warrantyFields) }),
    run: async (ctx, { id: warrantyId, ...i }) => {
      const a = await heldWith(ctx, 'warranties', warrantyId, 'warranty'),
        was = await db()
          .selectFrom('warranties')
          .select(['purchaseId', 'lengthMonths', 'coveredUntil', 'endsMiles'])
          .where('id', '=', warrantyId)
          .executeTakeFirstOrThrow(),
        now = { ...was, ...given(i) };
      const from = await checkWarranty(a, { ...i, purchaseId: now.purchaseId }, was.purchaseId),
        said = i.coveredUntil && i.coveredUntil !== was.coveredUntil,
        counts = now.lengthMonths !== was.lengthMonths || now.purchaseId !== was.purchaseId || i.coveredUntil === null;
      if (i.lengthMonths && i.lengthMonths !== was.lengthMonths && !from && i.coveredUntil === undefined)
        throw invalid(ENDS);
      // Its end follows what it counts from, unless a new one came with it.
      if (now.lengthMonths && from && counts && !said)
        now.coveredUntil = i.coveredUntil = addMonths(from, now.lengthMonths);
      if (!now.coveredUntil && !now.endsMiles) throw invalid(ENDS);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('warranties').set(set).where('id', '=', warrantyId).execute();
    },
  }),
  'warranties.remove': action({
    ...any,
    summary: 'Remove a warranty',
    effect: 'delete',
    input: byId,
    consent: mayDrop('warranties', 'warranty'),
    run: async (ctx, i) => {
      await heldWith(ctx, 'warranties', i.id, 'warranty');
      await db().deleteFrom('warranties').where('id', '=', i.id).execute();
    },
  }),
};

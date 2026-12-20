import { addMonths, daysBetween } from '@lp/shared';
import { z } from 'zod';
import { action, byId, cents, date, given, id, name, page, text } from '../core/action.ts';
import { invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { findFolder, renameFolder, settleFiles } from '../services/folders.ts';
import { allTasksOf, files } from './plans.ts';

// ── Purchases ────────────────────────────────────────────────────────────────────────
const purchaseFields = {
  item: name(160),
  type: text(40),
  store: text(120),
  location: text(120),
  purchasedOn: date,
  priceCents: cents.nullable(),
  orderNo: text(100),
  model: text(100),
  serial: text(100),
  notes: text(),
};
const warrantyFields = {
  name: name(),
  lengthMonths: z.number().int().min(1).max(1200).nullable(),
  coveredUntil: date,
  provider: text(120),
  planNo: text(100),
  claimContactId: id.nullable(),
};
const coverage = (until: string | null, now: string) =>
  !until
    ? ('none' as const)
    : until < now
      ? ('ended' as const)
      : daysBetween(now, until) <= 90
        ? ('ends_soon' as const)
        : ('covered' as const);
/** Lists never show more than the last four of a policy or serial number. */
const last4 = (s: string): string => (s.length > 4 ? `•••• ${s.slice(-4)}` : s);
const getPurchase = async (pid: string) =>
  (await db()
    .selectFrom('purchases')
    .selectAll()
    .where('id', '=', pid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('purchase');
  })();
export const purchases = {
  'purchases.list': action({
    summary: 'List purchases with coverage, and the totals',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      status: z.enum(['all', 'covered', 'ends_soon', 'ended', 'no_receipt']).default('all'),
      type: text(40).optional(),
      search: text(200).optional(),
      ...page,
    }),
    run: async (_ctx, i) => {
      const now = await today();
      const rows = await db()
        .selectFrom('purchases as p')
        .leftJoin('members as m', 'm.id', 'p.createdBy')
        .select([
          'p.id',
          'p.item',
          'p.type',
          'p.store',
          'p.location',
          'p.purchasedOn',
          'p.priceCents',
          'p.serial',
          'p.model',
          'p.orderNo',
          'm.name as addedBy',
          (eb) =>
            eb
              .selectFrom('warranties as w')
              .select((e) => e.fn.max('w.coveredUntil').as('u'))
              .whereRef('w.purchaseId', '=', 'p.id')
              .as('coveredUntil'),
        ])
        .where('p.deletedAt', 'is', null)
        .orderBy('p.purchasedOn', 'desc')
        .orderBy('p.id')
        .execute();
      // Only whether there is a receipt, read whole so one someone can't open still counts as there.
      const ids = rows.map((r) => r.id),
        withReceipt = new Set(
          ids.length
            ? await elevate('system', async () =>
                (
                  await db()
                    .selectFrom('documents as d')
                    .innerJoin('folders as f', 'f.id', 'd.folderId')
                    .select('f.purchaseId')
                    .distinct()
                    .where('f.purchaseId', 'in', ids)
                    .where('d.kind', '=', 'receipt')
                    .where('d.deletedAt', 'is', null)
                    .execute()
                ).map((d) => d.purchaseId),
              )
            : [],
        );
      const all = rows.map((r) => ({
        ...r,
        hasReceipt: withReceipt.has(r.id),
        coverage: coverage(r.coveredUntil, now),
        daysLeft: r.coveredUntil ? daysBetween(now, r.coveredUntil) : null,
      }));
      const q = i.search?.toLowerCase();
      const found = all.filter(
        (p) =>
          (i.status === 'all' ||
            (i.status === 'no_receipt'
              ? !p.hasReceipt
              : i.status === 'covered'
                ? p.coverage === 'covered' || p.coverage === 'ends_soon'
                : p.coverage === i.status)) &&
          (!i.type || p.type === i.type) &&
          (!q || [p.item, p.store, p.location, p.serial, p.model, p.orderNo].some((v) => v.toLowerCase().includes(q))),
      );
      return {
        totals: {
          underWarranty: all.filter((p) => p.coverage === 'covered' || p.coverage === 'ends_soon').length,
          endsSoon: all.filter((p) => p.coverage === 'ends_soon').length,
          noReceipt: all.filter((p) => !p.hasReceipt).length,
          valueCents: all.reduce((a, p) => a + (p.priceCents ?? 0), 0),
        },
        types: [...new Set(all.map((p) => p.type))].sort(),
        total: found.length,
        purchases: found
          .slice(i.offset, i.offset + i.limit)
          .map(({ serial, orderNo: _o, ...p }) => ({ ...p, serialLast4: last4(serial) })),
      };
    },
  }),
  'purchases.get': action({
    summary: 'See a purchase and its warranties',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const p = await getPurchase(i.id),
        now = await today();
      const warranties = await db()
        .selectFrom('warranties as w')
        .leftJoin('contacts as c', 'c.id', 'w.claimContactId')
        .select([
          'w.id',
          'w.name',
          'w.lengthMonths',
          'w.coveredUntil',
          'w.provider',
          'w.planNo',
          'w.claimContactId',
          'c.displayName as claimContactName',
        ])
        .where('w.purchaseId', '=', p.id)
        .orderBy('w.coveredUntil')
        .execute();
      const addedBy =
        p.createdBy &&
        (await db().selectFrom('members').select('name').where('id', '=', p.createdBy).executeTakeFirst());
      return {
        ...p,
        addedBy: (addedBy && addedBy.name) || null,
        warranties: warranties.map((w) => ({
          ...w,
          coverage: coverage(w.coveredUntil, now),
          daysLeft: daysBetween(now, w.coveredUntil),
        })),
        tasks: await allTasksOf(ctx, 'purchase', p.id),
        folder: (await findFolder({ type: 'purchase', id: p.id })) ?? null,
      };
    },
  }),
  'purchases.create': action({
    summary: 'Add a purchase',
    area: 'purchases',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject(purchaseFields).partial().required({ item: true }),
    run: async (_ctx, i) =>
      db()
        .insertInto('purchases')
        .values({ ...given(i), item: i.item, purchasedOn: i.purchasedOn ?? (await today()) })
        .returning('id')
        .executeTakeFirstOrThrow(),
  }),
  'purchases.update': action({
    summary: 'Change a purchase',
    area: 'purchases',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(purchaseFields).partial().shape }),
    run: async (_ctx, { id: pid, ...i }) => {
      await getPurchase(pid);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('purchases').set(set).where('id', '=', pid).execute();
      if (i.item || i.purchasedOn) await renameFolder({ type: 'purchase', id: pid });
    },
  }),
  'purchases.delete': action({
    summary: 'Delete a purchase. Its tasks stay',
    area: 'purchases',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    run: async (_ctx, i) => {
      await getPurchase(i.id);
      await settleFiles({ type: 'purchase', id: i.id }, i.files);
      for (const t of ['taskPurchases', 'projectPurchases'] as const)
        await db().deleteFrom(t).where('purchaseId', '=', i.id).execute();
      await db().updateTable('purchases').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'purchases.add_warranty': action({
    summary: 'Add a warranty. Give its end date, or its length from the purchase date',
    area: 'purchases',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      purchaseId: id,
      ...z.strictObject(warrantyFields).partial().required({ name: true }).shape,
    }),
    run: async (_ctx, i) => {
      const p = await getPurchase(i.purchaseId);
      const coveredUntil =
        i.coveredUntil ?? (i.lengthMonths ? addMonths(p.purchasedOn as unknown as string, i.lengthMonths) : null);
      if (!coveredUntil) throw invalid('Give the date it ends, or how many months it lasts.');
      return db()
        .insertInto('warranties')
        .values({ ...given(i), purchaseId: i.purchaseId, name: i.name, coveredUntil })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'purchases.update_warranty': action({
    summary: 'Change a warranty',
    area: 'purchases',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(warrantyFields).partial().shape }),
    run: async (_ctx, { id: wid, ...i }) => {
      const w = await db()
        .selectFrom('warranties as w')
        .innerJoin('purchases as p', 'p.id', 'w.purchaseId')
        .select(['p.purchasedOn', 'w.lengthMonths', 'w.coveredUntil'])
        .where('w.id', '=', wid)
        .executeTakeFirst();
      // A new length moves the end, unless a new end came with it.
      if (
        w &&
        i.lengthMonths &&
        i.lengthMonths !== w.lengthMonths &&
        (!i.coveredUntil || i.coveredUntil === (w.coveredUntil as unknown as string))
      )
        i.coveredUntil = addMonths(w.purchasedOn as unknown as string, i.lengthMonths);
      const set = given(i);
      if (
        !Object.keys(set).length ||
        !(await db().updateTable('warranties').set(set).where('id', '=', wid).returning('id').executeTakeFirst())
      )
        throw notFound('warranty');
    },
  }),
  'purchases.remove_warranty': action({
    summary: 'Remove a warranty',
    area: 'purchases',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await db().deleteFrom('warranties').where('id', '=', i.id).execute();
    },
  }),
};

import { addMonths, PURCHASE_ICONS, type AssetKind } from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, cents, date, given, id, name, page, text } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { dropsFiles, findFolder, foldersOf, lockFolders, renameFolder, settleFiles } from '../services/folders.ts';
import { addLinks, linksOn, webLinks } from '../services/web-links.ts';
import { buyFor } from '../services/assets.ts';
import { rankAfter } from '../services/rank.ts';
import { allTasksOf, files } from './plans.ts';

// ── Purchases ────────────────────────────────────────────────────────────────────────
const purchaseFields = {
  item: name(160),
  categoryId: id.nullable().describe('One from purchases.list_categories, or null for none.'),
  store: text(120),
  purchasedOn: date,
  priceCents: cents.nullable(),
  orderNo: text(100),
  notes: text(),
  assetIds: z
    .array(id)
    .max(50)
    .describe(
      'The cars, houses and stuff it was for, or is: from autos.list, house.list and stuff.list. The whole list.',
    ),
};
const getPurchase = async (pid: string, hold = false) =>
  (await db()
    .selectFrom('purchases')
    .selectAll()
    .where('id', '=', pid)
    .where('deletedAt', 'is', null)
    .$if(hold, (q) => q.forNoKeyUpdate())
    .executeTakeFirst()) ??
  (() => {
    throw notFound('purchase');
  })();
/** The day of a purchase was corrected: a warranty of so many months from it ends as much earlier or later, where nobody set its end. */
const countWarranties = (purchaseId: string, was: string, now: string) =>
  elevate('system', async () => {
    for (const w of await db()
      .selectFrom('warranties')
      .select(['id', 'lengthMonths', 'coveredUntil'])
      .where('purchaseId', '=', purchaseId)
      .where('lengthMonths', 'is not', null)
      .execute())
      if (w.coveredUntil === addMonths(was, w.lengthMonths!))
        await db()
          .updateTable('warranties')
          .set({ coveredUntil: addMonths(now, w.lengthMonths!) })
          .where('id', '=', w.id)
          .execute();
  });
const categoryFields = {
  name: name(40),
  icon: z.enum(PURCHASE_ICONS),
};
/** The household's categories are the Owner's to keep. The policies on the table say the same. */
const mayEditCategories = (ctx: Ctx, creating = false): void => {
  if (ctx.role !== 'owner') throw forbidden('Only the Owner changes the purchase categories.');
  if (ctx.agent && creating && !ctx.settings.agentsMayCreateCategories)
    throw forbidden('This household doesn’t let agents add categories.');
};
/** The categories of purchases, and of stuff. */
export const listCategories = () =>
  db()
    .selectFrom('purchaseCategories')
    .select(['id', 'name', 'icon', 'rank'])
    .where('deletedAt', 'is', null)
    .orderBy('rank')
    .execute();
export const checkCategory = async (cid: string | null | undefined): Promise<void> => {
  if (cid && !(await listCategories()).some((c) => c.id === cid)) throw notFound('category');
};
/** What a purchase was for. What can't be seen of that stays as it is. */
async function setAssets(purchaseId: string, ids: string[] | undefined): Promise<void> {
  if (!ids) return;
  const there = ids.length
    ? await db().selectFrom('assets').select('id').where('id', 'in', ids).where('deletedAt', 'is', null).execute()
    : [];
  if (there.length < new Set(ids).size) throw invalid('One of those isn’t here any more.');
  await sql`delete from asset_purchases where purchase_id = ${purchaseId} and asset_id <> all(${ids}::uuid[])`.execute(
    db(),
  );
  await buyFor(
    there.map((a) => a.id),
    [purchaseId],
  );
}
/**
 * Those of these purchases with a receipt on file, or closing papers, which say what a house cost as well as a receipt does.
 * Only whether there is one, read whole, so one someone can't open still counts as there.
 */
export const withReceipt = async (ids: string[]): Promise<Set<string>> =>
  new Set(
    ids.length
      ? (
          await elevate('system', () =>
            db()
              .selectFrom('documents as d')
              .innerJoin(foldersOf('purchaseId', ids).as<'f'>('f'), 'f.id', 'd.folderId')
              .select('f.item as purchaseId')
              .where('d.kind', 'in', ['receipt', 'closing', 'deed'])
              .where('d.deletedAt', 'is', null)
              // One filed elsewhere and linked here is on file too.
              .union((eb) =>
                eb
                  .selectFrom('documents as d')
                  .innerJoin('documentLinks as l', 'l.documentId', 'd.id')
                  .select('l.purchaseId')
                  .where('l.purchaseId', 'in', ids)
                  .where('d.kind', 'in', ['receipt', 'closing', 'deed'])
                  .where('d.deletedAt', 'is', null),
              )
              .execute(),
          )
        ).flatMap((d) => d.purchaseId ?? [])
      : [],
  );
/** What each of these purchases was for. */
async function assetsOf(purchaseIds: string[]) {
  const rows = purchaseIds.length
    ? await db()
        .selectFrom('assetPurchases as l')
        .innerJoin('assets as a', 'a.id', 'l.assetId')
        .select(['l.purchaseId', 'a.id', 'a.kind as type', 'a.name'])
        .$narrowType<{ type: AssetKind }>()
        .where('l.purchaseId', 'in', purchaseIds)
        .where('a.deletedAt', 'is', null)
        .orderBy('a.name')
        .orderBy('a.id')
        .execute()
    : [];
  return (of: string) => rows.filter((r) => r.purchaseId === of).map(({ purchaseId: _p, ...a }) => a);
}
/** One at a time, so two changes at once never land on the same place in the order. */
const lockCategories = () => sql`select pg_advisory_xact_lock(hashtext('lp-purchase-category-rank'))`.execute(db());
export const purchases = {
  'purchases.list': action({
    summary:
      'List purchases by category, newest first in each, with what each was for and the totals. The totals are of the category asked for',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      status: z.enum(['all', 'no_receipt']).default('all'),
      categoryId: id.nullable().optional().describe('One category, or null for purchases in none.'),
      search: text(200).optional(),
      ...page,
    }),
    run: async (_ctx, i) => {
      const rows = await db()
        .selectFrom('purchases as p')
        .leftJoin('members as m', 'm.id', 'p.createdBy')
        .select([
          'p.id',
          'p.item',
          'p.categoryId',
          'p.store',
          'p.purchasedOn',
          'p.priceCents',
          'p.orderNo',
          'm.name as addedBy',
        ])
        .where('p.deletedAt', 'is', null)
        .orderBy('p.purchasedOn', 'desc')
        .orderBy('p.id')
        .execute();
      const categories = await listCategories(),
        place = new Map(categories.map((c, n) => [c.id, n]));
      const ids = rows.map((r) => r.id),
        onFile = await withReceipt(ids),
        bought = await assetsOf(ids);
      const all = rows
        .map((r) => {
          const at = place.get(r.categoryId ?? '');
          return {
            ...r,
            // One deleted as this was filed in it counts as none.
            categoryId: at === undefined ? null : r.categoryId,
            at: at ?? categories.length,
            hasReceipt: onFile.has(r.id),
            for: bought(r.id),
          };
        })
        // Stable, so the newest stays first in each category. Those in none come last.
        .sort((a, b) => a.at - b.at);
      const q = i.search?.toLowerCase();
      const matching = all.filter(
        (p) =>
          (i.status === 'all' || !p.hasReceipt) &&
          (!q || [p.item, p.store, p.orderNo, ...p.for.map((a) => a.name)].some((v) => v.toLowerCase().includes(q))),
      );
      const inCategory = (p: { categoryId: string | null }) =>
          i.categoryId === undefined || p.categoryId === i.categoryId,
        found = matching.filter(inCategory),
        counted = all.filter(inCategory);
      const value = (of: typeof all) => of.reduce((a, p) => a + (p.priceCents ?? 0), 0);
      return {
        totals: {
          noReceipt: counted.filter((p) => !p.hasReceipt).length,
          valueCents: value(counted),
        },
        // Every category in order, with how many of the purchases that match the status and search are in it.
        categories: [...categories, { id: null, name: 'No category', icon: 'package' }].map((c, n) => {
          const of = matching.filter((p) => p.at === n);
          return { id: c.id, name: c.name, icon: c.icon, count: of.length, valueCents: value(of) };
        }),
        total: found.length,
        purchases: found.slice(i.offset, i.offset + i.limit).map(({ orderNo: _o, at: _a, ...p }) => p),
      };
    },
  }),
  'purchases.get': action({
    summary: 'See a purchase, and what it was for',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const p = await getPurchase(i.id),
        bought = await assetsOf([i.id]);
      const addedBy =
        p.createdBy &&
        (await db().selectFrom('members').select('name').where('id', '=', p.createdBy).executeTakeFirst());
      const category = (await listCategories()).find((c) => c.id === p.categoryId);
      return {
        ...p,
        categoryId: category?.id ?? null,
        category: category ? { id: category.id, name: category.name, icon: category.icon } : null,
        addedBy: (addedBy && addedBy.name) || null,
        for: bought(p.id),
        /** What covers it, on the page of what it was for. */
        warranties: await db()
          .selectFrom('warranties as w')
          .innerJoin('assets as a', 'a.id', 'w.assetId')
          .select(['w.id', 'w.name', 'w.coveredUntil', 'w.endsMiles', 'a.id as assetId', 'a.kind as type'])
          .$narrowType<{ type: AssetKind }>()
          .where('w.purchaseId', '=', p.id)
          .where('a.deletedAt', 'is', null)
          .orderBy('w.id')
          .execute(),
        tasks: await allTasksOf(ctx, 'purchase', p.id),
        links: await linksOn('purchase', p.id),
        /** The projects it was bought for. */
        projects: await db()
          .selectFrom('projectPurchases as l')
          .innerJoin('projects as x', 'x.id', 'l.projectId')
          .select(['x.id', 'x.name', 'x.status', 'x.startedOn', 'x.targetDate'])
          .where('l.purchaseId', '=', p.id)
          .where('x.deletedAt', 'is', null)
          .orderBy('x.startedOn', 'desc')
          .orderBy('x.id', 'desc')
          .limit(100)
          .execute(),
        folder: (await findFolder({ type: 'purchase', id: p.id })) ?? null,
      };
    },
  }),
  'purchases.create': action({
    summary: 'Add a purchase',
    area: 'purchases',

    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      ...z.strictObject(purchaseFields).partial().required({ item: true }).shape,
      links: webLinks.optional(),
    }),
    run: async (_ctx, { links, assetIds, ...i }) => {
      await checkCategory(i.categoryId);
      const row = await db()
        .insertInto('purchases')
        .values({
          ...given(i),
          item: i.item,
          purchasedOn: i.purchasedOn ?? (await today()),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setAssets(row.id, assetIds);
      await addLinks({ type: 'purchase', id: row.id }, links);
      return row;
    },
  }),
  'purchases.update': action({
    summary: 'Change a purchase',
    area: 'purchases',

    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(purchaseFields).partial().shape }),
    run: async (_ctx, { id: pid, assetIds, ...i }) => {
      const was = await getPurchase(pid, true);
      await checkCategory(i.categoryId);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('purchases').set(set).where('id', '=', pid).execute();
      if (i.purchasedOn && i.purchasedOn !== was.purchasedOn)
        await countWarranties(pid, was.purchasedOn, i.purchasedOn);
      await setAssets(pid, assetIds);
      if (i.item || i.purchasedOn) await renameFolder({ type: 'purchase', id: pid });
    },
  }),
  'purchases.delete': action({
    summary: 'Delete a purchase. Its tasks stay, and so does what it was for',
    area: 'purchases',

    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    consent: dropsFiles('purchase'),
    run: async (ctx, i) => {
      // Before it is held, as whoever adds a file to it does.
      await lockFolders();
      await getPurchase(i.id, true);
      await settleFiles(ctx, { type: 'purchase', id: i.id }, i.files);
      // Whole rows, not what this person sees of them.
      await elevate('system', async () => {
        for (const t of ['taskPurchases', 'projectPurchases', 'assetPurchases', 'assetHistoryPurchases'] as const)
          await db().deleteFrom(t).where('purchaseId', '=', i.id).execute();
        await db().updateTable('warranties').set({ purchaseId: null }).where('purchaseId', '=', i.id).execute();
      });
      await db().updateTable('purchases').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'purchases.list_categories': action({
    summary: 'List the categories of purchases and stuff, in order',
    // Of both, so for whoever sees either.
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      if (ctx.access.purchases === 'none') requireAccess(ctx, 'stuff', 'some');
      const counts = new Map(
        (
          await db()
            .selectFrom('purchases')
            .select((eb) => ['categoryId', eb.fn.countAll<number>().as('n')])
            .where('deletedAt', 'is', null)
            .groupBy('categoryId')
            .execute()
        ).map((c) => [c.categoryId, Number(c.n)]),
      );
      const stuff = new Map(
        (
          await db()
            .selectFrom('assets')
            .select((eb) => ['categoryId', eb.fn.countAll<number>().as('n')])
            .where('deletedAt', 'is', null)
            .groupBy('categoryId')
            .execute()
        ).map((c) => [c.categoryId, Number(c.n)]),
      );
      return (await listCategories()).map(({ rank: _r, ...c }) => ({
        ...c,
        purchases: counts.get(c.id) ?? 0,
        stuff: stuff.get(c.id) ?? 0,
      }));
    },
  }),
  'purchases.create_category': action({
    summary: 'Add a purchase category, last in the order',
    area: 'purchases',

    effect: 'write',
    mcp: 'open',
    input: z.strictObject(categoryFields).partial().required({ name: true }),
    run: async (ctx, i) => {
      mayEditCategories(ctx, true);
      await lockCategories();
      return db()
        .insertInto('purchaseCategories')
        .values({
          ...given(i),
          name: i.name,
          rank: generateKeyBetween((await listCategories()).at(-1)?.rank ?? null, null),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'purchases.update_category': action({
    summary: 'Rename a purchase category, or change its icon',
    area: 'purchases',

    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(categoryFields).partial().shape }),
    run: async (ctx, { id: cid, ...i }) => {
      mayEditCategories(ctx);
      await checkCategory(cid);
      const set = given(i);
      if (Object.keys(set).length)
        await db().updateTable('purchaseCategories').set(set).where('id', '=', cid).execute();
    },
  }),
  'purchases.rank_category': action({
    summary: 'Move a purchase category to just after another, or first',
    area: 'purchases',

    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, after: id.nullable() }),
    run: async (ctx, i) => {
      mayEditCategories(ctx);
      await lockCategories();
      await checkCategory(i.id);
      await db()
        .updateTable('purchaseCategories')
        .set({ rank: rankAfter(await listCategories(), i.id, i.after) })
        .where('id', '=', i.id)
        .execute();
    },
  }),
  'purchases.delete_category': action({
    summary: 'Delete a category. Its purchases and stuff move to another, or to none',
    area: 'purchases',

    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, moveTo: id.nullable() }),
    run: async (ctx, i) => {
      mayEditCategories(ctx);
      if (i.id === i.moveTo) throw invalid('Choose another category for what is in it.');
      await lockCategories();
      await checkCategory(i.id);
      await checkCategory(i.moveTo);
      await elevate('system', async () => {
        for (const t of ['purchases', 'assets'] as const)
          await db().updateTable(t).set({ categoryId: i.moveTo }).where('categoryId', '=', i.id).execute();
      });
      await db().updateTable('purchaseCategories').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
};

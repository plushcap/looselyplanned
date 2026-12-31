import { PURCHASE_ICONS, PURCHASE_KINDS, addMonths, daysBetween } from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, cents, date, dropsAny, given, id, name, page, text } from '../core/action.ts';
import { requireWriteScope, type Ctx } from '../core/context.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { dropRoutines } from '../services/autos.ts';
import { dropsFiles, findFolder, foldersOf, lockFolders, renameFolder, settleFiles } from '../services/folders.ts';
import { holdPlace, homes, placeIn, routineIdsOf } from '../services/house.ts';
import {
  linksKept,
  saveSpecs,
  setWebLinks,
  specFields,
  specsKept,
  specsOf,
  webLinks,
  webLinksOf,
} from '../services/parts.ts';
import { rankAfter } from '../services/rank.ts';
import { allTasksOf, files } from './plans.ts';

// ── Purchases ────────────────────────────────────────────────────────────────────────
const purchaseFields = {
  item: name(160),
  categoryId: id.nullable().describe('One from purchases.list_categories, or null for none.'),
  store: text(120),
  location: text(120).describe('Where it is: a room, or a property’s address.'),
  purchasedOn: date,
  priceCents: cents.nullable(),
  orderNo: text(100),
  model: text(100),
  serial: text(100),
  notes: text(),
  homeId: id
    .nullable()
    .describe('The house it is in, from house.list, when it is an appliance or another part of one.'),
  roomId: id.nullable().describe('The room it is in. Its house follows.'),
};
const purchaseLinks = webLinks.optional().describe('Videos and pages about it. The whole list, in order.');
const warrantyFields = {
  name: name(),
  lengthMonths: z.number().int().min(1).max(1200).nullable(),
  coveredUntil: date,
  provider: text(120),
  planNo: text(100),
  claimContactId: id.nullable(),
};
export const coverage = (until: string | null, now: string) =>
  !until
    ? ('none' as const)
    : until < now
      ? ('ended' as const)
      : daysBetween(now, until) <= 90
        ? ('ends_soon' as const)
        : ('covered' as const);
/** Lists never show more than the last four of a policy or serial number. */
const last4 = (s: string): string => (s.length > 4 ? `•••• ${s.slice(-4)}` : s);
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
const categoryFields = {
  name: name(40),
  icon: z.enum(PURCHASE_ICONS),
  kind: z
    .enum(PURCHASE_KINDS)
    .describe("'property' is for homes and land: an address and closing papers, with no receipt or serial number."),
};
/** The household's categories are the Owner's to keep. The policies on the table say the same. */
const mayEditCategories = (ctx: Ctx, creating = false): void => {
  if (ctx.role !== 'owner') throw forbidden('Only the Owner changes the purchase categories.');
  if (ctx.agent && creating && !ctx.settings.agentsMayCreateCategories)
    throw forbidden('This household doesn’t let agents add categories.');
};
const listCategories = () =>
  db()
    .selectFrom('purchaseCategories')
    .select(['id', 'name', 'icon', 'kind', 'rank'])
    .where('deletedAt', 'is', null)
    .orderBy('rank')
    .execute();
const checkCategory = async (cid: string | null | undefined): Promise<void> => {
  if (cid && !(await listCategories()).some((c) => c.id === cid)) throw notFound('category');
};
/** One at a time, so two changes at once never land on the same place in the order. */
const lockCategories = () => sql`select pg_advisory_xact_lock(hashtext('lp-purchase-category-rank'))`.execute(db());
export const purchases = {
  'purchases.list': action({
    summary:
      'List purchases by category, newest first in each, with coverage and the totals. The totals are of the category asked for',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      status: z.enum(['all', 'covered', 'ends_soon', 'ended', 'no_receipt']).default('all'),
      categoryId: id.nullable().optional().describe('One category, or null for purchases in none.'),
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
          'p.categoryId',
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
      const categories = await listCategories(),
        place = new Map(categories.map((c, n) => [c.id, n]));
      // Only whether there is a receipt, or closing papers, read whole so one someone can't open still counts as there.
      const ids = rows.map((r) => r.id),
        papers = ids.length
          ? await elevate(
              'system',
              async () =>
                await db()
                  .selectFrom('documents as d')
                  .innerJoin(foldersOf('purchaseId', ids).as<'f'>('f'), 'f.id', 'd.folderId')
                  .select(['f.item as purchaseId', 'd.kind'])
                  .where('d.kind', 'in', ['receipt', 'closing', 'deed'])
                  .where('d.deletedAt', 'is', null)
                  // One filed elsewhere and linked here is on file too.
                  .union((eb) =>
                    eb
                      .selectFrom('documents as d')
                      .innerJoin('documentLinks as l', 'l.documentId', 'd.id')
                      .select(['l.purchaseId', 'd.kind'])
                      .where('l.purchaseId', 'in', ids)
                      .where('d.kind', 'in', ['receipt', 'closing', 'deed'])
                      .where('d.deletedAt', 'is', null),
                  )
                  .execute(),
            )
          : [];
      const withReceipt = new Set(papers.filter((d) => d.kind === 'receipt').map((d) => d.purchaseId)),
        withClosing = new Set(papers.filter((d) => d.kind !== 'receipt').map((d) => d.purchaseId));
      const all = rows
        .map((r) => {
          const at = place.get(r.categoryId ?? '');
          return {
            ...r,
            // One deleted as this was filed in it counts as none.
            categoryId: at === undefined ? null : r.categoryId,
            at: at ?? categories.length,
            property: at !== undefined && categories[at]!.kind === 'property',
            hasReceipt: withReceipt.has(r.id),
            hasClosingPapers: withClosing.has(r.id),
            coverage: coverage(r.coveredUntil, now),
            daysLeft: r.coveredUntil ? daysBetween(now, r.coveredUntil) : null,
          };
        })
        // Stable, so the newest stays first in each category. Those in none come last.
        .sort((a, b) => a.at - b.at);
      // A home has closing papers, and is never short of a receipt.
      const noReceipt = (p: (typeof all)[number]) => !p.property && !p.hasReceipt;
      const q = i.search?.toLowerCase();
      const matching = all.filter(
        (p) =>
          (i.status === 'all' ||
            (i.status === 'no_receipt'
              ? noReceipt(p)
              : i.status === 'covered'
                ? p.coverage === 'covered' || p.coverage === 'ends_soon'
                : p.coverage === i.status)) &&
          (!q || [p.item, p.store, p.location, p.serial, p.model, p.orderNo].some((v) => v.toLowerCase().includes(q))),
      );
      const inCategory = (p: { categoryId: string | null }) =>
          i.categoryId === undefined || p.categoryId === i.categoryId,
        found = matching.filter(inCategory),
        counted = all.filter(inCategory);
      const value = (of: typeof all) => of.reduce((a, p) => a + (p.priceCents ?? 0), 0);
      return {
        totals: {
          underWarranty: counted.filter((p) => p.coverage === 'covered' || p.coverage === 'ends_soon').length,
          endsSoon: counted.filter((p) => p.coverage === 'ends_soon').length,
          noReceipt: counted.filter(noReceipt).length,
          valueCents: value(counted),
        },
        // Every category in order, with how many of the purchases that match the status and search are in it.
        categories: [...categories, { id: null, name: 'No category', icon: 'package', kind: 'item' }].map((c, n) => {
          const of = matching.filter((p) => p.at === n);
          return { id: c.id, name: c.name, icon: c.icon, kind: c.kind, count: of.length, valueCents: value(of) };
        }),
        total: found.length,
        purchases: found
          .slice(i.offset, i.offset + i.limit)
          .map(({ serial, orderNo: _o, at: _a, property: _p, ...p }) => ({ ...p, serialLast4: last4(serial) })),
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
      const category = (await listCategories()).find((c) => c.id === p.categoryId),
        isHome = (await homes([p.id])).length > 0;
      return {
        ...p,
        categoryId: category?.id ?? null,
        category: category ? { id: category.id, name: category.name, icon: category.icon, kind: category.kind } : null,
        addedBy: (addedBy && addedBy.name) || null,
        warranties: warranties.map((w) => ({
          ...w,
          coverage: coverage(w.coveredUntil, now),
          daysLeft: daysBetween(now, w.coveredUntil),
        })),
        tasks: await allTasksOf(ctx, 'purchase', p.id),
        isHome,
        home: p.homeId
          ? ((await db()
              .selectFrom('purchases')
              .select(['id', 'item as name'])
              .where('id', '=', p.homeId)
              .where('deletedAt', 'is', null)
              .executeTakeFirst()) ?? null)
          : null,
        room: p.roomId
          ? ((await db().selectFrom('rooms').select(['id', 'name']).where('id', '=', p.roomId).executeTakeFirst()) ??
            null)
          : null,
        links: (await webLinksOf('purchaseId', [p.id])).map(({ of: _o, ...l }) => l),
        ...(await specsOf(p.id)),
        /** The projects it was bought for, or that worked on it. */
        projects: await db()
          .selectFrom('projectPurchases as l')
          .innerJoin('projects as x', 'x.id', 'l.projectId')
          .select([
            'x.id',
            'x.name',
            'x.status',
            'x.startedOn',
            'x.targetDate',
            sql<boolean>`l.is_about or ${isHome}`.as('isAbout'),
          ])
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
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      ...z.strictObject(purchaseFields).partial().required({ item: true }).shape,
      links: purchaseLinks,
    }),
    run: async (_ctx, { links, ...i }) => {
      await holdPlace(i);
      await checkCategory(i.categoryId);
      const row = await db()
        .insertInto('purchases')
        .values({
          ...given(i),
          ...(await placeIn(null, i)),
          item: i.item,
          purchasedOn: i.purchasedOn ?? (await today()),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setWebLinks('purchaseId', row.id, links);
      return row;
    },
  }),
  'purchases.update': action({
    summary: 'Change a purchase',
    area: 'purchases',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(purchaseFields).partial().shape, links: purchaseLinks }),
    consent: (ctx, i) => dropsAny(ctx, [linksKept('purchaseId', i.id, i.links)]),
    run: async (_ctx, { id: pid, links, ...i }) => {
      await holdPlace(i);
      await getPurchase(pid, true);
      await checkCategory(i.categoryId);
      const set = { ...given(i), ...(await placeIn(pid, i)) };
      if (Object.keys(set).length) await db().updateTable('purchases').set(set).where('id', '=', pid).execute();
      await setWebLinks('purchaseId', pid, links);
      if (i.item || i.purchasedOn) await renameFolder({ type: 'purchase', id: pid });
    },
  }),
  'purchases.delete': action({
    summary:
      'Delete a purchase. Its tasks stay. A house takes its rooms, paint, supplies and routine maintenance with it, and an agent needs to be allowed to change tasks too',
    area: 'purchases',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    consent: async (ctx, i) => {
      if ((await routineIdsOf(i.id)).length) requireWriteScope(ctx, 'tasks');
      return dropsFiles('purchase')(ctx, i);
    },
    run: async (ctx, i) => {
      // Before it is held, as whoever adds a file to it does.
      await lockFolders();
      await getPurchase(i.id, true);
      const routines = await routineIdsOf(i.id);
      if (routines.length) requireWriteScope(ctx, 'tasks');
      await dropRoutines(routines);
      await db().updateTable('purchases').set({ homeId: null, roomId: null }).where('homeId', '=', i.id).execute();
      await settleFiles(ctx, { type: 'purchase', id: i.id }, i.files);
      for (const t of ['taskPurchases', 'projectPurchases'] as const)
        await db().deleteFrom(t).where('purchaseId', '=', i.id).execute();
      await db().deleteFrom('rooms').where('homeId', '=', i.id).execute();
      await db().updateTable('purchases').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'purchases.save_specs': action({
    summary:
      'Save the sizes and specs of an appliance or a house: every card and line, in order. Send the ids of those that stay: any left out is deleted',
    area: 'purchases',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ purchaseId: id, ...specFields }),
    consent: (ctx, i) => dropsAny(ctx, specsKept(i.purchaseId, i.cards)),
    run: async (_ctx, { purchaseId, ...i }) => {
      await getPurchase(purchaseId, true);
      await saveSpecs({ purchaseId }, i);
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
  'purchases.list_categories': action({
    summary: 'List purchase categories in order',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async () => {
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
      return (await listCategories()).map(({ rank: _r, ...c }) => ({ ...c, purchases: counts.get(c.id) ?? 0 }));
    },
  }),
  'purchases.create_category': action({
    summary: 'Add a purchase category, last in the order',
    area: 'purchases',
    need: 'all',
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
    summary: 'Rename a purchase category, or change its icon or what it holds',
    area: 'purchases',
    need: 'all',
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
    need: 'all',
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
    summary: 'Delete a purchase category. Its purchases move to another, or to none',
    area: 'purchases',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, moveTo: id.nullable() }),
    run: async (ctx, i) => {
      mayEditCategories(ctx);
      if (i.id === i.moveTo) throw invalid('Choose another category for its purchases.');
      await lockCategories();
      await checkCategory(i.id);
      await checkCategory(i.moveTo);
      await db().updateTable('purchases').set({ categoryId: i.moveTo }).where('categoryId', '=', i.id).execute();
      await db().updateTable('purchaseCategories').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
};

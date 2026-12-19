import { addDays, addMonths, daysBetween, nextOccurrence } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, asksToShare, byId, cents, date, given, id, like, name, page, text } from '../core/action.ts';
import { requireWriteScope, type Ctx } from '../core/context.ts';
import { conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { afterCommit, db, elevate, onRollback, today } from '../db/db.ts';
import { discard, storePhoto } from '../services/files.ts';
import { assertMembers } from '../services/links.ts';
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
          'c.name as claimContactName',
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

// ── Contacts and their dates ─────────────────────────────────────────────────────────
const contactFields = {
  name: name(),
  category: text(40),
  detail: text(200),
  phones: z.array(text(40)).max(10),
  emails: z.array(z.email().max(254)).max(10),
  address: text(500),
  notes: text(),
  visibility: z.enum(['everyone', 'only_me']),
};
const dateFields = {
  kind: z.enum(['birthday', 'anniversary', 'custom']),
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
  year: z.number().int().min(1850).max(2200).nullable(),
  label: text(80),
  partnerName: text(120),
  dayOfNudge: z.boolean(),
  remindDaysBefore: z.number().int().min(0).max(365).nullable(),
  remindMemberIds: z.array(id).max(20),
  taskTitle: text(200).nullable().describe('A task to make each year, such as "Send Grandma a card". null for none.'),
  taskLeadDays: z.number().int().min(0).max(365).nullable(),
  taskAssigneeId: id.nullable(),
};
const visible = {
  contact: async (cid: string) =>
    (await db()
      .selectFrom('contacts')
      .selectAll()
      .where('id', '=', cid)
      .where('deletedAt', 'is', null)
      .executeTakeFirst()) ??
    (() => {
      throw notFound('contact');
    })(),
};
/** Which of the two contact rows of the matrix applies decides who may change it. */
const mayChange = (ctx: Ctx, c: { visibility: string }) => {
  requireWriteScope(ctx, c.visibility === 'everyone' ? 'shared_contacts' : 'private_contacts');
  if (c.visibility === 'everyone' ? ctx.access.shared_contacts !== 'all' : ctx.access.private_contacts !== 'own')
    throw forbidden();
};
const anyContacts = (ctx: Ctx) => {
  if (ctx.access.shared_contacts === 'none' && ctx.access.private_contacts === 'none') throw forbidden();
};
export async function upcomingDates(days: number, contactId?: string) {
  const now = await today();
  const rows = await db()
    .selectFrom('contactDates as d')
    .innerJoin('contacts as c', 'c.id', 'd.contactId')
    .select([
      'd.id',
      'd.contactId',
      'c.name as contactName',
      'c.visibility',
      'c.category',
      (eb) => eb('c.photoKey', 'is not', null).as('hasPhoto'),
      'd.kind',
      'd.month',
      'd.day',
      'd.year',
      'd.label',
      'd.partnerName',
      'd.dayOfNudge',
      'd.draftMessage',
      'd.draftYear',
    ])
    .where('c.deletedAt', 'is', null)
    .$if(!!contactId, (q) => q.where('c.id', '=', contactId!))
    .execute();
  return rows
    .map(({ draftMessage, draftYear, ...d }) => {
      const on = nextOccurrence(d.month, d.day, now),
        year = Number(on.slice(0, 4));
      return {
        ...d,
        on,
        daysUntil: daysBetween(now, on),
        turning: d.year ? year - d.year : null,
        draft: draftYear === year ? draftMessage : null,
      };
    })
    .filter((d) => d.daysUntil <= days)
    .sort((a, b) => a.daysUntil - b.daysUntil || a.contactName.localeCompare(b.contactName));
}
const ofDate = async (dateId: string) => {
  const d = await db()
    .selectFrom('contactDates as d')
    .innerJoin('contacts as c', 'c.id', 'd.contactId')
    .select(['d.id', 'd.contactId', 'd.month', 'd.day', 'c.visibility'])
    .where('d.id', '=', dateId)
    .where('c.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!d) throw notFound('date');
  return d;
};
const ofPrivate = async (_ctx: Ctx, i: { id: string }) => (await ofDate(i.id)).visibility === 'only_me';
export const contacts = {
  'contacts.list': action({
    summary: 'List contacts with their next important date',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      view: z.enum(['all', 'shared', 'private']).default('all'),
      category: text(40).optional(),
      search: text(200).optional(),
      ...page,
    }),
    run: async (ctx, i) => {
      anyContacts(ctx);
      let q = db().selectFrom('contacts').where('deletedAt', 'is', null);
      if (i.view !== 'all') q = q.where('visibility', '=', i.view === 'shared' ? 'everyone' : 'only_me');
      if (i.category) q = q.where('category', '=', i.category);
      if (i.search)
        q = q.where((eb) =>
          eb.or([
            eb('name', 'ilike', like(i.search!)),
            eb('detail', 'ilike', like(i.search!)),
            eb('notes', 'ilike', like(i.search!)),
            sql<boolean>`array_to_string(phones || emails, ' ') ilike ${like(i.search!)}`,
          ]),
        );
      const { n } = await q.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
      const rows = await q
        .select([
          'id',
          'name',
          'category',
          'detail',
          'phones',
          'emails',
          'visibility',
          (eb) => eb('photoKey', 'is not', null).as('hasPhoto'),
        ])
        .orderBy(sql`lower(name)`)
        .orderBy('id')
        .limit(i.limit)
        .offset(i.offset)
        .execute();
      const dates = await upcomingDates(366);
      const categories = (
        await db()
          .selectFrom('contacts')
          .select('category')
          .distinct()
          .where('deletedAt', 'is', null)
          .where('category', '!=', '')
          .orderBy('category')
          .execute()
      ).map((c) => c.category);
      return {
        total: Number(n),
        categories,
        contacts: rows.map((c) => ({ ...c, nextDate: dates.find((d) => d.contactId === c.id) ?? null })),
      };
    },
  }),
  'contacts.get': action({
    summary: 'See a contact, their dates, wished history and links',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      anyContacts(ctx);
      const { photoKey, ...c } = await visible.contact(i.id);
      const dates = await db()
        .selectFrom('contactDates')
        .selectAll()
        .where('contactId', '=', c.id)
        .orderBy('month')
        .orderBy('day')
        .execute();
      const wishes = await db()
        .selectFrom('dateWishes')
        .select(['contactDateId', 'year', 'how'])
        .where('contactDateId', 'in', [...dates.map((d) => d.id), sql<string>`null`])
        .orderBy('year')
        .execute();
      const next = await upcomingDates(366, c.id);
      const projects =
        ctx.access.projects === 'none'
          ? []
          : await db()
              .selectFrom('projectContacts as l')
              .innerJoin('projects as x', 'x.id', 'l.projectId')
              .select(['x.id', 'x.name'])
              .where('x.deletedAt', 'is', null)
              .where('l.contactId', '=', c.id)
              .execute();
      const trips = await db()
        .selectFrom('tripContacts as l')
        .innerJoin('trips as x', 'x.id', 'l.tripId')
        .select(['x.id', 'x.name'])
        .where('x.deletedAt', 'is', null)
        .where('l.contactId', '=', c.id)
        .execute();
      const purchasesOf = await db()
        .selectFrom('warranties as w')
        .innerJoin('purchases as p', 'p.id', 'w.purchaseId')
        .select(['p.id', 'p.item as name'])
        .distinct()
        .where('w.claimContactId', '=', c.id)
        .where('p.deletedAt', 'is', null)
        .execute();
      return {
        ...c,
        hasPhoto: !!photoKey,
        dates: dates.map((d) => ({
          ...d,
          next: next.find((n) => n.id === d.id) ?? null,
          wished: wishes.filter((w) => w.contactDateId === d.id).map(({ year, how }) => ({ year, how })),
        })),
        projects,
        trips,
        purchases: purchasesOf,
        tasks: await allTasksOf(ctx, 'contact', c.id),
        folder: (await findFolder({ type: 'contact', id: c.id })) ?? null,
      };
    },
  }),
  'contacts.create': action({
    summary: 'Add a contact',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject(contactFields).partial().required({ name: true }),
    ownOnly: (_ctx, i) => i.visibility === 'only_me',
    run: async (ctx, i) => {
      mayChange(ctx, { visibility: i.visibility ?? 'everyone' });
      return db()
        .insertInto('contacts')
        .values({ ...given(i), name: i.name })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update': action({
    summary: 'Change a contact',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(contactFields).partial().shape }),
    ownOnly: async (_ctx, i) => (await visible.contact(i.id)).visibility === 'only_me' && i.visibility !== 'everyone',
    // Sharing a private item needs the person's yes.
    consent: async (ctx, i) =>
      asksToShare(ctx) && i.visibility === 'everyone' && (await visible.contact(i.id)).visibility === 'only_me'
        ? 'person'
        : null,
    run: async (ctx, { id: cid, ...i }) => {
      const c = await visible.contact(cid);
      mayChange(ctx, c);
      if (i.visibility && i.visibility !== c.visibility) {
        mayChange(ctx, { visibility: i.visibility });
        if (c.ownerId !== ctx.memberId) throw forbidden('Only the person who added this contact can make it private.');
      }
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('contacts').set(set).where('id', '=', cid).execute();
      if (i.name) await renameFolder({ type: 'contact', id: cid });
    },
  }),
  'contacts.delete': action({
    summary: 'Delete a contact. Their tasks stay',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    ownOnly: async (_ctx, i) => (await visible.contact(i.id)).visibility === 'only_me',
    run: async (ctx, i) => {
      mayChange(ctx, await visible.contact(i.id));
      await settleFiles({ type: 'contact', id: i.id }, i.files);
      for (const t of ['taskContacts', 'projectContacts', 'tripContacts'] as const)
        await db().deleteFrom(t).where('contactId', '=', i.id).execute();
      await db().updateTable('contacts').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'contacts.set_photo': action({
    summary: 'Set a contact’s photo, or take it away',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      imageBase64: z.base64().max(14_000_000).nullable().describe('A JPEG, PNG or WebP. null removes the photo.'),
    }),
    ownOnly: async (_ctx, i) => (await visible.contact(i.id)).visibility === 'only_me',
    run: async (ctx, i) => {
      const c = await visible.contact(i.id);
      mayChange(ctx, c);
      const photoKey = i.imageBase64 ? await storePhoto(Buffer.from(i.imageBase64, 'base64')) : null;
      if (photoKey) onRollback(() => discard(photoKey));
      await db().updateTable('contacts').set({ photoKey }).where('id', '=', c.id).execute();
      // The old photo goes only once nothing can bring its row back.
      const old = c.photoKey;
      if (old) afterCommit(() => discard(old));
    },
  }),
  'contacts.add_date': action({
    summary: 'Add a birthday, anniversary or other date to a contact',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      contactId: id,
      ...z.strictObject(dateFields).partial().required({ kind: true, month: true, day: true }).shape,
    }),
    ownOnly: async (_ctx, i) => (await visible.contact(i.contactId)).visibility === 'only_me',
    run: async (ctx, i) => {
      const c = await visible.contact(i.contactId);
      mayChange(ctx, c);
      await assertMembers([...(i.remindMemberIds ?? []), i.taskAssigneeId]);
      if (
        i.kind !== 'custom' &&
        (await db()
          .selectFrom('contactDates')
          .select('id')
          .where('contactId', '=', c.id)
          .where('kind', '=', i.kind)
          .executeTakeFirst())
      )
        throw conflict(`This contact already has ${i.kind === 'birthday' ? 'a birthday' : 'an anniversary'}.`);
      // On by default for Family and Friends.
      const dayOfNudge = i.dayOfNudge ?? /^(family|friends?)$/i.test(c.category);
      return db()
        .insertInto('contactDates')
        .values({ ...given(i), contactId: c.id, kind: i.kind, month: i.month, day: i.day, dayOfNudge })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_date': action({
    summary: 'Change a contact’s date and its reminders',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(dateFields).partial().shape }),
    ownOnly: ofPrivate,
    run: async (ctx, { id: dateId, ...i }) => {
      mayChange(ctx, await ofDate(dateId));
      await assertMembers([...(i.remindMemberIds ?? []), i.taskAssigneeId]);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('contactDates').set(set).where('id', '=', dateId).execute();
    },
  }),
  'contacts.remove_date': action({
    summary: 'Remove a date from a contact',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ofPrivate,
    run: async (ctx, i) => {
      mayChange(ctx, await ofDate(i.id));
      await db().deleteFrom('contactDates').where('id', '=', i.id).execute();
    },
  }),
  'dates.upcoming': action({
    summary:
      'The important dates coming up. needsDraft: only those with a nudge on the day and no message drafted for this year yet',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      days: z.number().int().min(1).max(366).default(60),
      needsDraft: z.boolean().default(false),
    }),
    run: async (ctx, i) => {
      anyContacts(ctx);
      const dates = await upcomingDates(i.days);
      if (!i.needsDraft) return dates;
      // Only what this caller may draft. Past a year out the next occurrence is next year's, which isn't drafted yet.
      const may = (d: { visibility: string }) => {
        try {
          mayChange(ctx, d);
          return true;
        } catch {
          return false;
        }
      };
      return dates.filter((d) => d.dayOfNudge && d.draft === null && d.daysUntil <= 363 && may(d));
    },
  }),
  'dates.draft_message': action({
    summary: 'Draft this year’s message for a date. A person sends it',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, message: text(1000).trim().min(1) }),
    ownOnly: ofPrivate,
    run: async (ctx, i) => {
      const d = await ofDate(i.id);
      mayChange(ctx, d);
      await db()
        .updateTable('contactDates')
        .set({
          draftMessage: i.message,
          draftYear: Number(nextOccurrence(d.month, d.day, addDays(await today(), -1)).slice(0, 4)),
          draftBy: ctx.agent?.name ?? ctx.memberName,
        })
        .where('id', '=', d.id)
        .execute();
    },
  }),
  'dates.mark_wished': action({
    summary: 'Record that someone was wished for a date',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      how: z.enum(['text', 'call', 'other']).default('other'),
      year: z.number().int().min(1900).max(2200).optional(),
    }),
    ownOnly: () => true,
    run: async (ctx, i) => {
      const d = await ofDate(i.id);
      mayChange(ctx, d);
      // Yesterday's date counts as this year's: the belated card asks about it.
      const year = i.year ?? Number(nextOccurrence(d.month, d.day, addDays(await today(), -1)).slice(0, 4));
      await db()
        .insertInto('dateWishes')
        .values({ contactDateId: d.id, year, how: i.how })
        .onConflict((oc) => oc.columns(['contactDateId', 'year']).doNothing())
        .execute();
    },
  }),
};

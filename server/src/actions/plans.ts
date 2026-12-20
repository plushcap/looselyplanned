import { daysBetween } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, cents, date, given, id, name, page, text } from '../core/action.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { assertVisible } from '../services/links.ts';
import { findFolder, renameFolder, settleFiles } from '../services/folders.ts';
import { listTasks } from './tasks.ts';

export const files = z
  .enum(['keep', 'delete'])
  .default('keep')
  .describe('What happens to its files: keep them in their folder, or delete them too.');
const people = z.array(id).max(50);
/** Read together so each list page costs a fixed number of queries. */
export async function progress(
  kind: 'project' | 'trip',
  ids: string[],
): Promise<Map<string, { done: number; total: number }>> {
  if (!ids.length) return new Map();
  const { rows } = await sql<{ id: string; done: number; total: number }>`
    select l.${sql.ref(`${kind}_id`)} as id, count(t.completed_at)::int as done, count(*)::int as total
    from ${sql.table(`task_${kind}s`)} l join tasks t on t.id = l.task_id where t.deleted_at is null and l.${sql.ref(`${kind}_id`)} = any(${ids}::uuid[]) group by 1`.execute(
    db(),
  );
  return new Map(rows.map((r) => [r.id, { done: r.done, total: r.total }]));
}
const getProject = async (pid: string) =>
  (await db()
    .selectFrom('projects')
    .selectAll()
    .where('id', '=', pid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('project');
  })();
const getTrip = async (tid: string) =>
  (await db()
    .selectFrom('trips')
    .selectAll()
    .where('id', '=', tid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('trip');
  })();
const projectMembers = (ids: string[]) =>
  db()
    .selectFrom('projectMembers as l')
    .innerJoin('members as m', 'm.id', 'l.memberId')
    .select(['l.projectId as ownerId', 'm.id', 'm.name', 'm.tint'])
    .where('l.projectId', 'in', [...ids, sql<string>`null`])
    .execute();
const tripMembers = (ids: string[]) =>
  db()
    .selectFrom('tripMembers as l')
    .innerJoin('members as m', 'm.id', 'l.memberId')
    .select(['l.tripId as ownerId', 'm.id', 'm.name', 'm.tint'])
    .where('l.tripId', 'in', [...ids, sql<string>`null`])
    .execute();
async function setMembers(kind: 'project' | 'trip', itemId: string, memberIds: string[]): Promise<void> {
  if (kind === 'project') {
    await db().deleteFrom('projectMembers').where('projectId', '=', itemId).execute();
    if (memberIds.length)
      await db()
        .insertInto('projectMembers')
        .values([...new Set(memberIds)].map((memberId) => ({ projectId: itemId, memberId })))
        .execute();
  } else {
    await db().deleteFrom('tripMembers').where('tripId', '=', itemId).execute();
    if (memberIds.length)
      await db()
        .insertInto('tripMembers')
        .values([...new Set(memberIds)].map((memberId) => ({ tripId: itemId, memberId })))
        .execute();
  }
}
const budget = (key: 'projectId' | 'tripId', itemId: string) =>
  db()
    .selectFrom('budgetLines')
    .select(['id', 'name', 'amountCents'])
    .where(key, '=', itemId)
    .orderBy('createdAt')
    .execute();
export const allTasksOf = async (
  ctx: Parameters<typeof listTasks>[0],
  type: 'project' | 'trip' | 'contact' | 'person' | 'purchase',
  itemId: string,
) =>
  ctx.access.tasks === 'none'
    ? []
    : (await listTasks(ctx, { view: 'everyone', sort: 'rank', linkedTo: { type, id: itemId }, limit: 200, offset: 0 }))
        .tasks;

const projectFields = {
  name: name(),
  categoryId: id.nullable(),
  startedOn: date,
  targetDate: date.nullable(),
  notes: text(),
  budgetPlannedCents: cents.nullable(),
  status: z.enum(['active', 'done']),
  ownerIds: people,
};
const projectLink = z.strictObject({ type: z.enum(['contact', 'trip', 'purchase']), id });
export const projects = {
  'projects.list': action({
    summary: 'List projects with their progress',
    area: 'projects',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ status: z.enum(['active', 'done', 'all']).default('active'), ...page }),
    run: async (_ctx, i) => {
      const rows = await db()
        .selectFrom('projects as p')
        .leftJoin('taskCategories as c', 'c.id', 'p.categoryId')
        .select([
          'p.id',
          'p.name',
          'p.status',
          'p.startedOn',
          'p.targetDate',
          'p.budgetPlannedCents',
          'p.categoryId',
          'c.name as categoryName',
        ])
        .where('p.deletedAt', 'is', null)
        .$if(i.status !== 'all', (q) => q.where('p.status', '=', i.status))
        .orderBy('p.targetDate', (o) => o.asc().nullsLast())
        .orderBy('p.id')
        .limit(i.limit)
        .offset(i.offset)
        .execute();
      const ids = rows.map((r) => r.id);
      const [counts, owners, spent, contacts, trips] = [
        await progress('project', ids),
        await projectMembers(ids),
        await db()
          .selectFrom('budgetLines')
          .select(['projectId', (eb) => eb.fn.sum<number>('amountCents').as('n')])
          .where('projectId', 'in', [...ids, sql<string>`null`])
          .groupBy('projectId')
          .execute(),
        await db()
          .selectFrom('projectContacts as l')
          .innerJoin('contacts as x', 'x.id', 'l.contactId')
          .select(['l.projectId', 'x.id', 'x.displayName as name'])
          .where('x.deletedAt', 'is', null)
          .where('l.projectId', 'in', [...ids, sql<string>`null`])
          .execute(),
        await db()
          .selectFrom('projectTrips as l')
          .innerJoin('trips as x', 'x.id', 'l.tripId')
          .select(['l.projectId', 'x.id', 'x.name'])
          .where('x.deletedAt', 'is', null)
          .where('l.projectId', 'in', [...ids, sql<string>`null`])
          .execute(),
      ];
      return rows.map((r) => ({
        ...r,
        progress: counts.get(r.id) ?? { done: 0, total: 0 },
        owners: owners.filter((o) => o.ownerId === r.id),
        spentCents: Number(spent.find((s) => s.projectId === r.id)?.n ?? 0),
        links: [
          ...contacts
            .filter((x) => x.projectId === r.id)
            .map((x) => ({ type: 'contact' as const, id: x.id, name: x.name })),
          ...trips.filter((x) => x.projectId === r.id).map((x) => ({ type: 'trip' as const, id: x.id, name: x.name })),
        ],
      }));
    },
  }),
  'projects.get': action({
    summary: 'See a project: tasks, notes, budget and links',
    area: 'projects',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const p = await getProject(i.id);
      const lines = await budget('projectId', p.id);
      const [contacts, trips, purchases] = [
        await db()
          .selectFrom('projectContacts as l')
          .innerJoin('contacts as x', 'x.id', 'l.contactId')
          .select(['x.id', 'x.displayName as name'])
          .where('x.deletedAt', 'is', null)
          .where('l.projectId', '=', p.id)
          .execute(),
        await db()
          .selectFrom('projectTrips as l')
          .innerJoin('trips as x', 'x.id', 'l.tripId')
          .select(['x.id', 'x.name'])
          .where('x.deletedAt', 'is', null)
          .where('l.projectId', '=', p.id)
          .execute(),
        await db()
          .selectFrom('projectPurchases as l')
          .innerJoin('purchases as x', 'x.id', 'l.purchaseId')
          .select(['x.id', 'x.item as name'])
          .where('x.deletedAt', 'is', null)
          .where('l.projectId', '=', p.id)
          .execute(),
      ];
      return {
        ...p,
        owners: await projectMembers([p.id]),
        budgetLines: lines,
        spentCents: lines.reduce((a, l) => a + l.amountCents, 0),
        contacts,
        trips,
        purchases,
        tasks: await allTasksOf(ctx, 'project', p.id),
        folder: (await findFolder({ type: 'project', id: p.id })) ?? null,
      };
    },
  }),
  'projects.create': action({
    summary: 'Add a project',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject(projectFields).partial().required({ name: true }),
    run: async (ctx, { ownerIds, ...i }) => {
      const row = await db()
        .insertInto('projects')
        .values({ ...given(i), name: i.name, startedOn: i.startedOn ?? (await today()) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setMembers('project', row.id, ownerIds ?? [ctx.memberId]);
      return row;
    },
  }),
  'projects.update': action({
    summary: 'Change a project',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(projectFields).partial().shape }),
    run: async (_ctx, { id: pid, ownerIds, ...i }) => {
      await getProject(pid);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('projects').set(set).where('id', '=', pid).execute();
      if (ownerIds) await setMembers('project', pid, ownerIds);
      if (i.name || i.startedOn) await renameFolder({ type: 'project', id: pid });
    },
  }),
  'projects.delete': action({
    summary: 'Delete a project. Its tasks stay',
    area: 'projects',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    run: async (_ctx, i) => {
      await getProject(i.id);
      await settleFiles({ type: 'project', id: i.id }, i.files);
      for (const t of ['taskProjects', 'projectContacts', 'projectTrips', 'projectPurchases'] as const)
        await db().deleteFrom(t).where('projectId', '=', i.id).execute();
      await db().updateTable('projects').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'projects.link': action({
    summary: 'Link a project to a contact, trip or purchase',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, to: projectLink }),
    run: async (_ctx, i) => {
      await getProject(i.id);
      await assertVisible(i.to);
      if (i.to.type === 'contact')
        await db()
          .insertInto('projectContacts')
          .values({ projectId: i.id, contactId: i.to.id })
          .onConflict((oc) => oc.doNothing())
          .execute();
      if (i.to.type === 'trip')
        await db()
          .insertInto('projectTrips')
          .values({ projectId: i.id, tripId: i.to.id })
          .onConflict((oc) => oc.doNothing())
          .execute();
      if (i.to.type === 'purchase')
        await db()
          .insertInto('projectPurchases')
          .values({ projectId: i.id, purchaseId: i.to.id })
          .onConflict((oc) => oc.doNothing())
          .execute();
    },
  }),
  'projects.unlink': action({
    summary: 'Remove a link from a project',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, to: projectLink }),
    run: async (_ctx, i) => {
      if (i.to.type === 'contact')
        await db()
          .deleteFrom('projectContacts')
          .where('projectId', '=', i.id)
          .where('contactId', '=', i.to.id)
          .execute();
      if (i.to.type === 'trip')
        await db().deleteFrom('projectTrips').where('projectId', '=', i.id).where('tripId', '=', i.to.id).execute();
      if (i.to.type === 'purchase')
        await db()
          .deleteFrom('projectPurchases')
          .where('projectId', '=', i.id)
          .where('purchaseId', '=', i.to.id)
          .execute();
    },
  }),
  'projects.add_budget_line': action({
    summary: 'Record money spent on a project',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, name: name(), amountCents: cents }),
    run: async (_ctx, i) => {
      await getProject(i.id);
      return db()
        .insertInto('budgetLines')
        .values({ projectId: i.id, name: i.name, amountCents: i.amountCents })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'projects.remove_budget_line': action({
    summary: 'Remove a project budget line',
    area: 'projects',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await db().deleteFrom('budgetLines').where('id', '=', i.id).where('projectId', 'is not', null).execute();
    },
  }),
};

const tripFields = {
  name: name(),
  destination: text(200),
  startDate: date.nullable(),
  endDate: date.nullable(),
  budgetCents: cents.nullable(),
  travelerIds: people,
};
const itemFields = {
  day: date,
  startsAt: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 14:30.')
    .nullable(),
  kind: z.enum(['drive', 'stay', 'food', 'activity', 'ticket']),
  title: name(160),
  details: text(2000),
  confirmationCode: text(100).nullable(),
};
export const trips = {
  'trips.list': action({
    summary: 'List trips: upcoming, being planned, and past',
    area: 'trips',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async () => {
      const now = await today();
      const rows = await db()
        .selectFrom('trips as t')
        .select([
          't.id',
          't.name',
          't.destination',
          't.startDate',
          't.endDate',
          't.budgetCents',
          (eb) =>
            eb
              .selectFrom('itineraryItems as i')
              .select((e) => e.fn.countAll<number>().as('n'))
              .whereRef('i.tripId', '=', 't.id')
              .where('i.confirmationCode', 'is not', null)
              .as('bookings'),
        ])
        .where('t.deletedAt', 'is', null)
        .orderBy('t.startDate', (o) => o.asc().nullsLast())
        .orderBy('t.id')
        .execute();
      const ids = rows.map((r) => r.id),
        travelers = await tripMembers(ids),
        counts = await progress('trip', ids);
      return rows.map((r) => ({
        ...r,
        bookings: Number(r.bookings),
        travelers: travelers.filter((t) => t.ownerId === r.id),
        progress: counts.get(r.id) ?? { done: 0, total: 0 },
        status: !r.startDate
          ? ('planning' as const)
          : (r.endDate ?? r.startDate) < now
            ? ('past' as const)
            : ('upcoming' as const),
        daysUntil: r.startDate ? daysBetween(now, r.startDate) : null,
      }));
    },
  }),
  'trips.get': action({
    summary: 'See a trip: itinerary, packing, bookings, budget and tasks',
    area: 'trips',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const t = await getTrip(i.id);
      const itinerary = await db()
        .selectFrom('itineraryItems')
        .select(['id', 'day', 'startsAt', 'kind', 'title', 'details', 'confirmationCode'])
        .where('tripId', '=', t.id)
        .orderBy('day')
        .orderBy('startsAt', (o) => o.asc().nullsFirst())
        .orderBy('id')
        .execute();
      const packing = await db()
        .selectFrom('packingItems as p')
        .leftJoin('members as m', 'm.id', 'p.memberId')
        .select(['p.id', 'p.name', 'p.packed', 'p.memberId', 'm.name as memberName'])
        .where('p.tripId', '=', t.id)
        .orderBy('p.createdAt')
        .execute();
      const contacts = await db()
        .selectFrom('tripContacts as l')
        .innerJoin('contacts as x', 'x.id', 'l.contactId')
        .select(['x.id', 'x.displayName as name'])
        .where('x.deletedAt', 'is', null)
        .where('l.tripId', '=', t.id)
        .execute();
      const lines = await budget('tripId', t.id);
      return {
        ...t,
        daysUntil: t.startDate ? daysBetween(await today(), t.startDate) : null,
        travelers: await tripMembers([t.id]),
        itinerary,
        packing,
        contacts,
        budgetLines: lines,
        spentCents: lines.reduce((a, l) => a + l.amountCents, 0),
        tasks: await allTasksOf(ctx, 'trip', t.id),
        folder: (await findFolder({ type: 'trip', id: t.id })) ?? null,
      };
    },
  }),
  'trips.create': action({
    summary: 'Add a trip',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject(tripFields).partial().required({ name: true }),
    run: async (ctx, { travelerIds, ...i }) => {
      const row = await db()
        .insertInto('trips')
        .values({ ...given(i), name: i.name })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setMembers('trip', row.id, travelerIds ?? [ctx.memberId]);
      return row;
    },
  }),
  'trips.update': action({
    summary: 'Change a trip',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(tripFields).partial().shape }),
    run: async (_ctx, { id: tid, travelerIds, ...i }) => {
      await getTrip(tid);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('trips').set(set).where('id', '=', tid).execute();
      if (travelerIds) await setMembers('trip', tid, travelerIds);
      if (i.name || i.startDate !== undefined) await renameFolder({ type: 'trip', id: tid });
    },
  }),
  'trips.delete': action({
    summary: 'Delete a trip. Its tasks stay',
    area: 'trips',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    run: async (ctx, i) => {
      if (ctx.role === 'kid') throw forbidden('Kids can change trips but not delete them.');
      await getTrip(i.id);
      await settleFiles({ type: 'trip', id: i.id }, i.files);
      for (const t of ['taskTrips', 'tripContacts', 'projectTrips'] as const)
        await db().deleteFrom(t).where('tripId', '=', i.id).execute();
      await db().updateTable('trips').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'trips.add_itinerary_item': action({
    summary: 'Add a plan to a day of a trip',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      tripId: id,
      ...z.strictObject(itemFields).partial().required({ day: true, kind: true, title: true }).shape,
    }),
    run: async (_ctx, i) => {
      await getTrip(i.tripId);
      return db()
        .insertInto('itineraryItems')
        .values({ ...given(i), tripId: i.tripId, day: i.day, kind: i.kind, title: i.title })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'trips.update_itinerary_item': action({
    summary: 'Change an itinerary item',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(itemFields).partial().shape }),
    run: async (_ctx, { id: itemId, ...i }) => {
      const set = given(i);
      if (!Object.keys(set).length) throw invalid('Nothing to change.');
      if (
        !(await db().updateTable('itineraryItems').set(set).where('id', '=', itemId).returning('id').executeTakeFirst())
      )
        throw notFound('plan');
    },
  }),
  'trips.remove_itinerary_item': action({
    summary: 'Remove an itinerary item',
    area: 'trips',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await db().deleteFrom('itineraryItems').where('id', '=', i.id).execute();
    },
  }),
  'trips.add_packing_item': action({
    summary: 'Add something to a trip’s packing list',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ tripId: id, name: name(), memberId: id.nullable().optional() }),
    run: async (_ctx, i) => {
      await getTrip(i.tripId);
      return db()
        .insertInto('packingItems')
        .values({ tripId: i.tripId, name: i.name, memberId: i.memberId ?? null })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'trips.set_packed': action({
    summary: 'Tick or untick a packing item',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, packed: z.boolean() }),
    run: async (_ctx, i) => {
      if (
        !(await db()
          .updateTable('packingItems')
          .set({ packed: i.packed })
          .where('id', '=', i.id)
          .returning('id')
          .executeTakeFirst())
      )
        throw notFound('packing item');
    },
  }),
  'trips.remove_packing_item': action({
    summary: 'Remove a packing item',
    area: 'trips',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await db().deleteFrom('packingItems').where('id', '=', i.id).execute();
    },
  }),
  'trips.add_budget_line': action({
    summary: 'Record money spent on a trip',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, name: name(), amountCents: cents }),
    run: async (_ctx, i) => {
      await getTrip(i.id);
      return db()
        .insertInto('budgetLines')
        .values({ tripId: i.id, name: i.name, amountCents: i.amountCents })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'trips.remove_budget_line': action({
    summary: 'Remove a trip budget line',
    area: 'trips',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await db().deleteFrom('budgetLines').where('id', '=', i.id).where('tripId', 'is not', null).execute();
    },
  }),
  'trips.link_contact': action({
    summary: 'Link a contact to a trip',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, contactId: id }),
    run: async (_ctx, i) => {
      await getTrip(i.id);
      await assertVisible({ type: 'contact', id: i.contactId });
      await db()
        .insertInto('tripContacts')
        .values({ tripId: i.id, contactId: i.contactId })
        .onConflict((oc) => oc.doNothing())
        .execute();
    },
  }),
  'trips.unlink_contact': action({
    summary: 'Unlink a contact from a trip',
    area: 'trips',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, contactId: id }),
    run: async (_ctx, i) => {
      await db().deleteFrom('tripContacts').where('tripId', '=', i.id).where('contactId', '=', i.contactId).execute();
    },
  }),
};

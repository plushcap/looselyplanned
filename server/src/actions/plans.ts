import { addDays, daysBetween, type RepeatRule } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, cents, date, dropsAny, given, id, name, page, text } from '../core/action.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import type { Ctx } from '../core/context.ts';
import { homes, isWorkedOn } from '../services/house.ts';
import { linksKept, setWebLinks, webLinks, webLinksOf } from '../services/parts.ts';
import { assertVisible, isPrivateContact, isPrivateLink, type LinkType } from '../services/links.ts';
import {
  assertInProject,
  hiddenTasks,
  lateness,
  lockRanks,
  lockWaits,
  requireTasks,
  rollUp,
  type Roll,
} from '../services/planning.ts';
import { dropsFiles, findFolder, lockFolders, renameFolder, settleFiles } from '../services/folders.ts';
import { milestonesOf, spending } from './milestones.ts';
import { endRanks, listTasks, usualAssignee } from './tasks.ts';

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
const getProject = async (pid: string, hold = false) =>
  (await db()
    .selectFrom('projects')
    .selectAll()
    .where('id', '=', pid)
    .where('deletedAt', 'is', null)
    .$if(hold, (q) => q.forNoKeyUpdate())
    .executeTakeFirst()) ??
  (() => {
    throw notFound('project');
  })();
const getTrip = async (tid: string, hold = false) =>
  (await db()
    .selectFrom('trips')
    .selectAll()
    .where('id', '=', tid)
    .where('deletedAt', 'is', null)
    .$if(hold, (q) => q.forNoKeyUpdate())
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
    .select(['id', 'name', 'amountCents', 'milestoneId'])
    .where(key, '=', itemId)
    .orderBy('createdAt')
    .execute();
export const allTasksOf = async (
  ctx: Parameters<typeof listTasks>[0],
  type: LinkType,
  itemId: string,
  more: { limit?: number; but?: 'routines' } = {},
) =>
  ctx.access.tasks === 'none'
    ? []
    : (
        await listTasks(ctx, {
          view: 'everyone',
          sort: 'rank',
          linkedTo: { type, id: itemId },
          limit: 200,
          offset: 0,
          ...more,
        })
      ).tasks;
/** More tasks than any household's project has. */
const MOST = 1000;
const STATUSES = ['planned', 'active', 'on_hold', 'done'] as const;

const projectFields = {
  name: name(),
  categoryId: id.nullable(),
  startedOn: date,
  targetDate: date.nullable(),
  notes: text(),
  budgetPlannedCents: cents.nullable(),
  status: z
    .enum(STATUSES)
    .describe('While it is on hold, its open tasks leave Home and every list, and nothing in it is late.'),
  defaultAssignee: z
    .enum(['creator', 'nobody'])
    .describe('Who gets a new task in it that names nobody: whoever adds it, or nobody.'),
  ownerIds: people,
};
/** What a project's tasks say of it. */
const rolled = (p: { status: string; targetDate: string | null }, r: Roll, now: string) => ({
  progress: { done: r.done, total: r.total },
  startsOn: r.startsOn,
  dueOn: r.dueOn,
  late: lateness(p.targetDate, r.openDueOn, now, p.status === 'on_hold' || p.status === 'done'),
});
const projectLink = z.strictObject({ type: z.enum(['contact', 'trip', 'purchase', 'auto', 'room']), id });
const about = z
  .boolean()
  .optional()
  .describe('Of a purchase: the work is on it, so its price isn’t spent here. A house always is.');
const PROJECT_LINKS = {
  contact: { table: 'projectContacts', column: 'contactId' },
  trip: { table: 'projectTrips', column: 'tripId' },
  purchase: { table: 'projectPurchases', column: 'purchaseId' },
  auto: { table: 'projectAutos', column: 'autoId' },
  room: { table: 'projectRooms', column: 'roomId' },
} as const;
/** The rooms, or the outside, that projects work on, each with its house. */
const projectRooms = (ids: string[]) =>
  db()
    .selectFrom('projectRooms as l')
    .innerJoin('rooms as x', 'x.id', 'l.roomId')
    .select(['l.projectId', 'x.id', 'x.name', 'x.homeId'])
    .where('l.projectId', 'in', [...ids, sql<string>`null`])
    .execute();
const projectCars = (ids: string[]) =>
  db()
    .selectFrom('projectAutos as l')
    .innerJoin('autos as x', 'x.id', 'l.autoId')
    .select(['l.projectId', 'x.id', 'x.name'])
    .where('x.deletedAt', 'is', null)
    .where('l.projectId', 'in', [...ids, sql<string>`null`])
    .execute();
/** n ids that sort in the order made, for rows that name each other. */
const newIds = async (n: number): Promise<string[]> =>
  (await sql<{ id: string }>`select uuidv7() as id from generate_series(1, ${n}) order by 1`.execute(db())).rows.map(
    (r) => r.id,
  );
/** A yearly task comes back on its due date, so a copy on other days doesn't keep the old one. */
const onItsDay = ({ day, ...rule }: RepeatRule): RepeatRule =>
  day === undefined || rule.unit === 'year' ? rule : { ...rule, day };
/** The IDs and visits that a project's tasks were made for, held as they are until this is done. In elevate: only their ids. */
const holdMadeFor = (projectId: string): Promise<string[]> =>
  elevate('system', async () => {
    const ids: string[] = [];
    for (const [table, column] of [
      ['identityDocuments', 'identityDocumentId'],
      ['healthVisits', 'healthVisitId'],
    ] as const) {
      const held = await db()
        .selectFrom(table as 'identityDocuments')
        .select('id')
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('taskProjects as l')
            .innerJoin('tasks as t', 't.id', 'l.taskId')
            .select(`t.${column}`)
            .where('l.projectId', '=', projectId)
            .where('t.deletedAt', 'is', null),
        )
        .orderBy('id')
        .forShare()
        .execute();
      ids.push(...held.map((r) => r.id));
    }
    return ids;
  });
async function copyProject(
  ctx: Ctx,
  i: {
    id: string;
    name: string;
    startedOn: string;
    tasks: boolean;
    workItems: boolean;
    people: boolean;
    budget: boolean;
  },
): Promise<{ id: string }> {
  const was = await getProject(i.id),
    now = await today(),
    by = daysBetween(was.startedOn, i.startedOn),
    moved = (d: string | null) => (d ? addDays(d, by) : null),
    here = new Set(
      (await db().selectFrom('members').select('id').where('deletedAt', 'is', null).execute()).map((m) => m.id),
    );
  const { id: pid } = await db()
    .insertInto('projects')
    .values({
      name: i.name,
      categoryId: was.categoryId,
      startedOn: i.startedOn,
      targetDate: moved(was.targetDate),
      budgetPlannedCents: i.budget ? was.budgetPlannedCents : null,
      defaultAssignee: was.defaultAssignee,
      status: i.startedOn > now ? 'planned' : 'active',
      statusSince: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const on = i.people ? (await projectMembers([was.id])).map((m) => m.id).filter((m) => here.has(m)) : [];
  await setMembers('project', pid, on.length ? on : [ctx.memberId]);

  // Old id to new, of what comes along.
  const stones = new Map<string, string>(),
    tasks = new Map<string, string>();
  if (i.tasks) {
    // An ID or a visit is hidden before its task is copied, or after, when the copy is hidden with it.
    const madeFor = await holdMadeFor(was.id);
    // What is in which milestone, and what waits for what, as they are at one moment: read apart, they could make a circle.
    await lockRanks();
    await lockWaits();
    const from = await db().selectFrom('milestones').selectAll().where('projectId', '=', was.id).execute();
    (await newIds(from.length)).forEach((n, at) => stones.set(from[at]!.id, n));
    if (from.length) {
      await db()
        .insertInto('milestones')
        .values(
          from.map((m) => ({
            id: stones.get(m.id)!,
            projectId: pid,
            name: m.name,
            description: m.description,
            completedWhen: m.completedWhen,
            targetDate: moved(m.targetDate),
            budgetPlannedCents: i.budget ? m.budgetPlannedCents : null,
            rank: m.rank,
          })),
        )
        .execute();
      const owners = i.people
        ? await db()
            .selectFrom('milestoneMembers')
            .select(['milestoneId', 'memberId'])
            .where('milestoneId', 'in', [...stones.keys()])
            .execute()
        : [];
      const kept = owners.filter((o) => here.has(o.memberId));
      if (kept.length)
        await db()
          .insertInto('milestoneMembers')
          .values(kept.map((o) => ({ milestoneId: stones.get(o.milestoneId)!, memberId: o.memberId })))
          .execute();
    }
    const all = await db()
      .selectFrom('taskProjects as l')
      .innerJoin('tasks as t', 't.id', 'l.taskId')
      .innerJoin('taskCategories as c', 'c.id', 't.categoryId')
      .selectAll('t')
      .select('l.milestoneId')
      .where('l.projectId', '=', was.id)
      .where('t.deletedAt', 'is', null)
      // The car or the house has that already.
      .where('t.routineId', 'is', null)
      // One made for something only since then came too late.
      .where(
        sql<boolean>`(num_nonnulls(t.identity_document_id, t.health_visit_id) = 0
          or coalesce(t.identity_document_id, t.health_visit_id) = any(${madeFor}::uuid[]))`,
      )
      .orderBy('t.id')
      .limit(MOST * 5)
      .execute();
    // The first of each task that repeats: the rest come as it is done again.
    const series = new Map<string, (typeof all)[number]>();
    for (const t of all) if (!series.has(t.seriesId ?? t.id)) series.set(t.seriesId ?? t.id, t);
    const once = [...series.values()].sort((a, b) =>
      a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id < b.id ? -1 : 1,
    );
    if (once.length > MOST) throw invalid(`A project with more than ${MOST} tasks can’t be copied.`);
    if (once.length) {
      requireTasks(ctx);
      const usual = await usualAssignee(ctx, [pid]),
        ids = await newIds(once.length),
        ranks = await endRanks(once.length);
      // Every one of a series, so that a work item of a later one goes with the copy.
      const bySeries = new Map([...series.keys()].map((k) => [k, ids[once.indexOf(series.get(k)!)]!]));
      for (const t of all) tasks.set(t.id, bySeries.get(t.seriesId ?? t.id)!);
      await db()
        .insertInto('tasks')
        .values(
          once.map((t, at) => ({
            id: ids[at]!,
            title: t.title,
            notes: t.notes,
            categoryId: t.categoryId,
            priority: t.priority,
            private: t.private,
            identityDocumentId: t.identityDocumentId,
            healthVisitId: t.healthVisitId,
            startOn: moved(t.startOn),
            dueOn: moved(t.dueOn),
            assigneeId:
              ctx.access.tasks === 'own'
                ? ctx.memberId
                : i.people && (!t.assigneeId || here.has(t.assigneeId))
                  ? t.assigneeId
                  : usual,
            repeatRule: t.repeatRule && JSON.stringify(by ? onItsDay(t.repeatRule as RepeatRule) : t.repeatRule),
            repeatAnchor: t.repeatAnchor,
            repeatUntil: moved(t.repeatUntil),
            repeatLeft: t.repeatLeft,
            rank: ranks[at]!,
          })),
        )
        .execute();
      await db()
        .insertInto('taskProjects')
        .values(
          once.map((t, at) => ({
            taskId: ids[at]!,
            projectId: pid,
            milestoneId: t.milestoneId ? (stones.get(t.milestoneId) ?? null) : null,
          })),
        )
        .execute();
      await copyWaits(new Map(once.map((t, at) => [t.id, ids[at]!])), stones);
    }
  }
  if (i.workItems) {
    const from = await db()
      .selectFrom('workItems')
      .select(['title', 'details', 'milestoneId', 'taskId'])
      .where('projectId', '=', was.id)
      .orderBy('id')
      .limit(MOST + 1)
      .execute();
    if (from.length > MOST) throw invalid(`A project with more than ${MOST} work items can’t be copied.`);
    // Those of a hidden task go only where it goes: on their own they would show to everyone.
    const left = [...new Set(from.flatMap((w) => (w.taskId && !tasks.has(w.taskId) ? [w.taskId] : [])))],
      hidden = await hiddenTasks(left),
      kept = from.filter((w) => !w.taskId || !hidden.has(w.taskId));
    if (kept.length)
      await db()
        .insertInto('workItems')
        .values(
          kept.map((w) => ({
            projectId: pid,
            title: w.title,
            details: w.details,
            milestoneId: w.milestoneId ? (stones.get(w.milestoneId) ?? null) : null,
            taskId: w.taskId ? (tasks.get(w.taskId) ?? null) : null,
          })),
        )
        .execute();
  }
  return { id: pid };
}
/**
 * The waits between what was copied, each task as itself: joined by their series, they could close a circle. What waited
 * for something else waits for nothing.
 */
async function copyWaits(tasks: Map<string, string>, stones: Map<string, string>): Promise<void> {
  const from = await db()
    .selectFrom('taskWaits')
    .select(['taskId', 'onTaskId', 'onMilestoneId'])
    .where('taskId', 'in', [...tasks.keys()])
    .execute();
  const to = from
    .map((w) => ({
      taskId: tasks.get(w.taskId)!,
      onTaskId: (w.onTaskId && tasks.get(w.onTaskId)) || null,
      onMilestoneId: (w.onMilestoneId && stones.get(w.onMilestoneId)) || null,
    }))
    .filter((w) => w.onTaskId ?? w.onMilestoneId);
  if (to.length) await db().insertInto('taskWaits').values(to).execute();
}
async function linkProject(
  projectId: string,
  to: z.infer<typeof projectLink>,
  milestoneId?: string | null,
  isAbout?: boolean,
): Promise<void> {
  if (milestoneId && to.type !== 'purchase') throw invalid('Only a purchase goes in a milestone.');
  await assertInProject(projectId, milestoneId);
  await assertVisible(to);
  if (to.type === 'purchase') {
    // Written down for a house too, for when it isn't one any more.
    const set = given({ milestoneId, isAbout: (await homes([to.id])).length ? true : isAbout });
    await db()
      .insertInto('projectPurchases')
      .values({ projectId, purchaseId: to.id, ...set })
      .onConflict((oc) =>
        Object.keys(set).length ? oc.columns(['projectId', 'purchaseId']).doUpdateSet(set) : oc.doNothing(),
      )
      .execute();
  } else {
    const { table, column } = PROJECT_LINKS[to.type];
    await sql`insert into ${sql.table(table)} (project_id, ${sql.ref(column)}) values (${projectId}, ${to.id}) on conflict do nothing`.execute(
      db(),
    );
  }
}
export const projects = {
  'projects.list': action({
    summary: 'List projects with their progress, when their tasks run, and which are late',
    area: 'projects',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ status: z.enum([...STATUSES, 'all']).default('active'), ...page }),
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
      const now = await today(),
        roll = await rollUp('project', ids);
      const [owners, spent, cars, rooms, contacts, trips] = [
        await projectMembers(ids),
        await spending(ids),
        await projectCars(ids),
        await projectRooms(ids),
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
        ...rolled(r, roll(r.id), now),
        owners: owners.filter((o) => o.ownerId === r.id),
        spentCents: spent.filter((s) => s.projectId === r.id).reduce((a, s) => a + s.cents, 0),
        links: [
          ...contacts
            .filter((x) => x.projectId === r.id)
            .map((x) => ({ type: 'contact' as const, id: x.id, name: x.name })),
          ...trips.filter((x) => x.projectId === r.id).map((x) => ({ type: 'trip' as const, id: x.id, name: x.name })),
          ...cars.filter((x) => x.projectId === r.id).map((x) => ({ type: 'auto' as const, id: x.id, name: x.name })),
          ...rooms
            .filter((x) => x.projectId === r.id)
            .map((x) => ({ type: 'room' as const, id: x.id, name: x.name, homeId: x.homeId })),
        ],
      }));
    },
  }),
  'projects.get': action({
    summary: 'See a project: milestones, tasks, work items, notes, budget and links',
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
          .innerJoin('purchases as p', 'p.id', 'l.purchaseId')
          .select(['p.id', 'p.item as name', 'p.priceCents', 'l.milestoneId', isWorkedOn.as('isAbout')])
          .where('p.deletedAt', 'is', null)
          .where('l.projectId', '=', p.id)
          .orderBy('p.id')
          .execute(),
      ];
      return {
        ...p,
        ...rolled(p, (await rollUp('project', [p.id]))(p.id), await today()),
        owners: await projectMembers([p.id]),
        milestones: await milestonesOf(p),
        workItems: await db()
          .selectFrom('workItems')
          .select(['id', 'title', 'details', 'doneAt', 'milestoneId', 'taskId'])
          .where('projectId', '=', p.id)
          .orderBy('id')
          .execute(),
        budgetLines: lines,
        /** Its lines and what was bought for it. */
        spentCents: [
          ...lines.map((l) => l.amountCents),
          ...purchases.map((x) => (x.isAbout ? 0 : (x.priceCents ?? 0))),
        ].reduce((a, n) => a + n, 0),
        contacts,
        trips,
        purchases,
        autos: (await projectCars([p.id])).map(({ projectId: _p, ...x }) => x),
        rooms: (await projectRooms([p.id])).map(({ projectId: _p, ...x }) => x),
        links: (await webLinksOf('projectId', [p.id])).map(({ of: _o, ...l }) => l),
        tasks: await allTasksOf(ctx, 'project', p.id, { limit: MOST }),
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
    input: z.strictObject({
      ...z.strictObject(projectFields).partial().required({ name: true }).shape,
      links: z
        .array(projectLink.extend({ about }))
        .max(20)
        .optional()
        .describe('What it is for, such as a car, a house or a room.'),
      webLinks: webLinks.optional(),
    }),
    run: async (ctx, { ownerIds, links = [], webLinks: pages, ...i }) => {
      const row = await db()
        .insertInto('projects')
        .values({
          ...given(i),
          name: i.name,
          startedOn: i.startedOn ?? (await today()),
          statusSince: await today(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setMembers('project', row.id, ownerIds ?? [ctx.memberId]);
      for (const { about: isAbout, ...l } of links) await linkProject(row.id, l, undefined, isAbout);
      await setWebLinks('projectId', row.id, pages);
      return row;
    },
  }),
  'projects.update': action({
    summary: 'Change a project',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(projectFields).partial().shape, webLinks: webLinks.optional() }),
    consent: (ctx, i) => dropsAny(ctx, [linksKept('projectId', i.id, i.webLinks)]),
    run: async (_ctx, { id: pid, ownerIds, webLinks: pages, ...i }) => {
      const was = await getProject(pid, true);
      const set = {
        ...given(i),
        ...(i.status && i.status !== was.status && { statusSince: await today() }),
      };
      if (Object.keys(set).length) await db().updateTable('projects').set(set).where('id', '=', pid).execute();
      if (ownerIds) await setMembers('project', pid, ownerIds);
      await setWebLinks('projectId', pid, pages);
      if (i.name || i.startedOn) await renameFolder({ type: 'project', id: pid });
    },
  }),
  'projects.copy': action({
    summary:
      'Copy a project with its dates moved. Everything starts not done. Spending, notes, files and other links stay behind',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      name: name(),
      startedOn: date.describe('Every date moves by as many days as this is from the old start.'),
      tasks: z.boolean().default(true).describe('Its milestones and tasks. A task that repeats is copied once.'),
      workItems: z.boolean().default(true),
      people: z.boolean().default(true).describe('Who is on the project and owns each milestone and task.'),
      budget: z.boolean().default(true).describe('What was planned, not what was spent.'),
    }),
    run: copyProject,
  }),
  'projects.delete': action({
    summary: 'Delete a project. Its tasks stay',
    area: 'projects',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    consent: dropsFiles('project'),
    run: async (ctx, i) => {
      // Before it is held, as whoever adds a file to it does.
      await lockFolders();
      await getProject(i.id, true);
      await settleFiles(ctx, { type: 'project', id: i.id }, i.files);
      // Nothing waits for a milestone that is gone, whoever's task it was.
      await elevate('system', () =>
        sql`delete from task_waits w using milestones m where m.id = w.on_milestone_id and m.project_id = ${i.id}`.execute(
          db(),
        ),
      );
      for (const t of [
        'taskProjects',
        'projectContacts',
        'projectTrips',
        'projectPurchases',
        'projectAutos',
        'projectRooms',
      ] as const)
        await db().deleteFrom(t).where('projectId', '=', i.id).execute();
      await db().updateTable('projects').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'projects.link': action({
    summary:
      'Link a project to a contact, trip, purchase, car or room. A purchase’s price counts as spent, unless the work is about it',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      to: projectLink,
      milestoneId: id.nullable().optional().describe('Of a purchase: the milestone its price counts in.'),
      about,
    }),
    ownOnly: (_ctx, i) => isPrivateLink(i.to),
    run: async (_ctx, i) => {
      await getProject(i.id);
      await linkProject(i.id, i.to, i.milestoneId, i.about);
    },
  }),
  'projects.unlink': action({
    summary: 'Remove a link from a project',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, to: projectLink }),
    ownOnly: (_ctx, i) => isPrivateLink(i.to),
    run: async (_ctx, i) => {
      const { table, column } = PROJECT_LINKS[i.to.type];
      await sql`delete from ${sql.table(table)} where project_id = ${i.id} and ${sql.ref(column)} = ${i.to.id}`.execute(
        db(),
      );
    },
  }),
  'projects.add_budget_line': action({
    summary: 'Record money spent on a project. Linked purchases count already',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, name: name(), amountCents: cents, milestoneId: id.nullable().optional() }),
    run: async (_ctx, i) => {
      await getProject(i.id);
      await assertInProject(i.id, i.milestoneId);
      return db()
        .insertInto('budgetLines')
        .values({ projectId: i.id, name: i.name, amountCents: i.amountCents, milestoneId: i.milestoneId ?? null })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'projects.update_budget_line': action({
    summary: 'Change a project budget line, or put it in a milestone',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      name: name().optional(),
      amountCents: cents.optional(),
      milestoneId: id.nullable().optional(),
    }),
    run: async (_ctx, { id: lineId, ...i }) => {
      const line = await db()
        .selectFrom('budgetLines')
        .select('projectId')
        .where('id', '=', lineId)
        .where('projectId', 'is not', null)
        .executeTakeFirst();
      if (!line) throw notFound('budget line');
      await getProject(line.projectId!);
      await assertInProject(line.projectId!, i.milestoneId);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('budgetLines').set(set).where('id', '=', lineId).execute();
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
    consent: dropsFiles('trip'),
    run: async (ctx, i) => {
      if (ctx.role === 'kid') throw forbidden('Kids can change trips but not delete them.');
      // Before it is held, as whoever adds a file to it does.
      await lockFolders();
      await getTrip(i.id, true);
      await settleFiles(ctx, { type: 'trip', id: i.id }, i.files);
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
    ownOnly: (_ctx, i) => isPrivateContact(i.contactId),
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
    ownOnly: (_ctx, i) => isPrivateContact(i.contactId),
    run: async (_ctx, i) => {
      await db().deleteFrom('tripContacts').where('tripId', '=', i.id).where('contactId', '=', i.contactId).execute();
    },
  }),
};

import {
  ASSET_AREAS,
  isAsset,
  PRIORITIES,
  previewDates,
  repeatRule,
  showsFrom,
  type AssetKind,
  type RepeatRule,
} from '@lp/shared';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, asksAll, byId, date, drops, given, id, like, name, page, text } from '../core/action.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { requireWriteScope, type Ctx } from '../core/context.ts';
import { db, elevate, today } from '../db/db.ts';
import {
  assertMembers,
  assertVisible,
  chipsFor,
  linkRef,
  linkTask,
  unlinkTask,
  TASK_LINKS,
  type LinkRef,
} from '../services/links.ts';
import {
  boughtFor,
  correctDone,
  dayDone,
  deleteRoutine,
  finish,
  holdAssetsOf,
  isCurrentTurn,
  keepLines,
  linesLost,
  moveDue,
  mayReopen,
  reopen,
  syncLines,
  type For,
} from '../services/maintenance.ts';
import {
  assertInProject,
  assertNoCircle,
  circle,
  getMilestone,
  lockRanks,
  lockWaits,
  releaseWork,
  tasksOnHold,
  waitsOf,
} from '../services/planning.ts';
import { usesParts } from '../services/parts.ts';
import { losesNext, nextTurn } from '../services/repeats.ts';
import { linksOn } from '../services/web-links.ts';

const fields = {
  title: name(200),
  notes: text(),
  categoryId: id,
  priority: z.enum(PRIORITIES),
  startOn: date.nullable().describe('When to start on it. No later than dueOn.'),
  dueOn: date.nullable(),
  assigneeId: id
    .nullable()
    .describe('The one person who does it. Defaults to you, or to nobody in a project set up that way.'),
  repeat: repeatRule.nullable().describe('null for a task that does not repeat.'),
  repeatAnchor: z
    .enum(['due', 'done'])
    .describe('Count the next date from the old due date, or from the day it was done.'),
  repeatUntil: date.nullable(),
  repeatTimes: z.number().int().min(1).max(1000).nullable().describe('How many more times it repeats.'),
};
export async function getTask(taskId: string, hold = false) {
  const t = await db()
    .selectFrom('tasks')
    .selectAll()
    .where('id', '=', taskId)
    .where('deletedAt', 'is', null)
    .$if(hold, (q) => q.forNoKeyUpdate())
    .executeTakeFirst();
  if (!t) throw notFound('task');
  return t;
}
/**
 * A task to change, and the cars, houses and things it is for: `its`, the one whose routine maintenance it is. Those are held
 * before the task, always, and the task is read again after any wait. Not FOR UPDATE: a wait on this task holds its key
 * while it holds the lock that telling who waits takes.
 */
async function holdTask(taskId: string, hold = false, and: string[] = []) {
  await getTask(taskId);
  const those = await holdAssetsOf(taskId, and),
    t = await getTask(taskId, hold);
  return { those, its: t.routineId ? those.find((a) => a.isItsRoutine) : undefined, t };
}
/** The category a new task goes in: the one asked for, or the first. */
export async function categoryFor(categoryId: string | undefined) {
  const category = await db()
    .selectFrom('taskCategories')
    .select(['id', 'defaultPriority'])
    .where('deletedAt', 'is', null)
    .$if(!!categoryId, (q) => q.where('id', '=', categoryId!))
    .orderBy('rank')
    .limit(1)
    .executeTakeFirst();
  if (!category) throw invalid('Choose a category.');
  return category;
}
/** What the routine maintenance that a task is a turn of belongs to. */
const routineOf = (taskId: string) =>
  elevate('system', () =>
    db()
      .selectFrom('tasks as t')
      .innerJoin('routines as r', 'r.id', 't.routineId')
      .innerJoin('assets as a', 'a.id', 'r.assetId')
      .select(['r.id', 'a.id as assetId', 'a.kind', 'a.name'])
      .$narrowType<{ kind: For['kind'] }>()
      .where('t.id', '=', taskId)
      .where('a.deletedAt', 'is', null)
      .executeTakeFirst(),
  );
/** Routine maintenance is ended, or comes round more or less often, for whoever may change what it is for. */
const requireKeeper = (ctx: Ctx, kind: For['kind'], does: string): void => {
  if (ctx.access[ASSET_AREAS[kind]] !== 'all')
    throw forbidden(`This is routine maintenance. Someone who can change what it is for ${does}.`);
  requireWriteScope(ctx, ASSET_AREAS[kind]);
};
/** The car, house or thing that a link leads to. */
const assetOf = async (to: LinkRef): Promise<string[]> =>
  isAsset(to.type)
    ? [to.id]
    : to.type === 'room'
      ? (await db().selectFrom('rooms').select('homeId').where('id', '=', to.id).execute()).map((r) => r.homeId)
      : [];
const PACE = ['repeat', 'repeatTimes', 'repeatAnchor', 'repeatUntil'] as const;
const setsPace = (i: { [K in (typeof PACE)[number]]?: unknown }): boolean => PACE.some((k) => i[k] !== undefined);
const waitRef = z.strictObject({ type: z.enum(['task', 'milestone']), id });
const inOrder = (startOn: string | null | undefined, dueOn: string | null | undefined): void => {
  if (startOn && dueOn && startOn > dueOn) throw invalid('A task can’t start after it is due.');
};
/** Who gets a task that names nobody: whoever adds it, unless one of its projects says nobody. */
export async function usualAssignee(ctx: Ctx, projectIds: string[]): Promise<string | null> {
  if (!projectIds.length) return ctx.memberId;
  const nobody = await db()
    .selectFrom('projects')
    .select('id')
    .where('id', 'in', projectIds)
    .where('defaultAssignee', '=', 'nobody')
    .executeTakeFirst();
  return nobody ? null : ctx.memberId;
}
/** Places after everything, in order. */
export const endRanks = async (n: number): Promise<string[]> => {
  await lockRanks();
  // After every task and every place in every list, the ones an agent can't see included, so a new task comes last in
  // each and never ties with a place. Only the key is used.
  const last = await elevate('system', async () => {
    const [t, r] = await Promise.all([
      db()
        .selectFrom('tasks')
        .select((eb) => eb.fn.max('rank').as('r'))
        .executeTakeFirst(),
      db()
        .selectFrom('taskRanks')
        .select((eb) => eb.fn.max('rank').as('r'))
        .executeTakeFirst(),
    ]);
    return (
      [t?.r, r?.r]
        .filter((x): x is string => !!x)
        .sort()
        .at(-1) ?? null
    );
  });
  return generateNKeysBetween(last, null, n);
};
export interface NewTask {
  title: string;
  notes?: string | undefined;
  categoryId?: string | undefined;
  priority?: (typeof PRIORITIES)[number] | undefined;
  startOn?: string | null | undefined;
  dueOn?: string | null | undefined;
  assigneeId?: string | null | undefined;
  sourceKey?: string;
}
export async function insertTask(t: NewTask, extra: Record<string, unknown> = {}): Promise<string> {
  await assertMembers([t.assigneeId]);
  inOrder(t.startOn, t.dueOn);
  const category = await categoryFor(t.categoryId);
  const row = await db()
    .insertInto('tasks')
    .values({
      title: t.title,
      notes: t.notes ?? '',
      categoryId: category.id,
      priority: t.priority ?? category.defaultPriority,
      startOn: t.startOn ?? null,
      dueOn: t.dueOn ?? null,
      assigneeId: t.assigneeId ?? null,
      sourceKey: t.sourceKey ?? null,
      rank: (await endRanks(1))[0]!,
      ...extra,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
/** Whether this person, or this client of theirs, may add a task. */
export const mayHaveTask = (ctx: Ctx): boolean => ctx.access.tasks === 'all';
/** What is linked to a room, or to something in a house, is linked to the house as well. */
const isLinkedTo = ({ type, id: item }: LinkRef) =>
  sql<boolean>`t.id in (select task_id from ${sql.table(TASK_LINKS[type].table)} where ${sql.ref(TASK_LINKS[type].column)} = ${item}::uuid
    ${
      type === 'house'
        ? sql`union all select l.task_id from task_rooms l join rooms x on x.id = l.room_id where x.home_id = ${item}::uuid
          union all select l.task_id from task_assets l join assets x on x.id = l.asset_id where x.home_id = ${item}::uuid and x.deleted_at is null`
        : sql``
    })`;

/** The list a view's order belongs to: this person's Mine, or Everyone. */
const listOf = (ctx: Ctx, view: 'mine' | 'everyone' | 'done') =>
  view === 'mine' ? sql<boolean>`r.member_id = ${ctx.memberId}::uuid` : sql<boolean>`r.member_id is null`;

export async function listTasks(
  ctx: Ctx,
  i: {
    view: 'mine' | 'everyone' | 'done';
    categoryId?: string | undefined;
    search?: string | undefined;
    sort: 'rank' | 'priority' | 'due';
    linkedTo?: LinkRef | undefined;
    later?: boolean | undefined;
    but?: 'routines' | undefined;
    open?: boolean | undefined;
    limit: number;
    offset: number;
  },
) {
  let q = db()
    .selectFrom('tasks as t')
    .innerJoin('taskCategories as c', 'c.id', 't.categoryId')
    .leftJoin('members as a', 'a.id', 't.assigneeId')
    .where('t.deletedAt', 'is', null);
  if (i.view === 'done') q = q.where('t.completedAt', 'is not', null);
  else if (!i.linkedTo)
    q = q.where('t.completedAt', 'is', null).where(sql<boolean>`t.id <> all(${await tasksOnHold()}::uuid[])`);
  if (i.open) q = q.where('t.completedAt', 'is', null);
  if (i.view === 'mine')
    q = q.where((eb) =>
      eb.or([
        eb('t.assigneeId', '=', ctx.memberId),
        // One nobody has yet is its maker's to remember, unless its project keeps those for whoever takes them.
        eb.and([
          eb('t.assigneeId', 'is', null),
          eb('t.createdBy', '=', ctx.memberId),
          eb.not(
            eb.exists(
              eb
                .selectFrom('taskProjects as l')
                .innerJoin('projects as p', 'p.id', 'l.projectId')
                .select('l.id')
                .whereRef('l.taskId', '=', 't.id')
                .where('p.defaultAssignee', '=', 'nobody')
                .where('p.deletedAt', 'is', null),
            ),
          ),
        ]),
      ]),
    );
  if (i.categoryId) q = q.where('t.categoryId', '=', i.categoryId);
  if (i.search)
    q = q.where((eb) => eb.or([eb('t.title', 'ilike', like(i.search!)), eb('t.notes', 'ilike', like(i.search!))]));
  if (i.linkedTo) q = q.where(isLinkedTo(i.linkedTo));
  if (i.but === 'routines') q = q.where('t.routineId', 'is', null);
  // Routine maintenance is a task from the start, but one that isn't due for months isn't on anyone's mind.
  const notYet =
    i.view === 'done' || i.linkedTo || i.search
      ? sql<boolean>`false`
      : sql<boolean>`(t.routine_id is not null and t.completed_at is null and coalesce(t.start_on > ${await today()}::date, true))`;
  const { n, later } = await q
    .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.countAll<number>().filterWhere(notYet).as('later')])
    .executeTakeFirstOrThrow();
  if (!i.later) q = q.where((eb) => eb.not(notYet));
  let rows = q.select([
    't.id',
    't.title',
    't.priority',
    't.startOn',
    't.dueOn',
    't.assigneeId',
    'a.name as assigneeName',
    'a.tint as assigneeTint',
    't.categoryId',
    'c.name as categoryName',
    't.repeatRule',
    't.repeatMiles',
    't.dueMiles',
    't.routineId',
    't.completedAt',
  ]);
  if (i.view === 'done' && i.sort === 'rank') rows = rows.orderBy('t.completedAt', 'desc');
  else if (i.linkedTo) rows = rows.orderBy((eb) => eb('t.completedAt', 'is not', null));
  if (i.sort === 'priority') rows = rows.orderBy('t.priority', 'desc');
  if (i.sort === 'due') rows = rows.orderBy('t.dueOn', (o) => o.asc().nullsLast());
  // Mine and Everyone each keep their own order: a task's place in the list, else its own rank.
  const tasks = await rows
    .orderBy(sql`coalesce((select r.rank from task_ranks r where r.task_id = t.id and ${listOf(ctx, i.view)}), t.rank)`)
    .orderBy('t.id')
    .limit(i.limit)
    .offset(i.offset)
    .execute();
  const chips = await chipsFor(tasks.map((t) => t.id)),
    waits = await waitsOf(tasks.map((t) => t.id));
  return {
    total: Number(n) - (i.later ? 0 : Number(later)),
    /** Routine maintenance that isn't due for a while: left out, unless it was asked for. */
    later: Number(later),
    tasks: tasks.map((t) => ({
      ...t,
      repeatRule: t.repeatRule as RepeatRule | null,
      links: chips.get(t.id) ?? [],
      waitingOn: waits.get(t.id) ?? [],
    })),
  };
}

/** Put a task in a project, in one of its milestones or in none. */
export async function placeTask(taskId: string, projectId: string, milestoneId: string | null): Promise<void> {
  await linkTask(taskId, { type: 'project', id: projectId });
  await assertInProject(projectId, milestoneId);
  await lockWaits();
  await db()
    .updateTable('taskProjects')
    .set({ milestoneId })
    .where('taskId', '=', taskId)
    .where('projectId', '=', projectId)
    .execute();
  await assertNoCircle(taskId, 'This can’t go in that milestone. Choose another, or none.');
}

export const tasks = {
  'tasks.list': action({
    summary:
      'List tasks. Open tasks of a project on hold are left out, except with linkedTo, and so is routine maintenance that isn’t due soon: later says how much. waitingOn is what must be done first',
    area: 'tasks',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      view: z.enum(['mine', 'everyone', 'done']).default('mine'),
      categoryId: id.optional(),
      search: text(200).optional(),
      sort: z.enum(['rank', 'priority', 'due']).default('rank'),
      linkedTo: linkRef.optional().describe('Every task linked to this item, done ones last.'),
      later: z.boolean().default(false).describe('Also routine maintenance that isn’t due for a while.'),
      ...page,
    }),
    run: (ctx, i) => listTasks(ctx, i.linkedTo && i.view === 'mine' ? { ...i, view: 'everyone' } : i),
  }),
  'tasks.get': action({
    summary: 'See a task, its links and its next dates',
    area: 'tasks',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const task = await getTask(i.id),
        // What it was made for isn't always for whoever has the task.
        { identityDocumentId: _i, healthVisitId: _v, ...t } = task;
      const rule = t.repeatRule as RepeatRule | null;
      const people = await db()
        .selectFrom('members')
        .select(['id', 'name', 'tint'])
        .where('id', 'in', [t.assigneeId, t.createdBy, t.completedBy].filter((x) => x !== null).concat(t.householdId))
        .execute();
      const of = t.routineId ? await routineOf(t.id) : undefined,
        sees = of && ctx.access[ASSET_AREAS[of.kind]] !== 'none';
      return {
        ...t,
        repeatRule: rule,
        /** What this is the routine maintenance of, for whoever may see it. */
        maintenance: sees
          ? { id: of.id, type: of.kind, assetId: of.assetId, name: of.name, links: await linksOn('routine', of.id) }
          : null,
        /** The household's day it was done. */
        doneOn: t.completedAt && (await dayDone(t.id)),
        /** Where it is in the history of what it is for, once it is done. */
        history: t.completedAt
          ? await db()
              .selectFrom('assetHistoryJobs as j')
              .innerJoin('assetHistory as h', 'h.id', 'j.historyId')
              .innerJoin('assets as a', 'a.id', 'h.assetId')
              .select(['h.id', 'a.id as assetId', 'a.kind as type', 'a.name', 'h.doneOn', 'h.costCents'])
              .$narrowType<{ type: AssetKind }>()
              .where('j.taskId', '=', t.id)
              .orderBy('h.id')
              .execute()
          : [],
        /** Whether someone wrote there what was used, paid or learned, which opening it again deletes. */
        filledIn: !!t.completedAt && (await linesLost(t.id)).length > 0,
        purchases: await db()
          .selectFrom('taskPurchases as l')
          .innerJoin('purchases as p', 'p.id', 'l.purchaseId')
          .select(['p.id', 'p.item as name', 'p.store', 'p.purchasedOn', 'p.priceCents'])
          .where('l.taskId', '=', t.id)
          .where('p.deletedAt', 'is', null)
          .orderBy('p.purchasedOn')
          .orderBy('p.id')
          .execute(),
        webLinks: await linksOn('task', t.id),
        /** Whether it is the one its routine is at, which goes with it. */
        currentTurn: !!t.routineId && (await isCurrentTurn(task)),
        links: (await chipsFor([t.id])).get(t.id) ?? [],
        assignee: people.find((p) => p.id === t.assigneeId) ?? null,
        waits: await db()
          .selectFrom('taskWaits as w')
          .leftJoin('tasks as x', 'x.id', 'w.onTaskId')
          .leftJoin('milestones as m', 'm.id', 'w.onMilestoneId')
          .leftJoin('projects as p', 'p.id', 'm.projectId')
          .leftJoin('members as a', 'a.id', 'x.assigneeId')
          .select([
            sql<'task' | 'milestone'>`case when x.id is null then 'milestone' else 'task' end`.as('type'),
            sql<string>`coalesce(x.id, m.id)`.as('id'),
            sql<string>`coalesce(x.title, m.name)`.as('name'),
            sql<string | null>`coalesce(x.due_on, m.target_date)`.as('on'),
            sql<boolean>`coalesce(x.completed_at, m.completed_at) is not null`.as('done'),
            'm.projectId',
            'a.name as assigneeName',
          ])
          .where('w.taskId', '=', t.id)
          .where('x.deletedAt', 'is', null)
          .where('p.deletedAt', 'is', null)
          .orderBy('w.id')
          .execute(),
        holdsUp: await db()
          .selectFrom('taskWaits as w')
          .innerJoin('tasks as x', 'x.id', 'w.taskId')
          .select(['x.id', 'x.title'])
          .where('w.onTaskId', '=', t.id)
          .where('x.deletedAt', 'is', null)
          .where('x.completedAt', 'is', null)
          .orderBy('w.id')
          .execute(),
        workItems: await db()
          .selectFrom('workItems as w')
          .innerJoin('projects as p', 'p.id', 'w.projectId')
          .select(['w.id', 'w.title', 'w.details', 'w.doneAt', 'w.projectId'])
          .where('w.taskId', '=', t.id)
          .where('p.deletedAt', 'is', null)
          .orderBy('w.id')
          .execute(),
        createdByName: people.find((p) => p.id === t.createdBy)?.name ?? null,
        // By miles, nobody knows yet.
        nextDates:
          rule && !t.repeatMiles
            ? previewDates(rule, t.dueOn ?? (await today()), Math.min(3, t.repeatLeft ?? 3), t.repeatUntil)
            : [],
      };
    },
  }),
  'tasks.create': action({
    summary: 'Add a task',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({
        ...fields,
        links: z.array(linkRef).max(50),
        milestoneId: id.describe('Put it in this milestone, and so in its project.'),
      })
      .partial()
      .required({ title: true }),

    run: async (ctx, i) => {
      const milestone = i.milestoneId ? await getMilestone(i.milestoneId) : null;
      const assigneeId =
        i.assigneeId === undefined
          ? await usualAssignee(ctx, [
              ...(i.links ?? []).filter((l) => l.type === 'project').map((l) => l.id),
              ...(milestone ? [milestone.projectId] : []),
            ])
          : i.assigneeId;
      const taskId = await insertTask(
        { ...i, assigneeId },
        {
          repeatRule: i.repeat ? JSON.stringify(i.repeat) : null,
          repeatAnchor: i.repeatAnchor ?? 'due',
          repeatUntil: i.repeatUntil ?? null,
          repeatLeft: i.repeatTimes ?? null,
        },
      );
      for (const l of i.links ?? []) await linkTask(taskId, l);
      await boughtFor(taskId);
      if (milestone) await placeTask(taskId, milestone.projectId, milestone.id);
      return { id: taskId };
    },
  }),
  'tasks.update': action({
    summary: 'Change a task, its repeat settings included',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      ...z.strictObject(fields).partial().shape,
      doneOn: date.optional().describe('The day it was done, of a done one. Its line in a history says the same.'),
    }),

    consent: async (ctx, i) => {
      const t = await getTask(i.id),
        of = setsPace(i) ? await routineOf(t.id) : undefined;
      // Before anyone is asked to approve what would then be refused.
      if (!of) return null;
      requireKeeper(ctx, of.kind, 'sets how often');
      const ends = i.repeat === null || !!i.repeatUntil || typeof i.repeatTimes === 'number';
      return of.kind !== 'auto' && !t.completedAt && ends
        ? drops('Ends this routine maintenance, now or later.')
        : null;
    },
    run: async (ctx, { id: taskId, repeat, repeatTimes, doneOn, ...i }) => {
      const open = await getTask(taskId),
        // Only what comes round, and what is in a history or is about to be, changes anything of what it is for.
        { its, t: was } =
          open.routineId || open.completedAt || i.title !== undefined
            ? await holdTask(taskId)
            : { its: undefined, t: open },
        car = its?.kind === 'auto' ? its.id : null,
        other = its && !car;
      if (its && i.dueOn === null) throw invalid('Routine maintenance is always due some day.');
      const pace = setsPace({ ...i, repeat, repeatTimes });
      if (other && pace) requireKeeper(ctx, its.kind, 'sets how often');
      if (doneOn && !was.completedAt) throw invalid('It isn’t done yet.');
      if (car) {
        if (pace || i.startOn !== undefined) throw invalid('How often this comes round is set on the car’s page.');
        if (i.dueOn && i.dueOn !== was.dueOn && (was.repeatMiles || was.dueMiles))
          throw invalid('This is due by mileage. Change that on the car’s page.');
        if (i.dueOn && i.dueOn !== was.dueOn && was.completedAt)
          throw invalid('This was done. Change when the next one is due.');
      }
      await assertMembers([i.assigneeId]);
      // When it shows follows from when it is due, and how often.
      if (other && (i.startOn === null || (i.startOn === undefined && (i.dueOn || repeat !== undefined)))) {
        const dueOn = i.dueOn ?? was.dueOn;
        if (dueOn) i.startOn = showsFrom(repeat === undefined ? (was.repeatRule as RepeatRule | null) : repeat, dueOn);
      }
      if (!car) inOrder(i.startOn === undefined ? was.startOn : i.startOn, i.dueOn === undefined ? was.dueOn : i.dueOn);
      const rule = was.repeatRule as RepeatRule | null;
      // A yearly task comes back on its due date, so moving the date moves the day with it.
      if (!car && repeat === undefined && i.dueOn && i.dueOn !== was.dueOn && rule?.unit === 'year' && rule.day) {
        const { day: _day, ...rest } = rule;
        repeat = rest;
      }
      const moves = car && i.dueOn && i.dueOn !== was.dueOn ? i.dueOn : null;
      const set = given({
        ...i,
        ...(car ? { dueOn: undefined } : {}),
        repeatRule: repeat === undefined ? undefined : repeat && JSON.stringify(repeat),
        repeatLeft: repeatTimes,
      });
      if (Object.keys(set).length) await db().updateTable('tasks').set(set).where('id', '=', taskId).execute();
      if (car && moves) await moveDue(car, was.routineId!, moves);
      if (was.completedAt && i.title !== undefined && i.title !== was.title)
        await elevate('system', () =>
          db().updateTable('assetHistoryJobs').set({ name: i.title! }).where('taskId', '=', taskId).execute(),
        );
      if (doneOn) await correctDone(ctx, { taskId }, { doneOn });
    },
  }),
  'tasks.delete': action({
    summary: 'Delete a task. The task routine maintenance is at takes the routine with it',
    area: 'tasks',
    effect: 'delete',
    mcp: 'open',
    consent: async (ctx, i) => {
      const t = await getTask(i.id);
      const of = await routineOf(t.id);
      // Before anyone is asked to approve what would then be refused.
      if (of && (!t.completedAt || (await isCurrentTurn(t)))) requireKeeper(ctx, of.kind, 'deletes it');
      return null;
    },
    input: byId,
    run: async (ctx, i) => {
      const { its, t } = await holdTask(i.id);
      if (its && (!t.completedAt || (await isCurrentTurn(t)))) {
        // It would only come back, or leave a car with maintenance nobody is told of.
        requireKeeper(ctx, its.kind, 'deletes it');
        await deleteRoutine(t.routineId!);
        if (!t.completedAt) return;
      }
      // What was done stays in the history.
      if (t.completedAt) await keepLines(t.id);
      await releaseWork(i.id);
      await db().updateTable('tasks').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'tasks.complete': action({
    summary:
      'Mark a task done. A repeating task gets its next one. What it is for, such as a car, a house or an appliance, gets a line in its history: maintenance.update_history fills in what was used, paid and learned',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, doneOn: date.optional().describe('When it was done, if not today.') }),
    run: async (ctx, i) => {
      const { those, t } = await holdTask(i.id, true);
      if (t.completedAt) return { nextId: null, nextDueOn: null, history: [] };
      const { history, ...next } = await finish(ctx, t, those, i.doneOn),
        takes = !!t.routineId && (await usesParts(t.routineId));
      return {
        ...next,
        /** The lines it wrote, for whoever may fill them in, and whether there is more to say than who did it and when. */
        history: history
          .filter((h) => ctx.access[ASSET_AREAS[h.kind]] === 'all')
          .map((h) => ({ id: h.id, assetId: h.assetId, type: h.kind, asks: h.kind === 'auto' || takes })),
      };
    },
  }),
  'tasks.reopen': action({
    summary:
      'Reopen a done task. Takes back the repeat it made, if nobody finished that, and its lines in the history of what it is for, with what was written there. The parts it used go back on the shelf',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    consent: async (_ctx, i) => {
      const t = await getTask(i.id);
      if (!t.completedAt) return null;
      await mayReopen(t);
      const next = await nextTurn(t.id),
        lost = await linesLost(t.id);
      return asksAll(
        lost.length ? drops('Deletes what was written in the history about this time it was done.', lost) : null,
        next && (await losesNext(t, next))
          ? drops('Deletes the next task it made, which was changed since.', [next.id])
          : null,
      );
    },
    input: byId,
    run: async (_ctx, i) => {
      const { those, t } = await holdTask(i.id, true);
      if (t.completedAt) await reopen(t, those);
    },
  }),
  'tasks.rank': action({
    summary:
      'Move a task to just after, or just before, another, in one list: Mine or Everyone. Each keeps its own order',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      after: id.optional(),
      before: id.optional(),
      list: z.enum(['mine', 'everyone']).default('mine'),
    }),
    run: async (ctx, i) => {
      if (!i.after === !i.before) throw invalid('Give the task it goes after, or the one it goes before.');
      await getTask(i.id);
      await lockRanks();
      await getTask((i.after ?? i.before)!);
      const memberId = i.list === 'mine' ? ctx.memberId : null;
      const places = db()
        .selectFrom('tasks as t')
        .leftJoin('taskRanks as r', (j) => j.onRef('r.taskId', '=', 't.id').on(listOf(ctx, i.list)))
        .select(sql<string>`coalesce(r.rank, t.rank)`.as('rank'))
        .where('t.deletedAt', 'is', null)
        .where('t.completedAt', 'is', null);
      const target = await places.where('t.id', '=', (i.after ?? i.before)!).executeTakeFirst();
      if (!target) throw invalid('That task is done: move it next to one still open.');
      const { rank } = target;
      const rest = places.where('t.id', '!=', i.id);
      const beyond = i.after
        ? await rest
            .where(sql`coalesce(r.rank, t.rank)`, '>', rank)
            .orderBy('rank')
            .limit(1)
            .executeTakeFirst()
        : await rest
            .where(sql`coalesce(r.rank, t.rank)`, '<', rank)
            .orderBy('rank', 'desc')
            .limit(1)
            .executeTakeFirst();
      const next = i.after
        ? generateKeyBetween(rank, beyond?.rank ?? null)
        : generateKeyBetween(beyond?.rank ?? null, rank);
      await db()
        .insertInto('taskRanks')
        .values({ taskId: i.id, memberId, rank: next })
        .onConflict((oc) => oc.columns(['taskId', 'memberId']).doUpdateSet({ rank: next }))
        .execute();
    },
  }),
  'tasks.link': action({
    summary: 'Link a task to a project, trip, contact, family member, purchase, car, house, room or thing',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',

    input: z.strictObject({ id, to: linkRef }),
    run: async (_ctx, i) => {
      const at = await assetOf(i.to);
      const were = at.length ? (await holdTask(i.id, false, at)).those : (await getTask(i.id), []);
      await linkTask(i.id, i.to);
      if (at.length) await syncLines(i.id, await holdAssetsOf(i.id), were);
      if (at.length || i.to.type === 'purchase') await boughtFor(i.id);
    },
  }),
  'tasks.unlink': action({
    summary: 'Remove a link from a task',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',

    input: z.strictObject({ id, to: linkRef }),
    run: async (_ctx, i) => {
      await getTask(i.id);
      if (i.to.type === 'project') {
        await assertVisible(i.to);
        await releaseWork(i.id, i.to.id);
      }
      const at = await assetOf(i.to);
      let were: For[] = [];
      if (at.length) {
        const { its, those } = await holdTask(i.id, false, at);
        were = those;
        if (i.to.type !== 'room' && its?.id === i.to.id)
          throw invalid('This is its routine maintenance, so it stays with it.');
      }
      await unlinkTask(i.id, i.to);
      if (at.length) await syncLines(i.id, await holdAssetsOf(i.id), were);
    },
  }),
  'tasks.set_milestone': action({
    summary: 'Put a task in a milestone of a project, or in none. Links it to the project if it wasn’t',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, projectId: id, milestoneId: id.nullable() }),
    run: async (_ctx, i) => {
      await getTask(i.id);
      await placeTask(i.id, i.projectId, i.milestoneId);
    },
  }),
  'tasks.wait_for': action({
    summary: 'Have a task wait until another task, or a milestone, is done',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, on: waitRef }),
    run: async (_ctx, i) => {
      await getTask(i.id);
      if (i.on.type === 'task') await getTask(i.on.id);
      else await getMilestone(i.on.id);
      if (i.on.id === i.id) throw circle();
      await lockWaits();
      await db()
        .insertInto('taskWaits')
        .values({ taskId: i.id, ...(i.on.type === 'task' ? { onTaskId: i.on.id } : { onMilestoneId: i.on.id }) })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await assertNoCircle(i.id);
    },
  }),
  'tasks.stop_waiting': action({
    summary: 'Have a task no longer wait for another task or a milestone',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, on: waitRef }),
    run: async (_ctx, i) => {
      await getTask(i.id);
      await db()
        .deleteFrom('taskWaits')
        .where('taskId', '=', i.id)
        .where(i.on.type === 'task' ? 'onTaskId' : 'onMilestoneId', '=', i.on.id)
        .execute();
    },
  }),
};

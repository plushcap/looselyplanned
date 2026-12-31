import { PRIORITIES, previewDates, repeatRule, showsFrom, type RepeatRule } from '@lp/shared';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  action,
  asksAll,
  asksPerson,
  asksToShare,
  byId,
  date,
  drops,
  given,
  id,
  like,
  name,
  page,
  text,
} from '../core/action.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { requireWriteScope, type Ctx } from '../core/context.ts';
import { db, elevate, today } from '../db/db.ts';
import {
  assertShowsRoutines,
  deleteRoutine,
  holdRoutineOf,
  isCurrentTurn,
  isLastTurn,
  logTick,
  moveDue,
  untick,
} from '../services/autos.ts';
import {
  assertMembers,
  assertVisible,
  chipsFor,
  isPrivateLink,
  linkRef,
  linkTask,
  unlinkTask,
  TASK_LINKS,
} from '../services/links.ts';
import {
  assertInProject,
  assertNoCircle,
  circle,
  getMilestone,
  hiddenTask,
  lockRanks,
  lockWaits,
  mayLoseWork,
  releaseWork,
  workGoes,
  workLost,
  tasksOnHold,
  waitsOf,
  lockRoutineCategories,
} from '../services/planning.ts';
import { DONE_SINCE, reopenTurn } from '../services/house.ts';
import { usesParts } from '../services/parts.ts';
import { finishTask, losesNext, nextTurn, reopenTask, type Task } from '../services/repeats.ts';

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
 * A task to change, and the routine it is a turn of, when it is routine maintenance, with its car or its house. That is
 * held before the task, always, and the task is read again after any wait. Not FOR UPDATE: a wait on this task holds its key while it holds the lock that
 * telling who waits takes.
 */
async function holdTask(taskId: string, hold = false) {
  const first = await getTask(taskId),
    of = first.routineId ? await holdRoutineOf(taskId) : null;
  return { of, t: first.routineId || hold ? await getTask(taskId, hold) : first };
}
export const isOwn = async (ctx: Ctx, taskId: string): Promise<boolean> => {
  const t = await db()
    .selectFrom('tasks')
    .select(['createdBy', 'assigneeId'])
    .where('id', '=', taskId)
    .executeTakeFirst();
  return !!t && (t.assigneeId === ctx.memberId || (t.createdBy === ctx.memberId && !t.assigneeId));
};
const isHidden = async (categoryId: string | undefined): Promise<boolean> =>
  !!categoryId &&
  (await db().selectFrom('taskCategories').select('visibility').where('id', '=', categoryId).executeTakeFirst())
    ?.visibility === 'owner';
/** The category a new task goes in: the one asked for, or the first. */
export async function categoryFor(categoryId: string | undefined) {
  const category = await db()
    .selectFrom('taskCategories')
    .select(['id', 'defaultPriority', 'visibility'])
    .where('deletedAt', 'is', null)
    .$if(!!categoryId, (q) => q.where('id', '=', categoryId!))
    .orderBy('rank')
    .limit(1)
    .executeTakeFirst();
  if (!category) throw invalid('Choose a category.');
  return category;
}
const own = { ownOnly: (ctx: Ctx, i: { id: string }) => isOwn(ctx, i.id) };
/** Whether what a time of a house's maintenance used or taught is written down, whoever may see the house. */
const isFilledIn = async (t: Task): Promise<boolean> =>
  !!t.routineId &&
  (t.doneNotes !== '' ||
    !!(await elevate('system', () =>
      db().selectFrom('taskParts').select('id').where('taskId', '=', t.id).limit(1).executeTakeFirst(),
    )));
const isOfHouse = async (t: Task): Promise<boolean> =>
  !!t.routineId &&
  !!(await elevate('system', () =>
    db()
      .selectFrom('routines')
      .select('id')
      .where('id', '=', t.routineId)
      .where('purchaseId', 'is not', null)
      .executeTakeFirst(),
  ));
/** A house's routine maintenance is ended, or comes round more or less often, for whoever may change the house. */
const requireHouse = (ctx: Ctx, does: string): void => {
  if (ctx.access.purchases !== 'all')
    throw forbidden(`This is a house’s routine maintenance. Someone who can change purchases ${does}.`);
  requireWriteScope(ctx, 'purchases');
};
const PACE = ['repeat', 'repeatTimes', 'repeatAnchor', 'repeatUntil'] as const;
const setsPace = (i: { [K in (typeof PACE)[number]]?: unknown }): boolean => PACE.some((k) => i[k] !== undefined);
const waitRef = z.strictObject({ type: z.enum(['task', 'milestone']), id });
const inOrder = (startOn: string | null | undefined, dueOn: string | null | undefined): void => {
  if (startOn && dueOn && startOn > dueOn) throw invalid('A task can’t start after it is due.');
};
/** Who gets a task that names nobody: whoever adds it, unless one of its projects says nobody. */
export async function usualAssignee(ctx: Ctx, projectIds: string[]): Promise<string | null> {
  if (!projectIds.length || ctx.access.tasks === 'own') return ctx.memberId;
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
  // After every task and every place in every list, the ones this person can't see included, so a new task comes last in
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
/** Whether this person, or this client of theirs, can be given a task of their own. */
export const mayHaveTask = (ctx: Ctx): boolean =>
  (ctx.access.tasks === 'all' || ctx.access.tasks === 'own') &&
  (!ctx.agent || ctx.agent.scopes.includes('tasks:write'));
/**
 * What these tasks were made for is now for fewer people, `sees`: each is private from now on. When someone else has one
 * too, it is left to whoever of `sees` has it, with all that is on it; when only others have it, it goes. One that
 * `person`, whom it is about, made stays theirs. A finished one stays with whoever had it. `lost` when an open one went
 * or is no longer for `sees`, and `kept` is one that still is. For the system scope.
 */
export async function takeTasks(
  ctx: Ctx,
  madeFor: { healthVisitId: string } | { identityDocumentId: string },
  person: string,
  sees: string[],
): Promise<{ lost: boolean; kept: string | null }> {
  const [column, of] = Object.entries(madeFor)[0] as ['healthVisitId' | 'identityDocumentId', string];
  const held = () =>
    db()
      .selectFrom('tasks')
      .select(['id', 'completedAt', 'createdBy'])
      .where(column, '=', of)
      .where('deletedAt', 'is', null)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute();
  let lost = false,
    kept: string | null = null;
  // Twice: someone finishing one while the first waits for it makes the next turn.
  await held();
  for (const task of await held()) {
    const went = await takeTask(ctx, task, person, sees);
    lost ||= went;
    if (!went && !task.completedAt) kept = task.id;
  }
  return { lost, kept };
}
async function takeTask(
  ctx: Ctx,
  task: { id: string; completedAt: Date | null; createdBy: string | null },
  person: string,
  sees: string[],
): Promise<boolean> {
  const taskId = task.id;
  // Whoever is to do it, before whoever made it. Someone who has left has nothing any more.
  const have = (
      await db()
        .selectFrom('tasks as t')
        .innerJoin('members as m', (j) =>
          j.on((eb) => eb.or([eb('m.id', '=', eb.ref('t.assigneeId')), eb('m.id', '=', eb.ref('t.createdBy'))])),
        )
        .select('m.id')
        .where('t.id', '=', taskId)
        .where('m.deletedAt', 'is', null)
        .orderBy(sql`m.id is not distinct from t.assignee_id`, 'desc')
        .execute()
    ).map((m) => m.id),
    others = have.filter((m) => !sees.includes(m)),
    heir = have.find((m) => sees.includes(m)),
    own = task.createdBy === person && others.includes(person),
    // Its work items would go with it, which takes someone who can change projects.
    keepsWork = !(await mayLoseWork(ctx, taskId)),
    // Only others have it: they keep it where nobody else could take its place, and where an agent asks, whose deletes
    // wait for its person. What it was for just no longer names it.
    left =
      !task.completedAt && (own || (!heir && others.length > 0 && (keepsWork || !!ctx.agent || !mayHaveTask(ctx)))),
    stays = !!task.completedAt || left;
  await db()
    .deleteFrom('notifications')
    .where('sourceKey', 'like', `ready:${taskId}:%`)
    .where('memberId', 'not in', stays ? [...sees, ...others] : sees)
    .execute();
  // Before it is private, or its work items would count as hidden and go with it. Those of one that goes do.
  const gone = !stays && !heir;
  if (gone || !(await hiddenTask(taskId))) await releaseWork(taskId);
  await db()
    .updateTable('tasks')
    .set({
      private: true,
      ...(gone ? { deletedAt: new Date() } : {}),
      ...(!stays && heir && others.length ? { createdBy: heir, assigneeId: heir } : {}),
    })
    .where('id', '=', taskId)
    .execute();
  return gone || left;
}
/** What is linked to a room is linked to its house as well. */
const isLinkedTo = ({ type, id: item }: z.infer<typeof linkRef>) =>
  sql<boolean>`t.id in (select task_id from ${sql.table(TASK_LINKS[type].table)} where ${sql.ref(TASK_LINKS[type].column)} = ${item}::uuid
    ${type === 'purchase' ? sql`union all select l.task_id from task_rooms l join rooms x on x.id = l.room_id where x.home_id = ${item}::uuid` : sql``})`;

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
    linkedTo?: z.infer<typeof linkRef> | undefined;
    later?: boolean | undefined;
    but?: 'routines' | undefined;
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
    run: async (_ctx, i) => {
      const task = await getTask(i.id),
        // What it was made for isn't always for whoever has the task.
        { identityDocumentId: _i, healthVisitId: _v, ...t } = task;
      const rule = t.repeatRule as RepeatRule | null;
      const people = await db()
        .selectFrom('members')
        .select(['id', 'name', 'tint'])
        .where('id', 'in', [t.assigneeId, t.createdBy, t.completedBy].filter((x) => x !== null).concat(t.householdId))
        .execute();
      const of = t.routineId
        ? await db()
            .selectFrom('routines as r')
            .leftJoin('autos as a', (j) => j.onRef('a.id', '=', 'r.autoId').on('a.deletedAt', 'is', null))
            .leftJoin('purchases as h', (j) => j.onRef('h.id', '=', 'r.purchaseId').on('h.deletedAt', 'is', null))
            .select(['r.id', 'a.id as autoId', 'a.name as autoName', 'h.id as homeId', 'h.item as homeName'])
            .where('r.id', '=', t.routineId)
            .executeTakeFirst()
        : null;
      return {
        ...t,
        repeatRule: rule,
        /** The car, when this is its routine maintenance, for whoever may see it. */
        routine: of?.autoId ? { id: of.id, autoId: of.autoId, autoName: of.autoName! } : null,
        /** The house, when this is its routine maintenance, for whoever may see it. */
        house: of?.homeId
          ? {
              id: of.id,
              homeId: of.homeId,
              homeName: of.homeName!,
              /** Whether what was used or learned this time is written down, which opening it again clears. */
              filledIn: !!t.completedAt && (await isFilledIn(task)),
            }
          : null,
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
    ownOnly: (ctx, i) => !i.assigneeId || i.assigneeId === ctx.memberId,
    run: async (ctx, i) => {
      const milestone = i.milestoneId ? await getMilestone(i.milestoneId) : null;
      const assigneeId =
        i.assigneeId === undefined
          ? await usualAssignee(ctx, [
              ...(i.links ?? []).filter((l) => l.type === 'project').map((l) => l.id),
              ...(milestone ? [milestone.projectId] : []),
            ])
          : i.assigneeId;
      if (ctx.access.tasks === 'own' && assigneeId !== ctx.memberId)
        throw forbidden('You can add tasks for yourself only.');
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
      if (milestone) await placeTask(taskId, milestone.projectId, milestone.id);
      return { id: taskId };
    },
  }),
  'tasks.update': action({
    summary: 'Change a task, its repeat settings included',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(fields).partial().shape }),
    ownOnly: async (ctx, i) => (await isOwn(ctx, i.id)) && (!i.assigneeId || i.assigneeId === ctx.memberId),
    consent: async (ctx, i) => {
      const t = await getTask(i.id),
        house = setsPace(i) && (await isOfHouse(t));
      // Before anyone is asked to approve what would then be refused.
      if (house) requireHouse(ctx, 'sets how often');
      const hidden = !!(i.categoryId || i.assigneeId !== undefined) && (await hiddenTask(i.id)),
        toHidden = await isHidden(i.categoryId ?? undefined),
        sharing = hidden && asksToShare(ctx);
      const ends = i.repeat === null || !!i.repeatUntil || typeof i.repeatTimes === 'number';
      return asksAll(
        // One that is private besides stays hidden wherever it goes.
        sharing && i.categoryId && !t.private && !toHidden
          ? asksPerson(
              'Takes this task out of the hidden category it is in, so others may see it and any work items in it.',
            )
          : null,
        // Whoever a hidden task is for sees it.
        sharing && i.assigneeId && ![t.createdBy, t.assigneeId, ctx.memberId].includes(i.assigneeId)
          ? asksPerson('Shows this hidden task, with any work items in it, to the person it is given to.')
          : null,
        toHidden && !hidden
          ? drops('Hides this task, with any work items in it, from everyone else: the category it goes to is hidden.')
          : null,
        hidden &&
          (t.private || toHidden || !i.categoryId) &&
          i.assigneeId !== undefined &&
          t.assigneeId &&
          ![t.createdBy, i.assigneeId].includes(t.assigneeId)
          ? drops('Hides this task, with any work items in it, from the person who has it now.')
          : null,
        house && !t.completedAt && ends ? drops('Ends this routine maintenance, now or later.') : null,
      );
    },
    run: async (ctx, { id: taskId, repeat, repeatTimes, ...i }) => {
      if (i.categoryId) await lockRoutineCategories();
      const { of, t: was } = await holdTask(taskId),
        car = of?.autoId;
      if (of && i.categoryId && (await isCurrentTurn(was))) await assertShowsRoutines(i.categoryId);
      if (of && i.dueOn === null) throw invalid('Routine maintenance is always due some day.');
      const pace = setsPace({ ...i, repeat, repeatTimes });
      if (of?.homeId && pace) requireHouse(ctx, 'sets how often');
      if (car) {
        if (pace || i.startOn !== undefined) throw invalid('How often this comes round is set on the car’s page.');
        if (i.dueOn && i.dueOn !== was.dueOn && (was.repeatMiles || was.dueMiles))
          throw invalid('This is due by mileage. Change that on the car’s page.');
        if (i.dueOn && i.dueOn !== was.dueOn && was.completedAt)
          throw invalid('This was done. Change when the next one is due.');
      }
      await assertMembers([i.assigneeId]);
      if (ctx.access.tasks === 'own' && i.assigneeId !== undefined && i.assigneeId !== ctx.memberId)
        throw forbidden('You can keep tasks for yourself only.');
      // When a house's shows follows from when it is due, and how often.
      if (of?.homeId && (i.startOn === null || (i.startOn === undefined && (i.dueOn || repeat !== undefined)))) {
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
      if (car && moves) await moveDue(car, of.routineId, moves);
    },
  }),
  'tasks.delete': action({
    summary: 'Delete a task. The task routine maintenance is at takes the routine with it',
    area: 'tasks',
    effect: 'delete',
    mcp: 'open',
    ...own,
    consent: async (ctx, i) => {
      const t = await getTask(i.id);
      // Before anyone is asked to approve what would then be refused.
      if ((await isOfHouse(t)) && (!t.completedAt || (await isCurrentTurn(t)))) requireHouse(ctx, 'deletes it');
      return workGoes(await workLost(ctx, i.id));
    },
    input: byId,
    run: async (ctx, i) => {
      const { of, t } = await holdTask(i.id);
      if (of && (!t.completedAt || (await isCurrentTurn(t)))) {
        // It would only come back, or leave the car with maintenance nobody is told of.
        if (of.autoId && ctx.access.autos !== 'all')
          throw forbidden('This is a car’s routine maintenance. Someone who keeps the cars deletes it.');
        if (of.autoId) requireWriteScope(ctx, 'autos');
        else requireHouse(ctx, 'deletes it');
        await deleteRoutine(of.routineId);
        if (!t.completedAt) return;
      }
      await workLost(ctx, i.id);
      await releaseWork(i.id);
      await db().updateTable('tasks').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'tasks.complete': action({
    summary:
      'Mark a task done. A repeating task gets its next one. A car’s routine maintenance is written in its history too: work is where, for autos.update_work to fill in. For a house’s, house says so, and whether it uses supplies, and house.update_done fills it in',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
    input: byId,
    run: async (ctx, i) => {
      const { of, t } = await holdTask(i.id, true);
      if (t.completedAt) return { nextId: null, nextDueOn: null, work: null, house: null };
      const now = await today(),
        next = await finishTask(ctx, t, now);
      if (!of?.autoId)
        return {
          ...next,
          work: null,
          /** A house's routine maintenance, for whoever may fill in what was done and used. */
          house:
            of?.homeId && ctx.access.purchases === 'all'
              ? { homeId: of.homeId, taskId: t.id, usesSupplies: await usesParts(of.routineId) }
              : null,
        };
      const serviceId = await logTick(ctx, t, of.autoId, now);
      return {
        nextId: next.nextId,
        nextDueOn: next.nextId && ((await getTask(next.nextId).catch(() => null))?.dueOn ?? null),
        /** What it wrote in the car's history, for whoever may fill it in. */
        work: ctx.access.autos === 'all' ? { autoId: of.autoId, serviceId } : null,
        house: null,
      };
    },
  }),
  'tasks.reopen': action({
    summary:
      'Reopen a done task. Takes back the repeat it made, if nobody finished that, and what ticking it wrote in a car’s history. What a house’s used goes back on the count, and that list and the notes of that time are cleared',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
    consent: async (ctx, i) => {
      const t = await getTask(i.id);
      if (t.completedAt && (await isOfHouse(t)) && !(await elevate('system', () => isLastTurn(t))))
        throw invalid(DONE_SINCE);
      const next = t.completedAt ? await nextTurn(t.id) : null;
      return asksAll(
        (await isFilledIn(t)) ? drops('Clears what was written down about this time it was done.') : null,
        next && (await losesNext(t, next))
          ? drops('Deletes the next task it made, which was changed since.', [next.id])
          : null,
        next ? workGoes(await workLost(ctx, next.id)) : null,
      );
    },
    input: byId,
    run: async (ctx, i) => {
      const { of, t } = await holdTask(i.id, true);
      if (!t.completedAt) return;
      const next = await nextTurn(t.id);
      if (next) await workLost(ctx, next.id);
      if (of?.autoId) await untick(t, of.autoId);
      else if (of?.homeId) await reopenTurn(of.homeId, t);
      else await reopenTask(t.id);
    },
  }),
  'tasks.rank': action({
    summary:
      'Move a task to just after, or just before, another, in one list: Mine or Everyone. Each keeps its own order',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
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
    summary: 'Link a task to a project, trip, contact, family member, purchase, car or room',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ownOnly: async (ctx, i) => (await isOwn(ctx, i.id)) || isPrivateLink(i.to),
    input: z.strictObject({ id, to: linkRef }),
    run: async (_ctx, i) => {
      await getTask(i.id);
      await linkTask(i.id, i.to);
    },
  }),
  'tasks.unlink': action({
    summary: 'Remove a link from a task',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ownOnly: async (ctx, i) => (await isOwn(ctx, i.id)) || isPrivateLink(i.to),
    consent: async (ctx, i) => (i.to.type === 'project' ? workGoes(await workLost(ctx, i.id, i.to.id)) : null),
    input: z.strictObject({ id, to: linkRef }),
    run: async (ctx, i) => {
      await getTask(i.id);
      if (i.to.type === 'project') {
        await assertVisible(i.to);
        await workLost(ctx, i.id, i.to.id);
        await releaseWork(i.id, i.to.id);
      }
      if (i.to.type === 'auto' || i.to.type === 'purchase') {
        const of = await holdRoutineOf(i.id);
        if (of?.autoId === i.to.id) throw invalid('This is the car’s routine maintenance, so it stays with the car.');
        if (of?.homeId === i.to.id)
          throw invalid('This is the house’s routine maintenance, so it stays with the house.');
      }
      await unlinkTask(i.id, i.to);
    },
  }),
  'tasks.set_milestone': action({
    summary: 'Put a task in a milestone of a project, or in none. Links it to the project if it wasn’t',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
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
    ...own,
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
    ...own,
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

import {
  PRIORITIES,
  addDays,
  daysBetween,
  keepDay,
  nextDate,
  previewDates,
  repeatRule,
  type RepeatRule,
} from '@lp/shared';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, asksToShare, byId, date, given, id, like, name, page, text } from '../core/action.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import type { Ctx } from '../core/context.ts';
import { db, elevate, today } from '../db/db.ts';
import {
  assertMembers,
  assertVisible,
  chipsFor,
  linkRef,
  linkTask,
  unlinkTask,
  TASK_LINKS,
} from '../services/links.ts';
import {
  assertInProject,
  assertNoCircle,
  getMilestone,
  hiddenTask,
  lockRanks,
  lockWaits,
  releaseWork,
  tasksOnHold,
  tellReady,
  waitsOf,
} from '../services/planning.ts';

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
// A hidden task can't be put to the adults to approve: they would read what it hides.
const own = {
  ownOnly: (ctx: Ctx, i: { id: string }) => isOwn(ctx, i.id),
  consent: async (ctx: Ctx, i: { id: string }) =>
    ctx.access.agent === 'asks' && !(await isOwn(ctx, i.id)) && (await hiddenTask(i.id)) ? ('person' as const) : null,
};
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
  const category = await db()
    .selectFrom('taskCategories')
    .select(['id', 'defaultPriority'])
    .where('deletedAt', 'is', null)
    .$if(!!t.categoryId, (q) => q.where('id', '=', t.categoryId!))
    .orderBy('rank')
    .limit(1)
    .executeTakeFirst();
  if (!category) throw invalid('Choose a category.');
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
const isLinkedTo = (ref: z.infer<typeof linkRef>) =>
  sql<boolean>`exists (select 1 from ${sql.table(TASK_LINKS[ref.type].table.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`))} l where l.task_id = t.id and l.${sql.ref({ projectId: 'project_id', tripId: 'trip_id', contactId: 'contact_id', memberId: 'member_id', purchaseId: 'purchase_id', autoId: 'auto_id' }[TASK_LINKS[ref.type].column])} = ${ref.id}::uuid)`;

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
  const { n } = await q.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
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
    total: Number(n),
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
  await assertNoCircle(taskId);
}

/** The car's job a task was added for, when this person may log it. */
const autoJobOf = async (ctx: Ctx, taskId: string): Promise<{ autoId: string; jobId: string } | null> => {
  if (ctx.access.autos !== 'all') return null;
  const row = await db()
    .selectFrom('taskAutos as l')
    .innerJoin('autos as a', 'a.id', 'l.autoId')
    .select(['l.autoId', 'l.jobId'])
    .where('l.taskId', '=', taskId)
    .where('l.jobId', 'is not', null)
    .where('a.deletedAt', 'is', null)
    .executeTakeFirst();
  return row ? { autoId: row.autoId, jobId: row.jobId! } : null;
};

export const tasks = {
  'tasks.list': action({
    summary:
      'List tasks. Open tasks of a project on hold are left out, except with linkedTo. waitingOn is what must be done first',
    area: 'tasks',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      view: z.enum(['mine', 'everyone', 'done']).default('mine'),
      categoryId: id.optional(),
      search: text(200).optional(),
      sort: z.enum(['rank', 'priority', 'due']).default('rank'),
      linkedTo: linkRef.optional().describe('Every task linked to this item, done ones last.'),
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
      const t = await getTask(i.id);
      const rule = t.repeatRule as RepeatRule | null;
      const people = await db()
        .selectFrom('members')
        .select(['id', 'name', 'tint'])
        .where('id', 'in', [t.assigneeId, t.createdBy, t.completedBy].filter((x) => x !== null).concat(t.householdId))
        .execute();
      return {
        ...t,
        repeatRule: rule,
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
        nextDates: rule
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
    consent: async (ctx, i) =>
      ctx.access.agent === 'asks' && i.assigneeId && i.assigneeId !== ctx.memberId && (await isHidden(i.categoryId))
        ? 'person'
        : null,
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
    consent: async (ctx, i) =>
      asksToShare(ctx) && i.categoryId && (await hiddenTask(i.id)) && !(await isHidden(i.categoryId))
        ? 'person'
        : own.consent(ctx, i),
    run: async (ctx, { id: taskId, repeat, repeatTimes, ...i }) => {
      const was = await getTask(taskId);
      await assertMembers([i.assigneeId]);
      if (ctx.access.tasks === 'own' && i.assigneeId !== undefined && i.assigneeId !== ctx.memberId)
        throw forbidden('You can keep tasks for yourself only.');
      inOrder(i.startOn === undefined ? was.startOn : i.startOn, i.dueOn === undefined ? was.dueOn : i.dueOn);
      const rule = was.repeatRule as RepeatRule | null;
      // A yearly task comes back on its due date, so moving the date moves the day with it.
      if (repeat === undefined && i.dueOn && i.dueOn !== was.dueOn && rule?.unit === 'year' && rule.day) {
        const { day: _day, ...rest } = rule;
        repeat = rest;
      }
      const set = given({
        ...i,
        repeatRule: repeat === undefined ? undefined : repeat && JSON.stringify(repeat),
        repeatLeft: repeatTimes,
      });
      if (Object.keys(set).length) await db().updateTable('tasks').set(set).where('id', '=', taskId).execute();
    },
  }),
  'tasks.delete': action({
    summary: 'Delete a task',
    area: 'tasks',
    effect: 'delete',
    mcp: 'open',
    ...own,
    input: byId,
    run: async (_ctx, i) => {
      await getTask(i.id);
      await releaseWork(i.id);
      await db().updateTable('tasks').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'tasks.complete': action({
    summary:
      'Mark a task done. A repeating task gets its next one. autoJob is the car’s job it was for, which autos.log_work logs',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
    input: byId,
    run: async (ctx, i) => {
      const t = await db()
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', i.id)
        .where('deletedAt', 'is', null)
        // Not FOR UPDATE: a wait on this task holds its key while it holds the lock that telling who waits takes.
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!t) throw notFound('task');
      const none = { nextId: null, nextDueOn: null, autoJob: null };
      if (t.completedAt) return none;
      await db()
        .updateTable('tasks')
        .set({ completedAt: new Date(), completedBy: ctx.memberId })
        .where('id', '=', t.id)
        .execute();
      await tellReady(ctx, { type: 'task', id: t.id });
      const autoJob = await autoJobOf(ctx, t.id);
      let rule = t.repeatRule as RepeatRule | null;
      if (!rule || t.repeatLeft === 0) return { ...none, autoJob };
      const now = await today();
      if (t.repeatAnchor === 'due' && t.dueOn) rule = keepDay(rule, t.dueOn);
      const dueOn = nextDate(rule, t.repeatAnchor === 'done' ? now : (t.dueOn ?? now));
      if (t.repeatUntil && dueOn > t.repeatUntil) return { ...none, autoJob };
      const { id: _id, createdAt: _c, updatedAt: _u, completedAt: _d, completedBy: _b, sourceKey: _s, ...copy } = t;
      // previous_id is unique, so one completion never makes two.
      const next = await db()
        .insertInto('tasks')
        .values({
          ...copy,
          repeatRule: JSON.stringify(rule),
          // As long before it is due as this one was.
          startOn: t.startOn && t.dueOn ? addDays(dueOn, daysBetween(t.dueOn, t.startOn)) : null,
          dueOn,
          seriesId: t.seriesId ?? t.id,
          previousId: t.id,
          repeatLeft: t.repeatLeft === null ? null : t.repeatLeft - 1,
        })
        .onConflict((oc) => oc.column('previousId').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!next) return { ...none, autoJob };
      // Whole rows, not what this person sees of them: a Kid finishing a chore mustn't drop its other links.
      await elevate('system', async () => {
        // In the same milestone, unless that is complete.
        await sql`insert into task_projects (task_id, project_id, milestone_id) select ${next.id}::uuid, l.project_id, m.id
          from task_projects l left join milestones m on m.id = l.milestone_id and m.completed_at is null where l.task_id = ${t.id}`.execute(
          db(),
        );
        for (const [table, column] of [
          ['task_trips', 'trip_id'],
          ['task_contacts', 'contact_id'],
          ['task_people', 'member_id'],
          ['task_purchases', 'purchase_id'],
        ] as const)
          await sql`insert into ${sql.table(table)} (task_id, ${sql.ref(column)}) select ${next.id}::uuid, ${sql.ref(column)} from ${sql.table(table)} where task_id = ${t.id}`.execute(
            db(),
          );
        await sql`insert into task_autos (task_id, auto_id, job_id) select ${next.id}::uuid, auto_id, job_id from task_autos where task_id = ${t.id}`.execute(
          db(),
        );
        // It keeps its place in every list, each person's Mine included.
        await sql`insert into task_ranks (task_id, member_id, rank) select ${next.id}::uuid, member_id, rank from task_ranks where task_id = ${t.id}`.execute(
          db(),
        );
      });
      return { nextId: next.id, nextDueOn: dueOn, autoJob };
    },
  }),
  'tasks.reopen': action({
    summary: 'Reopen a done task. Takes back the repeat it made, if nobody finished that',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
    input: byId,
    run: async (_ctx, i) => {
      await getTask(i.id);
      await db().updateTable('tasks').set({ completedAt: null, completedBy: null }).where('id', '=', i.id).execute();
      const made = await db()
        .updateTable('tasks')
        .set({ deletedAt: new Date(), previousId: null })
        .where('previousId', '=', i.id)
        .where('completedAt', 'is', null)
        .returning('id')
        .executeTakeFirst();
      if (made) await releaseWork(made.id);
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
    summary: 'Link a task to a project, trip, contact, family member, purchase or car',
    area: 'tasks',
    effect: 'write',
    mcp: 'open',
    ...own,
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
    ...own,
    input: z.strictObject({ id, to: linkRef }),
    run: async (_ctx, i) => {
      await getTask(i.id);
      if (i.to.type === 'project') {
        await assertVisible(i.to);
        await releaseWork(i.id, i.to.id);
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
      if (i.on.id === i.id) throw invalid('Then this task would be waiting for itself.');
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

import { PRIORITIES, keepDay, nextDate, previewDates, repeatRule, type RepeatRule } from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, asksToShare, byId, date, given, id, like, name, page, text } from '../core/action.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import type { Ctx } from '../core/context.ts';
import { db, elevate, today } from '../db/db.ts';
import { assertMembers, chipsFor, linkRef, linkTask, unlinkTask, TASK_LINKS } from '../services/links.ts';

const fields = {
  title: name(200),
  notes: text(),
  categoryId: id,
  priority: z.enum(PRIORITIES),
  dueOn: date.nullable(),
  assigneeId: id.nullable().describe('The one person who does it. Defaults to you.'),
  repeat: repeatRule.nullable().describe('null for a task that does not repeat.'),
  repeatAnchor: z
    .enum(['due', 'done'])
    .describe('Count the next date from the old due date, or from the day it was done.'),
  repeatUntil: date.nullable(),
  repeatTimes: z.number().int().min(1).max(1000).nullable().describe('How many more times it repeats.'),
};
export async function getTask(taskId: string) {
  const t = await db()
    .selectFrom('tasks')
    .selectAll()
    .where('id', '=', taskId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!t) throw notFound('task');
  return t;
}
const isOwn = async (ctx: Ctx, taskId: string): Promise<boolean> => {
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
const hiddenTask = async (taskId: string): Promise<boolean> => {
  const t = await db()
    .selectFrom('tasks')
    .select(['private', 'categoryId'])
    .where('id', '=', taskId)
    .executeTakeFirst();
  return !!t && (t.private || (await isHidden(t.categoryId)));
};
// A hidden task can't be put to the adults to approve: they would read what it hides.
const own = {
  ownOnly: (ctx: Ctx, i: { id: string }) => isOwn(ctx, i.id),
  consent: async (ctx: Ctx, i: { id: string }) =>
    ctx.access.agent === 'asks' && !(await isOwn(ctx, i.id)) && (await hiddenTask(i.id)) ? ('person' as const) : null,
};
const endRank = async (): Promise<string> => {
  await sql`select pg_advisory_xact_lock(hashtext('lp-rank'))`.execute(db());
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
  return generateKeyBetween(last, null);
};
export interface NewTask {
  title: string;
  notes?: string | undefined;
  categoryId?: string | undefined;
  priority?: (typeof PRIORITIES)[number] | undefined;
  dueOn?: string | null | undefined;
  assigneeId?: string | null | undefined;
  sourceKey?: string;
}
export async function insertTask(t: NewTask, extra: Record<string, unknown> = {}): Promise<string> {
  await assertMembers([t.assigneeId]);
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
      dueOn: t.dueOn ?? null,
      assigneeId: t.assigneeId ?? null,
      sourceKey: t.sourceKey ?? null,
      rank: await endRank(),
      ...extra,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
const isLinkedTo = (ref: z.infer<typeof linkRef>) =>
  sql<boolean>`exists (select 1 from ${sql.table(TASK_LINKS[ref.type].table.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`))} l where l.task_id = t.id and l.${sql.ref({ projectId: 'project_id', tripId: 'trip_id', contactId: 'contact_id', memberId: 'member_id', purchaseId: 'purchase_id' }[TASK_LINKS[ref.type].column])} = ${ref.id}::uuid)`;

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
  else if (!i.linkedTo) q = q.where('t.completedAt', 'is', null);
  if (i.view === 'mine')
    q = q.where((eb) =>
      eb.or([
        eb('t.assigneeId', '=', ctx.memberId),
        eb.and([eb('t.assigneeId', 'is', null), eb('t.createdBy', '=', ctx.memberId)]),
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
  const chips = await chipsFor(tasks.map((t) => t.id));
  return {
    total: Number(n),
    tasks: tasks.map((t) => ({ ...t, repeatRule: t.repeatRule as RepeatRule | null, links: chips.get(t.id) ?? [] })),
  };
}

export const tasks = {
  'tasks.list': action({
    summary: 'List tasks',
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
      .strictObject({ ...fields, links: z.array(linkRef).max(50) })
      .partial()
      .required({ title: true }),
    ownOnly: (ctx, i) => !i.assigneeId || i.assigneeId === ctx.memberId,
    consent: async (ctx, i) =>
      ctx.access.agent === 'asks' && i.assigneeId && i.assigneeId !== ctx.memberId && (await isHidden(i.categoryId))
        ? 'person'
        : null,
    run: async (ctx, i) => {
      const assigneeId = i.assigneeId === undefined ? ctx.memberId : i.assigneeId;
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
      await db().updateTable('tasks').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'tasks.complete': action({
    summary: 'Mark a task done. A repeating task gets its next one',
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
        .forUpdate()
        .executeTakeFirst();
      if (!t) throw notFound('task');
      if (t.completedAt) return { nextId: null, nextDueOn: null };
      await db()
        .updateTable('tasks')
        .set({ completedAt: new Date(), completedBy: ctx.memberId })
        .where('id', '=', t.id)
        .execute();
      let rule = t.repeatRule as RepeatRule | null;
      if (!rule || t.repeatLeft === 0) return { nextId: null, nextDueOn: null };
      const now = await today();
      if (t.repeatAnchor === 'due' && t.dueOn) rule = keepDay(rule, t.dueOn);
      const dueOn = nextDate(rule, t.repeatAnchor === 'done' ? now : (t.dueOn ?? now));
      if (t.repeatUntil && dueOn > t.repeatUntil) return { nextId: null, nextDueOn: null };
      const { id: _id, createdAt: _c, updatedAt: _u, completedAt: _d, completedBy: _b, sourceKey: _s, ...copy } = t;
      // previous_id is unique, so one completion never makes two.
      const next = await db()
        .insertInto('tasks')
        .values({
          ...copy,
          repeatRule: JSON.stringify(rule),
          dueOn,
          seriesId: t.seriesId ?? t.id,
          previousId: t.id,
          repeatLeft: t.repeatLeft === null ? null : t.repeatLeft - 1,
        })
        .onConflict((oc) => oc.column('previousId').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!next) return { nextId: null, nextDueOn: null };
      // Whole rows, not what this person sees of them: a Kid finishing a chore mustn't drop its other links.
      await elevate('system', async () => {
        for (const [table, column] of [
          ['task_projects', 'project_id'],
          ['task_trips', 'trip_id'],
          ['task_contacts', 'contact_id'],
          ['task_people', 'member_id'],
          ['task_purchases', 'purchase_id'],
        ] as const)
          await sql`insert into ${sql.table(table)} (task_id, ${sql.ref(column)}) select ${next.id}::uuid, ${sql.ref(column)} from ${sql.table(table)} where task_id = ${t.id}`.execute(
            db(),
          );
        // It keeps its place in every list, each person's Mine included.
        await sql`insert into task_ranks (task_id, member_id, rank) select ${next.id}::uuid, member_id, rank from task_ranks where task_id = ${t.id}`.execute(
          db(),
        );
      });
      return { nextId: next.id, nextDueOn: dueOn };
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
      await db()
        .updateTable('tasks')
        .set({ deletedAt: new Date(), previousId: null })
        .where('previousId', '=', i.id)
        .where('completedAt', 'is', null)
        .execute();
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
      await sql`select pg_advisory_xact_lock(hashtext('lp-rank'))`.execute(db());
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
    summary: 'Link a task to a project, trip, contact, family member or purchase',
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
      await unlinkTask(i.id, i.to);
    },
  }),
};

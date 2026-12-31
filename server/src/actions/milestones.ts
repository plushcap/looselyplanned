import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  action,
  asksAll,
  asksPerson,
  asksToAdd,
  asksToShare,
  byId,
  cents,
  date,
  drops,
  given,
  id,
  name,
  text,
  type Asks,
} from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { assertMembers, assertVisible } from '../services/links.ts';
import { isWorkedOn } from '../services/house.ts';
import {
  assertInProject,
  getMilestone,
  hiddenTask,
  lateness,
  releaseWork,
  requireTasks,
  rollUp,
  lockRanks,
  tellReady,
  workGoes,
  workLost,
} from '../services/planning.ts';
import { rankAfter } from '../services/rank.ts';
import { categoryFor, getTask, insertTask, placeTask, usualAssignee } from './tasks.ts';

const fields = {
  name: name(),
  description: text(),
  completedWhen: text().describe('What has to be true for it to count as complete.'),
  targetDate: date.nullable(),
  budgetPlannedCents: cents.nullable(),
  ownerIds: z.array(id).max(50),
};
async function setOwners(milestoneId: string, ownerIds: string[]): Promise<void> {
  await assertMembers(ownerIds);
  await db().deleteFrom('milestoneMembers').where('milestoneId', '=', milestoneId).execute();
  if (ownerIds.length)
    await db()
      .insertInto('milestoneMembers')
      .values([...new Set(ownerIds)].map((memberId) => ({ milestoneId, memberId })))
      .execute();
}

/** What is spent on each milestone, purchases included. A line in none is under null. */
export async function spending(projectIds: string[]) {
  if (!projectIds.length) return [];
  const { rows } = await sql<{ projectId: string; milestoneId: string | null; cents: number }>`
    select project_id, milestone_id, sum(n)::bigint as cents from (
      select project_id, milestone_id, amount_cents as n from budget_lines where project_id = any(${projectIds}::uuid[])
      union all select l.project_id, l.milestone_id, p.price_cents from project_purchases l join purchases p on p.id = l.purchase_id
        where l.project_id = any(${projectIds}::uuid[]) and p.deleted_at is null and p.price_cents is not null
          and not ${isWorkedOn}) x group by 1, 2`.execute(db());
  return rows;
}

/** A project's milestones in order, with how far each is. */
export async function milestonesOf(project: { id: string; status: string }) {
  const rows = await db()
    .selectFrom('milestones')
    .select(['id', 'name', 'description', 'completedWhen', 'targetDate', 'budgetPlannedCents', 'completedAt'])
    .where('projectId', '=', project.id)
    .orderBy('rank')
    .orderBy('id')
    .execute();
  const ids = rows.map((m) => m.id),
    now = await today(),
    roll = await rollUp('milestone', ids),
    spent = await spending([project.id]);
  const owners = ids.length
    ? await db()
        .selectFrom('milestoneMembers as l')
        .innerJoin('members as m', 'm.id', 'l.memberId')
        .select(['l.milestoneId', 'm.id', 'm.name', 'm.tint'])
        .where('l.milestoneId', 'in', ids)
        .orderBy('m.name')
        .execute()
    : [];
  return rows.map((m) => {
    const { done, total, startsOn, dueOn, openDueOn } = roll(m.id);
    return {
      ...m,
      owners: owners.filter((o) => o.milestoneId === m.id).map(({ milestoneId: _m, ...o }) => o),
      progress: { done, total },
      startsOn,
      dueOn,
      late: lateness(m.targetDate, openDueOn, now, !!m.completedAt || ['on_hold', 'done'].includes(project.status)),
      spentCents: spent.find((s) => s.milestoneId === m.id)?.cents ?? 0,
    };
  });
}

export const milestones = {
  'milestones.list': action({
    summary: 'List a project’s milestones: owners, target, progress, and when their tasks run',
    area: 'projects',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ projectId: id }),
    run: async (_ctx, i) => {
      const p = await db()
        .selectFrom('projects')
        .select(['id', 'status'])
        .where('id', '=', i.projectId)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!p) throw notFound('project');
      return milestonesOf(p);
    },
  }),
  'milestones.create': action({
    summary: 'Add a milestone to a project. It groups tasks, and is no task itself',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      projectId: id,
      ...z.strictObject(fields).partial().required({ name: true }).shape,
    }),
    run: async (ctx, { ownerIds, ...i }) => {
      await assertVisible({ type: 'project', id: i.projectId });
      await lockRanks();
      const last = await db()
        .selectFrom('milestones')
        .select((eb) => eb.fn.max('rank').as('r'))
        .where('projectId', '=', i.projectId)
        .executeTakeFirst();
      const row = await db()
        .insertInto('milestones')
        .values({ ...given(i), projectId: i.projectId, name: i.name, rank: generateKeyBetween(last?.r ?? null, null) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setOwners(row.id, ownerIds ?? [ctx.memberId]);
      return row;
    },
  }),
  'milestones.update': action({
    summary: 'Change a milestone',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(fields).partial().shape }),
    run: async (_ctx, { id: mid, ownerIds, ...i }) => {
      await getMilestone(mid);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('milestones').set(set).where('id', '=', mid).execute();
      if (ownerIds) await setOwners(mid, ownerIds);
    },
  }),
  'milestones.complete': action({
    summary: 'Mark a milestone complete. Its open tasks stay open',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      await getMilestone(i.id);
      const now = await db()
        .updateTable('milestones')
        .set({ completedAt: new Date(), completedBy: ctx.memberId })
        .where('id', '=', i.id)
        .where('completedAt', 'is', null)
        .returning('id')
        .executeTakeFirst();
      if (now) await tellReady(ctx, { type: 'milestone', id: i.id });
    },
  }),
  'milestones.reopen': action({
    summary: 'Reopen a completed milestone',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await getMilestone(i.id);
      await db()
        .updateTable('milestones')
        .set({ completedAt: null, completedBy: null })
        .where('id', '=', i.id)
        .execute();
    },
  }),
  'milestones.rank': action({
    summary: 'Move a milestone to just after another in its project, or to the top',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, after: id.nullable().describe('null puts it first.') }),
    run: async (_ctx, i) => {
      await lockRanks();
      const { projectId } = await getMilestone(i.id);
      const all = await db()
        .selectFrom('milestones')
        .select(['id', 'rank'])
        .where('projectId', '=', projectId)
        .orderBy('rank')
        .orderBy('id')
        .execute();
      await db()
        .updateTable('milestones')
        .set({ rank: rankAfter(all, i.id, i.after, 'milestone') })
        .where('id', '=', i.id)
        .execute();
    },
  }),
  'milestones.delete': action({
    summary: 'Delete a milestone. Its tasks, work items and spending stay in the project',
    area: 'projects',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await getMilestone(i.id);
      await db().deleteFrom('milestones').where('id', '=', i.id).execute();
    },
  }),
};

async function getWork(wid: string) {
  const w = await db()
    .selectFrom('workItems as w')
    .innerJoin('projects as p', 'p.id', 'w.projectId')
    .selectAll('w')
    .where('w.id', '=', wid)
    .where('p.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!w) throw notFound('work item');
  return w;
}
/** Where a work item goes: in a milestone, or part of a task, of its project. */
async function assertPlace(
  projectId: string,
  i: { milestoneId?: string | null | undefined; taskId?: string | null | undefined },
) {
  if (i.milestoneId && i.taskId)
    throw invalid('Put it in a milestone or in a task, not both. A task is in a milestone itself.');
  await assertInProject(projectId, i.milestoneId);
  if (!i.taskId) return;
  await getTask(i.taskId);
  const there = await db()
    .selectFrom('taskProjects')
    .select('id')
    .where('projectId', '=', projectId)
    .where('taskId', '=', i.taskId)
    .executeTakeFirst();
  if (!there) throw invalid('Choose a task of this project.');
}
/** Taking a work item out of a hidden task shows it to everyone with the project, and putting it in one hides it. */
async function movesWork(ctx: Ctx, w: { taskId: string | null }, now: Readers): Promise<Asks | null> {
  const was = await readersOf(w.taskId),
    beyond = (a: Readers, b: Readers) => !!b && (!a || a.some((m) => m && !b.includes(m)));
  return asksAll(
    beyond(was, now)
      ? drops('Hides this work item from people with the project who see it now: the task it goes to is hidden.')
      : null,
    !beyond(now, was) || !asksToShare(ctx)
      ? null
      : now
        ? asksPerson('Shows this work item, which is hidden, to someone else: whoever sees the task it goes to.')
        : asksToAdd(ctx, 'Shows this work item to everyone with the project. The task it is part of is hidden.'),
  );
}
/** Who reads a work item in this task: everyone with the project, or whoever made a hidden one and whoever it is for. */
type Readers = (string | null)[] | null;
const readersOf = async (taskId: string | null | undefined): Promise<Readers> => {
  if (!taskId || !(await hiddenTask(taskId))) return null;
  const t = await getTask(taskId);
  return [t.createdBy, t.assigneeId];
};
const notDone = (w: { doneAt: Date | null }): void => {
  if (w.doneAt) throw conflict('This work item is done already.');
};
/** Whom the task made from a work item is for. */
const assigneeOf = async (ctx: Ctx, projectId: string, sent: string | null | undefined): Promise<string | null> =>
  ctx.access.tasks === 'own' || sent === undefined ? usualAssignee(ctx, [projectId]) : sent;
/** The project's own category, while it is still one a task can be in. */
const categoryOf = async (projectId: string): Promise<string | undefined> =>
  (
    await db()
      .selectFrom('projects as p')
      .innerJoin('taskCategories as c', 'c.id', 'p.categoryId')
      .select('c.id')
      .where('p.id', '=', projectId)
      .where('c.deletedAt', 'is', null)
      .executeTakeFirst()
  )?.id;
const workFields = {
  title: name(200),
  details: text(),
  milestoneId: id.nullable(),
  taskId: id.nullable().describe('The task it is part of, whose milestone is then its own.'),
};
export const workItems = {
  'work_items.create': action({
    summary:
      'Add a work item to a project: work that isn’t a task yet, so it has no person or date and is on nobody’s list',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ projectId: id, ...z.strictObject(workFields).partial().required({ title: true }).shape }),
    // One in a hidden task shows only to who sees the task.
    ownOnly: async (_ctx, i) => !!i.taskId && hiddenTask(i.taskId),
    run: async (_ctx, i) => {
      await assertVisible({ type: 'project', id: i.projectId });
      await assertPlace(i.projectId, i);
      return db()
        .insertInto('workItems')
        .values({ ...given(i), projectId: i.projectId, title: i.title })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'work_items.update': action({
    summary: 'Change a work item, move it to a milestone or a task, or mark it done',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    consent: async (ctx, i) => {
      if (!i.milestoneId && i.taskId === undefined) return null;
      const w = await getWork(i.id);
      // Before anyone is asked to approve what would then be refused.
      await assertPlace(w.projectId, i);
      return movesWork(ctx, w, await readersOf(i.taskId));
    },
    input: z.strictObject({ id, ...z.strictObject(workFields).partial().shape, done: z.boolean().optional() }),
    run: async (_ctx, { id: wid, done, ...i }) => {
      const w = await getWork(wid);
      await assertPlace(w.projectId, i);
      const set = given({
        ...i,
        // In one place at a time.
        ...(i.milestoneId && { taskId: null }),
        ...(i.taskId && { milestoneId: null }),
        doneAt: done === undefined || done === !!w.doneAt ? undefined : done ? new Date() : null,
      });
      if (Object.keys(set).length) await db().updateTable('workItems').set(set).where('id', '=', wid).execute();
    },
  }),
  'work_items.delete': action({
    summary: 'Delete a work item',
    area: 'projects',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await getWork(i.id);
      await db().deleteFrom('workItems').where('id', '=', i.id).execute();
    },
  }),
  'work_items.make_task': action({
    summary: 'Turn a work item into a task of its project, in the same milestone. The work item goes',
    area: 'projects',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    consent: async (ctx, i) => {
      requireTasks(ctx);
      const w = await getWork(i.id);
      notDone(w);
      const { visibility } = await categoryFor(await categoryOf(w.projectId));
      return movesWork(
        ctx,
        w,
        visibility === 'owner' ? [ctx.memberId, await assigneeOf(ctx, w.projectId, i.assigneeId)] : null,
      );
    },
    input: z.strictObject({
      id,
      assigneeId: id.nullable().optional().describe('Defaults to whoever the project gives new tasks to.'),
      startOn: date.nullable().optional(),
      dueOn: date.nullable().optional(),
    }),
    run: async (ctx, { id: wid, ...i }) => {
      requireTasks(ctx);
      // Held, so that asking twice at once makes one task.
      await db().selectFrom('workItems').select('id').where('id', '=', wid).forUpdate().execute();
      const w = await getWork(wid);
      notDone(w);
      const from = w.taskId
        ? await db()
            .selectFrom('taskProjects')
            .select('milestoneId')
            .where('taskId', '=', w.taskId)
            .where('projectId', '=', w.projectId)
            .executeTakeFirst()
        : null;
      const taskId = await insertTask({
        ...i,
        title: w.title,
        notes: w.details,
        categoryId: await categoryOf(w.projectId),
        assigneeId: await assigneeOf(ctx, w.projectId, i.assigneeId),
      });
      await placeTask(taskId, w.projectId, w.milestoneId ?? from?.milestoneId ?? null);
      await db().deleteFrom('workItems').where('id', '=', wid).execute();
      return { id: taskId };
    },
  }),
  'tasks.make_work_item': action({
    summary:
      'Turn a task into a work item of one of its projects. It keeps its title, notes and milestone. Its dates, person, repeats and links go',
    area: 'tasks',
    // The task goes, as when it is deleted.
    effect: 'delete',
    mcp: 'open',
    // Everyone with the project sees a work item, so a Teen's agent needs an adult for this even with the Teen's own task.
    consent: async (ctx, i) =>
      (await hiddenTask(i.id))
        ? asksAll(
            asksToShare(ctx)
              ? asksToAdd(ctx, 'Shows what this hidden task says to everyone with the project, and deletes the task.')
              : null,
            workGoes(await workLost(ctx, i.id)),
          )
        : null,
    input: z.strictObject({ id, projectId: id }),
    run: async (ctx, i) => {
      const t = await getTask(i.id, true);
      if (ctx.access.projects !== 'all') throw invalid('Only someone who can change projects can do this.');
      const place = await db()
        .selectFrom('taskProjects')
        .select('milestoneId')
        .where('taskId', '=', t.id)
        .where('projectId', '=', i.projectId)
        .executeTakeFirst();
      if (!place) throw invalid('This task isn’t in that project.');
      if (t.routineId) throw invalid('This is routine maintenance, so it stays a task.');
      await assertVisible({ type: 'project', id: i.projectId });
      await releaseWork(t.id);
      const row = await db()
        .insertInto('workItems')
        .values({
          projectId: i.projectId,
          milestoneId: place.milestoneId,
          title: t.title,
          details: t.notes,
          doneAt: t.completedAt,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db().updateTable('tasks').set({ deletedAt: new Date() }).where('id', '=', t.id).execute();
      return row;
    },
  }),
};

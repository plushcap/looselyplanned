import { daysBetween } from '@lp/shared';
import { sql } from 'kysely';
import { drops, type Asks } from '../core/action.ts';
import { requireAccess, requireWriteScope, type Ctx } from '../core/context.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate } from '../db/db.ts';
import { notify } from './notify.ts';

/** What a task can wait for. */
export type WaitRef = { type: 'task' | 'milestone'; id: string };

/**
 * Open tasks whose project is on hold, unless another they are in is still going. A Kid can't see the project, but its
 * tasks leave their list as well, so this looks at every one. Only ever used to leave tasks out: never answer with it.
 */
export const tasksOnHold = (): Promise<string[]> =>
  elevate('system', async () => {
    const { rows } = await sql<{ id: string }>`
      select l.task_id as id from task_projects l join projects p on p.id = l.project_id join tasks t on t.id = l.task_id
      where p.deleted_at is null and t.completed_at is null and t.deleted_at is null
      group by l.task_id having bool_or(p.status = 'on_hold') and not bool_or(p.status in ('planned', 'active'))`.execute(
      db(),
    );
    return rows.map((r) => r.id);
  });

/** A milestone this person can see, in a project that is still here. */
export async function getMilestone(id: string) {
  const m = await db()
    .selectFrom('milestones as m')
    .innerJoin('projects as p', 'p.id', 'm.projectId')
    .selectAll('m')
    .where('m.id', '=', id)
    .where('p.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!m) throw notFound('milestone');
  return m;
}
export async function assertInProject(projectId: string, milestoneId: string | null | undefined): Promise<void> {
  if (milestoneId && (await getMilestone(milestoneId)).projectId !== projectId)
    throw invalid('Choose a milestone of this project.');
}

/** What each task still waits for, of what this person can see. */
export async function waitsOf(taskIds: string[]): Promise<Map<string, (WaitRef & { name: string })[]>> {
  const map = new Map<string, (WaitRef & { name: string })[]>();
  if (!taskIds.length) return map;
  const { rows } = await sql<WaitRef & { taskId: string; name: string }>`
    select w.task_id, 'task' as type, t.id, t.title as name from task_waits w join tasks t on t.id = w.on_task_id
      where w.task_id = any(${taskIds}::uuid[]) and t.deleted_at is null and t.completed_at is null
    union all select w.task_id, 'milestone', m.id, m.name from task_waits w join milestones m on m.id = w.on_milestone_id
      join projects p on p.id = m.project_id
      where w.task_id = any(${taskIds}::uuid[]) and m.completed_at is null and p.deleted_at is null
    order by 4, 3`.execute(db());
  for (const { taskId, ...w } of rows) map.set(taskId, [...(map.get(taskId) ?? []), w]);
  return map;
}

/** One change to ranks at a time. Where a change takes this and `lockWaits`, this comes first. */
export const lockRanks = () => sql`select pg_advisory_xact_lock(hashtext('lp-rank'))`.execute(db());
/** One change to waits, or to what a milestone holds, at a time: two together could close a circle neither sees. */
export const lockWaits = () => sql`select pg_advisory_xact_lock(hashtext('lp-waits'))`.execute(db());
/** Never why: the way back may go through a task that is hidden from whoever asks. */
export const circle = (say = 'This can’t wait for that. Choose something else for it to wait for.') => invalid(say);
/** Refuse, and so undo, a change that leaves a task waiting for itself. A milestone waits for every task in it. */
export async function assertNoCircle(taskId: string, say?: string): Promise<void> {
  // Through tasks this person can't see as well: those would never be ready either.
  const { rows } = await elevate(
    'system',
    async () =>
      await sql`with recursive ahead (kind, id) as (
        select case when w.on_task_id is null then 'milestone' else 'task' end, coalesce(w.on_task_id, w.on_milestone_id)
          from task_waits w left join tasks d on d.id = w.on_task_id where w.task_id = ${taskId} and d.deleted_at is null
        union select n.kind, n.id from ahead a cross join lateral (
          select case when w.on_task_id is null then 'milestone' else 'task' end as kind, coalesce(w.on_task_id, w.on_milestone_id) as id
            from task_waits w left join tasks d on d.id = w.on_task_id
            where a.kind = 'task' and w.task_id = a.id and d.deleted_at is null
          union all select 'task', l.task_id from task_projects l join tasks t on t.id = l.task_id
            where a.kind = 'milestone' and l.milestone_id = a.id and t.deleted_at is null) n
      ) select 1 from ahead where kind = 'task' and id = ${taskId}`.execute(db()),
  );
  if (rows.length) throw circle(say);
}

/** Tell whoever has a task that the last thing it waited for is done. */
export async function tellReady(ctx: Ctx, on: WaitRef): Promise<void> {
  // One at a time: of two that finish together, the second sees that the first is done.
  await lockWaits();
  const held = await tasksOnHold();
  await elevate('system', async () => {
    const { rows } = await sql<{ id: string; title: string; assigneeId: string }>`
      select t.id, t.title, t.assignee_id from task_waits w join tasks t on t.id = w.task_id
      where ${sql.ref(on.type === 'task' ? 'w.on_task_id' : 'w.on_milestone_id')} = ${on.id}
        and t.assignee_id is not null and t.completed_at is null and t.deleted_at is null and t.id <> all(${held}::uuid[])`.execute(
      db(),
    );
    const waiting = await waitsOf(rows.map((r) => r.id));
    for (const t of rows)
      // Whoever finished it themselves knows.
      if (!waiting.has(t.id) && (ctx.agent || t.assigneeId !== ctx.memberId))
        await notify([t.assigneeId], {
          kind: 'task',
          area: 'tasks',
          title: `Ready to start: ${t.title}`,
          body: 'What it was waiting for is done.',
          link: `/tasks/${t.id}`,
          sourceKey: `ready:${t.id}:${on.id}`,
        });
  });
}

/** For what makes or takes a task from outside Tasks: the person, and their client, must be able to change tasks. */
export function requireTasks(ctx: Ctx): void {
  requireAccess(ctx, 'tasks', 'change');
  requireWriteScope(ctx, 'tasks');
}

/**
 * Whoever may see a car or a house sees what is due on it, so a routine's task is never in a category that hides it. Take this
 * before anything else that a change of either side holds, so neither slips past the other.
 */
export const lockRoutineCategories = async (): Promise<void> => {
  await sql`select pg_advisory_xact_lock(hashtext('lp-routine-categories'))`.execute(db());
};
/** The tasks, of these, that show only to some: a private one to its maker and its assignee, others to the Owner. */
export async function hiddenTasks(taskIds: string[]): Promise<Set<string>> {
  if (!taskIds.length) return new Set();
  const rows = await db()
    .selectFrom('tasks as t')
    .innerJoin('taskCategories as c', 'c.id', 't.categoryId')
    .select('t.id')
    .where('t.id', 'in', taskIds)
    .where((eb) => eb.or([eb('t.private', '=', true), eb('c.visibility', '=', 'owner')]))
    .execute();
  return new Set(rows.map((t) => t.id));
}
export const hiddenTask = async (taskId: string): Promise<boolean> => (await hiddenTasks([taskId])).size > 0;

/**
 * Work items that are part of a task stay in the project, in the task's milestone, when the task goes from it. All of
 * them, whoever can see them. Those of a hidden task go with it: on their own they would show to everyone.
 */
export async function releaseWork(taskId: string, projectId?: string): Promise<void> {
  const hidden = await hiddenTask(taskId);
  await elevate('system', async () => {
    const here = sql`w.task_id = ${taskId} and (${projectId ?? null}::uuid is null or w.project_id = ${projectId ?? null}::uuid)`;
    if (hidden) await sql`delete from work_items w where ${here}`.execute(db());
    else
      await sql`update work_items w set milestone_id = l.milestone_id, task_id = null from task_projects l
        where ${here} and l.task_id = w.task_id and l.project_id = w.project_id`.execute(db());
  });
}

/** The work items that go for good with a hidden task that is deleted, or taken out of this project. */
const hiddenWork = async (taskId: string, projectId?: string): Promise<string[]> =>
  (await hiddenTask(taskId))
    ? elevate('system', async () => {
        const rows = await db()
          .selectFrom('workItems')
          .select('id')
          .where('taskId', '=', taskId)
          .$if(!!projectId, (q) => q.where('projectId', '=', projectId!))
          .execute();
        return rows.map((w) => w.id);
      })
    : [];
/** Whether this person may do that: work items are the project's, so it takes whoever may delete them there. */
export const mayLoseWork = async (ctx: Ctx, taskId: string, projectId?: string): Promise<boolean> =>
  ctx.access.projects === 'all' || !(await hiddenWork(taskId, projectId)).length;
/** Which go, for someone about to do that. Refused where they may not. */
export async function workLost(ctx: Ctx, taskId: string, projectId?: string): Promise<string[]> {
  const work = await hiddenWork(taskId, projectId);
  if (work.length && ctx.access.projects !== 'all')
    throw forbidden(
      'This hidden task has work items in a project, which would go with it. Someone who can change projects does this.',
    );
  return work;
}

/** What an agent's person is told of that. */
export const workGoes = (work: string[]): Asks | null =>
  work.length
    ? drops(`Deletes ${work.length} work item${work.length === 1 ? '' : 's'} of this hidden task for good.`, work)
    : null;

export interface Roll {
  done: number;
  total: number;
  /** The first day of its tasks: when one starts, or is due where it has no start. */
  startsOn: string | null;
  /** The last day one is due. */
  dueOn: string | null;
  openDueOn: string | null;
}
const NOTHING: Roll = { done: 0, total: 0, startsOn: null, dueOn: null, openDueOn: null };
/** How far the tasks of each project, or of each milestone, are, and when they run: of those this person can see. */
export async function rollUp(by: 'project' | 'milestone', ids: string[]): Promise<(id: string) => Roll> {
  if (!ids.length) return () => NOTHING;
  const key = sql.ref(`l.${by}_id`);
  const { rows } = await sql<Roll & { id: string }>`
    select ${key} as id, count(t.completed_at)::int as done, count(*)::int as total, min(coalesce(t.start_on, t.due_on)) as starts_on,
      max(t.due_on) as due_on, max(t.due_on) filter (where t.completed_at is null) as open_due_on
    from task_projects l join tasks t on t.id = l.task_id where t.deleted_at is null and ${key} = any(${ids}::uuid[]) group by 1`.execute(
    db(),
  );
  const map = new Map(rows.map(({ id, ...r }) => [id, r]));
  return (id) => map.get(id) ?? NOTHING;
}
/** Past its target already, or with open work due after it. Null when it is on time, or can't be late. */
export type Late = { days: number; kind: 'past' | 'runs' } | null;
export function lateness(targetDate: string | null, openDueOn: string | null, now: string, waiting: boolean): Late {
  if (!targetDate || waiting) return null;
  if (targetDate < now) return { days: daysBetween(targetDate, now), kind: 'past' };
  return openDueOn && openDueOn > targetDate ? { days: daysBetween(targetDate, openDueOn), kind: 'runs' } : null;
}

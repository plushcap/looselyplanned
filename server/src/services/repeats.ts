import { isDeepStrictEqual } from 'node:util';
import { LAST_DAY, addDays, daysBetween, keepDay, nextDate, showsFrom, type RepeatRule } from '@lp/shared';
import { sql, type RawBuilder, type Selectable } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { db, elevate } from '../db/db.ts';
import type { Tasks } from '../db/schema.generated.ts';
import { TASK_LINKS } from './links.ts';
import { releaseWork, tellReady } from './planning.ts';

export type Task = Selectable<Tasks>;
/** The tables of what a task is for, but projects, which have a milestone, and what was bought, which stays with one time. */
const carried = () => {
  const { project: _p, purchase: _u, house: _h, stuff: _s, ...others } = TASK_LINKS;
  return Object.values(others);
};

/**
 * When a turn starts to show once it is due on another day: as long before that as it did. Routine maintenance that shows
 * when its rule says still does, since a rule for a weekday has a shorter wait from some days than from others.
 */
export function startFor(
  t: Pick<Task, 'routineId' | 'repeatRule' | 'dueOn' | 'startOn'>,
  dueOn: string | null,
): string | null {
  if (!dueOn || !t.startOn || !t.dueOn) return null;
  const rule = t.repeatRule as RepeatRule | null;
  return t.routineId && rule && t.startOn === showsFrom(rule, t.dueOn)
    ? showsFrom(rule, dueOn)
    : addDays(dueOn, daysBetween(t.dueOn, t.startOn));
}
/**
 * Mark an open task done on a day, and make its next one if it repeats. Hold the task first. One that repeats by miles
 * gets its dates from its car afterwards (dateRoutines).
 */
export async function finishTask(
  ctx: Ctx,
  t: Task,
  on: string,
): Promise<{ nextId: string | null; nextDueOn: string | null }> {
  const none = { nextId: null, nextDueOn: null };
  await db()
    .updateTable('tasks')
    .set({ completedAt: new Date(), completedBy: ctx.memberId })
    .where('id', '=', t.id)
    .execute();
  await tellReady(ctx, { type: 'task', id: t.id });
  let rule = t.repeatRule as RepeatRule | null;
  if ((!rule && !(t.repeatMiles && t.routineId)) || t.repeatLeft === 0) return none;
  if (rule && t.repeatAnchor === 'due' && t.dueOn) rule = keepDay(rule, t.dueOn);
  const dueOn = rule && nextDate(rule, t.repeatAnchor === 'done' ? on : (t.dueOn ?? on));
  if (dueOn && dueOn > (t.repeatUntil ?? LAST_DAY)) return none;
  const nextId = await addTurn({
    ...t,
    repeatRule: rule,
    startOn: startFor(t, dueOn),
    dueOn,
    dueMiles: null,
    chosenOn: null,
    chosenFrom: null,
    repeatLeft: t.repeatLeft === null ? null : t.repeatLeft - 1,
  });
  return nextId ? { nextId, nextDueOn: dueOn } : none;
}
/** The task that comes after a done one, as it is given: an open copy, with every link and place it had. */
export async function addTurn(t: Task): Promise<string | null> {
  const { id: _id, createdAt: _c, updatedAt: _u, completedAt: _d, completedBy: _b, sourceKey: _s, ...copy } = t;
  // previous_id is unique, so one completion never makes two.
  const next = await db()
    .insertInto('tasks')
    .values({
      ...copy,
      repeatRule: t.repeatRule && JSON.stringify(t.repeatRule),
      seriesId: t.seriesId ?? t.id,
      previousId: t.id,
    })
    .onConflict((oc) => oc.column('previousId').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!next) return null;
  // Whole rows, not what this person sees of them: an agent finishing one mustn't drop its other links.
  await elevate('system', async () => {
    // In the same milestone, unless that is complete.
    await sql`insert into task_projects (task_id, project_id, milestone_id) select ${next.id}::uuid, l.project_id, m.id
      from task_projects l left join milestones m on m.id = l.milestone_id and m.completed_at is null where l.task_id = ${t.id}`.execute(
      db(),
    );
    for (const { table, column } of carried())
      await sql`insert into ${sql.table(table)} (task_id, ${sql.ref(column)}) select ${next.id}::uuid, ${sql.ref(column)} from ${sql.table(table)} where task_id = ${t.id}`.execute(
        db(),
      );
    // The videos and pages about it too. What was bought for it and its files stay with the time they were for.
    await sql`insert into web_link_items (link_id, task_id) select link_id, ${next.id}::uuid from web_link_items where task_id = ${t.id}`.execute(
      db(),
    );
    // It keeps its place in every list, each person's Mine included.
    await sql`insert into task_ranks (task_id, member_id, rank) select ${next.id}::uuid, member_id, rank from task_ranks where task_id = ${t.id}`.execute(
      db(),
    );
  });
  return next.id;
}

/** The turn that finishing this one made, while nobody finished that. */
export const nextTurn = (taskId: string) =>
  db()
    .selectFrom('tasks')
    .selectAll()
    .where('previousId', '=', taskId)
    .where('completedAt', 'is', null)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
const differ = (a: RawBuilder<unknown>, b: RawBuilder<unknown>) =>
  sql`exists ((${a} except ${b}) union all (${b} except ${a}))`;
/** Whether opening a done task again would delete something people put on the next one, which goes, since. */
export async function losesNext(t: Task, next: Task): Promise<boolean> {
  // What was changed on routine maintenance is kept, by `reopenTask`.
  if (!next.routineId && next.updatedAt.getTime() !== next.createdAt.getTime()) return true;
  return elevate('system', async () => {
    // Put on it, taken off or moved: it no longer has what it was made with, by `nextOf`.
    const changed = [
      sql`exists (select 1 from work_items where task_id = ${next.id})`,
      sql`exists (select 1 from task_waits where task_id = ${next.id} or on_task_id = ${next.id})`,
      differ(
        sql`select project_id from task_projects where task_id = ${next.id}`,
        sql`select project_id from task_projects where task_id = ${t.id}`,
      ),
      // It was put in no milestone if that was complete by then. One that was reopened since says no more when.
      sql`exists (select 1 from task_projects n join task_projects l using (project_id)
        left join milestones m on m.id = l.milestone_id where n.task_id = ${next.id} and l.task_id = ${t.id}
          and n.milestone_id is distinct from l.milestone_id
          and (n.milestone_id is not null or m.completed_at is null
            or m.completed_at > (select created_at from tasks where id = ${next.id})))`,
      // None was bought for it when it was made.
      sql`exists (select 1 from task_purchases where task_id = ${next.id})`,
      differ(
        sql`select link_id from web_link_items where task_id = ${next.id}`,
        sql`select link_id from web_link_items where task_id = ${t.id}`,
      ),
      sql`exists (select 1 from document_links where task_id = ${next.id})`,
      ...carried().map(({ table, column }) => {
        const of = (id: string) => sql`select ${sql.ref(column)} from ${sql.table(table)} where task_id = ${id}`;
        return differ(of(next.id), of(t.id));
      }),
    ];
    const { rows } = await sql<{ yes: boolean }>`select ${sql.join(changed, sql` or `)} as yes`.execute(db());
    return rows[0]!.yes;
  });
}

/**
 * Open a done task again, and take back the next one it made, if nobody finished that. What routine maintenance
 * is called and how often it comes round belong to it, not to one turn: what was changed on the next one is kept. A house's
 * `keepsStart` too: a car's is worked out from the car.
 */
export async function reopenTask(taskId: string, keepsStart = false): Promise<void> {
  // The next one first: routine maintenance has one open task at a time.
  const made = await db()
    .updateTable('tasks')
    .set({ deletedAt: new Date(), previousId: null })
    .where('previousId', '=', taskId)
    .where('completedAt', 'is', null)
    .returningAll()
    .executeTakeFirst();
  const was =
    made?.routineId &&
    (await db()
      .selectFrom('tasks')
      .select(['repeatRule', 'repeatMiles', 'dueOn'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow());
  const kept = was && {
    title: made.title,
    notes: made.notes,
    assigneeId: made.assigneeId,
    categoryId: made.categoryId,
    priority: made.priority,
    repeatRule: made.repeatRule && JSON.stringify(made.repeatRule),
    repeatAnchor: made.repeatAnchor,
    repeatUntil: made.repeatUntil,
    // Making the next one took one off.
    repeatLeft: made.repeatLeft === null ? null : made.repeatLeft + 1,
    repeatMiles: made.repeatMiles,
    dueMiles: made.dueMiles,
    ...(keepsStart && was.dueOn && made.dueOn && made.startOn ? { startOn: startFor(made, was.dueOn) } : {}),
    // A day someone chose was chosen under the rule there was.
    ...(was.repeatMiles === made.repeatMiles && isDeepStrictEqual(was.repeatRule, made.repeatRule)
      ? {}
      : { chosenOn: null, chosenFrom: null }),
  };
  await db()
    .updateTable('tasks')
    .set({ completedAt: null, completedBy: null, ...kept })
    .where('id', '=', taskId)
    .execute();
  if (made) await releaseWork(made.id);
}

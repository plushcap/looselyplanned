import { byDue, houseDue, nextDate, type HouseDue, type RepeatRule } from '@lp/shared';
import { sql } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { holdHome, isLastTurn, turnsOf } from './autos.ts';
import { needsOf, settleShelf } from './parts.ts';
import { finishTask, reopenTask, startFor, type Task } from './repeats.ts';

/**
 * Whether the purchase `p` is a house: one in a category for property, or that keeps what only a house does since it was.
 * What is in a house isn't one itself.
 */
export const isHome = sql<boolean>`(p.home_id is null and (exists (select 1 from purchase_categories c where c.id = p.category_id and c.kind = 'property' and c.deleted_at is null)
  or exists (select 1 from rooms r where r.home_id = p.id) or exists (select 1 from routines r where r.purchase_id = p.id)
  or exists (select 1 from part_kinds k where k.purchase_id = p.id) or exists (select 1 from purchases x where x.home_id = p.id and x.deleted_at is null)))`;
/** Whether the link `l` of a project to the purchase `p` is to what the work is on, whose price isn't spent there. A house always is. */
export const isWorkedOn = sql<boolean>`(l.is_about or ${isHome})`;
export const homes = (ids?: string[]) =>
  db()
    .selectFrom('purchases as p')
    .select(['p.id', 'p.item as name', 'p.location as address', 'p.purchasedOn'])
    .where('p.deletedAt', 'is', null)
    .where(isHome)
    .$if(!!ids, (q) => q.where('p.id', 'in', ids!))
    .orderBy('p.purchasedOn', 'desc')
    .orderBy('p.id')
    .execute();
/** A house that is here. To `hold` it keeps others from changing its counts and its routines until this is done. */
export async function getHome(homeId: string, hold = false) {
  if (hold) await holdHome(homeId);
  const [home] = await homes([homeId]);
  if (!home) throw notFound('house');
  return home;
}
/** The house whose room, supply or routine this is, held, and that row still there after waiting for whoever held it. */
export async function holdHomeOf(
  table: 'rooms' | 'paints' | 'parts' | 'partKinds' | 'routines',
  rowId: string,
  what: string,
): Promise<string> {
  const find = async (): Promise<string> => {
    const row =
      table === 'paints'
        ? await db()
            .selectFrom('paints as x')
            .innerJoin('rooms as r', 'r.id', 'x.roomId')
            .select('r.homeId')
            .where('x.id', '=', rowId)
            .executeTakeFirst()
        : table === 'rooms'
          ? await db().selectFrom('rooms').select('homeId').where('id', '=', rowId).executeTakeFirst()
          : await db()
              .selectFrom(table)
              .select('ownerId as homeId')
              .where('id', '=', rowId)
              .where('ownerId', 'in', (q) => q.selectFrom('purchases').select('id'))
              .executeTakeFirst();
    if (!row) throw notFound(what);
    return row.homeId;
  };
  await getHome(await find(), true);
  return find();
}

/** The day a task was done, in the household's zone, as SQL. */
const doneOn = sql<string>`(t.completed_at at time zone (select h.time_zone from households h limit 1))::date`;
/** One time a piece of a house's routine maintenance was done. */
export interface Time {
  taskId: string;
  doneOn: string;
  byName: string | null;
  memberId: string | null;
  notes: string;
  parts: { partId: string | null; name: string; place: string; quantity: number }[];
}
/** A piece of a house's routine maintenance: the task it is at. */
interface Upcoming extends HouseDue {
  id: string;
  homeId: string;
  taskId: string;
  name: string;
  dueOn: string | null;
  repeat: RepeatRule | null;
  repeatAnchor: string;
  notes: string;
  assigneeId: string | null;
  assigneeName: string | null;
  steps: string;
  /** When it was last done: as logged, or as said when it was added. */
  lastDoneOn: string | null;
}
/** With what the house keeps for it. */
interface HouseRoutine extends Upcoming {
  needs: { kindId: string; kind: string; place: string; quantity: number; onHand: number }[];
  /** The times it was done, newest first. */
  times: Time[];
}
/**
 * The routine maintenance of these houses, the most pressing first. One whose task this person can't see is left out.
 */
export async function upcomingOf(homeIds: string[]): Promise<Upcoming[]> {
  if (!homeIds.length) return [];
  const routines = await db()
    .selectFrom('routines')
    .select(['id', 'ownerId as homeId', 'sinceOn', 'steps', 'sinceDone'])
    .where('purchaseId', 'in', homeIds)
    .orderBy('id')
    .execute();
  if (!routines.length) return [];
  const ids = routines.map((r) => r.id),
    now = await today(),
    turns = await turnsOf(ids),
    tasks = await db()
      .selectFrom('tasks as t')
      .leftJoin('members as m', 'm.id', 't.assigneeId')
      .select([
        't.id',
        't.routineId',
        't.title',
        't.dueOn',
        't.startOn',
        't.repeatRule',
        't.repeatAnchor',
        't.notes',
        't.completedAt',
        't.assigneeId',
        'm.name as assigneeName',
      ])
      .where('t.id', 'in', [...turns, sql<string>`null`])
      .execute(),
    { rows: last } = await sql<{
      routineId: string;
      doneOn: string;
    }>`select distinct on (t.routine_id) t.routine_id, ${doneOn} as done_on
      from tasks t where t.routine_id = any(${ids}::uuid[]) and t.completed_at is not null and t.deleted_at is null
      order by t.routine_id, t.completed_at desc, t.id desc`.execute(db());
  return routines
    .flatMap(({ sinceOn, sinceDone, ...r }): Upcoming[] => {
      const t = tasks.find((x) => x.routineId === r.id);
      if (!t) return [];
      const lastOn = last.find((x) => x.routineId === r.id)?.doneOn;
      return [
        {
          ...r,
          taskId: t.id,
          name: t.title,
          dueOn: t.completedAt ? null : t.dueOn,
          repeat: t.repeatRule as RepeatRule | null,
          repeatAnchor: t.repeatAnchor,
          notes: t.notes,
          assigneeId: t.assigneeId,
          assigneeName: t.assigneeName,
          ...houseDue({ dueOn: t.dueOn, startOn: t.startOn, done: !!t.completedAt }, lastOn ?? sinceOn, now),
          lastDoneOn: lastOn ?? (sinceDone ? sinceOn : null),
        },
      ];
    })
    .toSorted(byDue);
}
/** The same for one house, with what each uses and every time it was done. */
export async function routinesOf(homeId: string): Promise<HouseRoutine[]> {
  const routines = await upcomingOf([homeId]);
  if (!routines.length) return [];
  const done = await db()
      .selectFrom('tasks as t')
      .leftJoin('members as m', 'm.id', 't.completedBy')
      .select([
        't.id',
        't.routineId',
        doneOn.as('doneOn'),
        't.completedBy as memberId',
        'm.name as byName',
        't.doneNotes',
      ])
      .where(
        't.routineId',
        'in',
        routines.map((r) => r.id),
      )
      .where('t.completedAt', 'is not', null)
      .where('t.deletedAt', 'is', null)
      .orderBy('t.completedAt', 'desc')
      .orderBy('t.id', 'desc')
      .limit(2000)
      .execute(),
    used = Map.groupBy(
      await db()
        .selectFrom('taskParts')
        .select(['taskId', 'partId', 'name', 'place', 'quantity'])
        .where('ownerId', '=', homeId)
        .orderBy('id')
        .execute(),
      (u) => u.taskId,
    ),
    times = Map.groupBy(done, (d) => d.routineId),
    needs = await needsOf([homeId]);
  return routines.map((r) => ({
    ...r,
    needs: needs.filter((n) => n.routineId === r.id).map(({ routineId: _r, ...n }) => n),
    times: (times.get(r.id) ?? []).map((d) => ({
      taskId: d.id,
      doneOn: d.doneOn,
      byName: d.byName,
      memberId: d.memberId,
      notes: d.doneNotes,
      parts: (used.get(d.id) ?? []).map(({ taskId: _t, ...u }) => u),
    })),
  }));
}

export interface Done {
  doneOn?: string | undefined;
  memberId?: string | null | undefined;
  notes?: string | undefined;
  supplies?: { partId: string; place: string; quantity: number }[] | undefined;
}
/** Write what a turn used, and take it off the count. Hold the house first. */
async function setTaskParts(homeId: string, taskId: string, list: NonNullable<Done['supplies']>): Promise<void> {
  const were = await db()
      .selectFrom('taskParts')
      .select(['id', 'partId', 'place', 'quantity', 'taken'])
      .where('taskId', '=', taskId)
      .execute(),
    { gone, changed, added } = await settleShelf(homeId, were, list);
  await sql`delete from task_parts where id = any(${gone}::uuid[])`.execute(db());
  for (const { id, ...set } of changed) await db().updateTable('taskParts').set(set).where('id', '=', id).execute();
  if (added.length)
    await db()
      .insertInto('taskParts')
      .values(added.map((p) => ({ ownerId: homeId, taskId, ...p })))
      .execute();
}
/**
 * Say when a turn was done, by whom, and what was learned. One done on another day than today is put at that day's noon,
 * or at this moment while that is still to come. It stays between the turns before and after it.
 */
async function writeDone(t: Task, i: Done, was: string): Promise<void> {
  if (i.doneOn && i.doneOn !== was) {
    if (i.doneOn > (await today())) throw invalid('Choose a day that has come.');
    const since = await db()
      .selectFrom('routines')
      .select('sinceOn')
      .where('id', '=', t.routineId)
      .where('sinceDone', '=', true)
      .executeTakeFirst();
    if (since && i.doneOn < since.sinceOn) throw invalid('It was last done after that day, as said when it was added.');
    const beside = await db()
      .selectFrom('tasks as t')
      .select([
        doneOn.as('on'),
        sql<boolean>`(t.completed_at, t.id) < (select x.completed_at, x.id from tasks x where x.id = ${t.id})`.as(
          'before',
        ),
      ])
      .where('t.routineId', '=', t.routineId)
      .where('t.id', '!=', t.id)
      .where('t.completedAt', 'is not', null)
      .where('t.deletedAt', 'is', null)
      .execute();
    if (beside.some(({ on, before }) => on === i.doneOn || on > i.doneOn! === before))
      throw invalid('That is before or on another day it was done. Correct that one first.');
    await sql`update tasks set completed_at = least(now(), (${i.doneOn}::date + time '12:00') at time zone (select time_zone from households limit 1))
      where id = ${t.id}`.execute(db());
  }
  const set = {
    ...(i.memberId === undefined ? {} : { completedBy: i.memberId }),
    ...(i.notes === undefined ? {} : { doneNotes: i.notes }),
  };
  if (Object.keys(set).length) await db().updateTable('tasks').set(set).where('id', '=', t.id).execute();
}
/** Mark the open turn of a routine done, whoever's task it is. The person may change the house. Hold it first. */
export const finishTurn = (ctx: Ctx, homeId: string, t: Task, i: Done) =>
  elevate('system', async () => {
    const now = await today(),
      next = await finishTask(ctx, t, i.doneOn ?? now);
    await writeDone(t, i, now);
    if (i.supplies) await setTaskParts(homeId, t.id, i.supplies);
    return next;
  });
/** Correct a turn that was done. The next one counts from the day it was, unless someone moved that. */
export const correctTurn = (homeId: string, t: Task, i: Done): Promise<void> =>
  elevate('system', async () => {
    const { on: was } = await db()
      .selectFrom('tasks as t')
      .select(doneOn.as('on'))
      .where('t.id', '=', t.id)
      .executeTakeFirstOrThrow();
    await writeDone(t, i, was);
    if (i.supplies) await setTaskParts(homeId, t.id, i.supplies);
    if (!i.doneOn || i.doneOn === was) return;
    const next = await db()
      .selectFrom('tasks')
      .selectAll()
      .where('previousId', '=', t.id)
      .where('completedAt', 'is', null)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    const rule = next?.repeatRule as RepeatRule | null | undefined;
    if (!next || !rule || next.repeatAnchor !== 'done' || next.dueOn !== nextDate(rule, was)) return;
    const dueOn = nextDate(rule, i.doneOn),
      startOn = startFor(next, dueOn);
    await db().updateTable('tasks').set({ dueOn, startOn }).where('id', '=', next.id).execute();
  });
/** A done turn is opened again: what it used goes back on the count, and the turn it made goes. Hold the house first. */
export const reopenTurn = (homeId: string, t: Task): Promise<void> =>
  elevate('system', async () => {
    if (!(await isLastTurn(t))) throw invalid('This was done again since. The next one is on your list.');
    await setTaskParts(homeId, t.id, []);
    // The next time it is done starts empty: one since deleted, and the notes, go too.
    await db().deleteFrom('taskParts').where('taskId', '=', t.id).execute();
    await db().updateTable('tasks').set({ doneNotes: '' }).where('id', '=', t.id).execute();
    await reopenTask(t.id);
  });

/** Hold the house a purchase is going in. Before the purchase itself, as whoever deletes the house does. */
export async function holdPlace(i: { homeId?: string | null | undefined; roomId?: string | null | undefined }) {
  const homeId = i.roomId
    ? (await db().selectFrom('rooms').select('homeId').where('id', '=', i.roomId).executeTakeFirst())?.homeId
    : i.homeId;
  if (homeId) await holdHome(homeId);
}
/** Where a purchase is: in a house, and in one of its rooms. A room says which house, and another house empties the room. */
export async function placeIn(
  purchaseId: string | null,
  i: { homeId?: string | null | undefined; roomId?: string | null | undefined },
): Promise<{ homeId?: string | null; roomId?: string | null }> {
  if (i.homeId === undefined && i.roomId === undefined) return {};
  await holdPlace(i);
  let homeId = i.homeId;
  if (i.roomId) {
    const room = await db().selectFrom('rooms').select('homeId').where('id', '=', i.roomId).executeTakeFirst();
    if (!room) throw invalid("That room isn't here any more.");
    if (homeId !== undefined && homeId !== room.homeId) throw invalid('That room is in another house.');
    ({ homeId } = room);
  }
  if (homeId === undefined) return { roomId: null };
  if (homeId) {
    await getHome(homeId);
    const was =
      purchaseId &&
      (await db().selectFrom('purchases').select('homeId').where('id', '=', purchaseId).executeTakeFirst());
    // Where it is already: its room stays, unless that was sent too.
    if (was && was.homeId === homeId && i.roomId === undefined) return {};
    if (purchaseId && (await homes([purchaseId])).length) throw invalid('A house can’t be in a house.');
  }
  return { homeId, roomId: i.roomId ?? null };
}
/** The routine maintenance of a purchase, if it is a house with some. */
export const routineIdsOf = async (purchaseId: string): Promise<string[]> =>
  (await db().selectFrom('routines').select('id').where('purchaseId', '=', purchaseId).execute()).map((r) => r.id);

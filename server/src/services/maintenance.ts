import {
  byUrgency,
  houseDue,
  LOOK_BACK,
  mileageOn,
  nextDate,
  showsFrom,
  routineDue,
  shortOf,
  type AssetKind,
  type Mileage,
  type Reading,
  type RepeatRule,
  type RoutineDue,
} from '@lp/shared';
import { sql } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { invalid } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { buyFor, checkMiles, holdAssets, milesOn, notAhead, readingsOf, type Asset } from './assets.ts';
import { needsOf, partsOf, settleShelf } from './parts.ts';
import { releaseWork } from './planning.ts';
import { finishTask, nextTurn, reopenTask, startFor, type Task } from './repeats.ts';

/** A piece of routine maintenance: the task it is, and what its car, its house or its thing keeps for it. */
export interface Routine extends RoutineDue {
  id: string;
  assetId: string;
  /** The open task for this turn of it, or the one that was done, when it comes only once. */
  taskId: string;
  name: string;
  notes: string;
  assigneeId: string | null;
  assigneeName: string | null;
  categoryId: string;
  repeat: RepeatRule | null;
  repeatAnchor: string;
  /** A car's: due by its miles too, or once at a mileage. */
  everyMiles: number | null;
  onceMiles: number | null;
  /** Until it is first done, it counts from here. */
  sinceMiles: number;
  sinceOn: string;
  steps: string;
  /** When it was last done: as the history says, or as said when it was added. */
  last: { historyId: string | null; miles: number | null; milesGuessed: boolean; doneOn: string } | null;
  needs: { kindId: string; kind: string; place: string; quantity: number; onHand: number }[];
}

/**
 * The id of the task a routine is at, as SQL: the open one, or the last that was done. Of those the caller can see, so ask
 * it as the system where it matters.
 */
export const turnOf = (
  routine: 'r.id',
) => sql<string>`(select x.id from tasks x where x.routine_id = ${sql.ref(routine)}
  and x.deleted_at is null order by x.completed_at desc nulls first, x.id desc limit 1)`;
/** The task each routine is at, or each of those named. Every one of them, whoever may see it. */
export const turnsOf = (routineIds?: string[]): Promise<string[]> =>
  elevate('system', async () =>
    (
      await sql<{ id: string | null }>`select ${turnOf('r.id')} as id from routines r
        where ${routineIds ? sql`r.id = any(${routineIds}::uuid[])` : sql`true`}`.execute(db())
    ).rows.flatMap((t) => t.id ?? []),
  );
/**
 * These, or all of a kind, each with its routine maintenance, the most pressing first, and a car with its mileage today.
 * A routine whose task the caller can't see is left out.
 */
export async function withRoutines(which: { ids: string[] } | { kind: AssetKind }) {
  const now = await today();
  const assets = (await db()
    .selectFrom('assets')
    .selectAll()
    .where('deletedAt', 'is', null)
    .$if('ids' in which, (q) => q.where('id', 'in', [...(which as { ids: string[] }).ids, sql<string>`null`]))
    .$if('kind' in which, (q) => q.where('kind', '=', (which as { kind: AssetKind }).kind))
    .orderBy('id')
    .execute()) as Asset[];
  if (!assets.length) return [];
  const those = assets.map((a) => a.id),
    cars = assets.filter((a) => a.kind === 'auto').map((a) => a.id);
  const readings = cars.length
    ? (
        await sql<Reading & { autoId: string }>`
    with r as (${readingsOf(cars)}), newest as (select r.auto_id, max(r.read_on) as read_on from r group by r.auto_id)
    select r.auto_id, r.read_on, r.miles from r join newest n on n.auto_id = r.auto_id
      where r.read_on >= n.read_on - ${LOOK_BACK}::int`.execute(db())
      ).rows
    : [];
  const routines = await db()
    .selectFrom('routines')
    .select(['id', 'assetId', 'sinceMiles', 'sinceOn', 'sinceDone', 'steps'])
    .where('assetId', 'in', those)
    .orderBy('id')
    .execute();
  const ids = routines.map((r) => r.id),
    turns = ids.length ? await turnsOf(ids) : [],
    tasks = turns.length
      ? await db()
          .selectFrom('tasks as t')
          .leftJoin('members as m', 'm.id', 't.assigneeId')
          .select([
            't.id',
            't.routineId',
            't.title',
            't.notes',
            't.dueOn',
            't.startOn',
            't.chosenOn',
            't.chosenFrom',
            't.dueMiles',
            't.repeatRule',
            't.repeatMiles',
            't.repeatAnchor',
            't.completedAt',
            't.assigneeId',
            'm.name as assigneeName',
            't.categoryId',
          ])
          .where('t.id', 'in', turns)
          .execute()
      : [];
  const last = ids.length
      ? (
          await sql<{ routineId: string; historyId: string } & NonNullable<Routine['last']>>`
    select distinct on (j.routine_id) j.routine_id, h.id as history_id, h.miles, h.miles_guessed, h.done_on
      from asset_history_jobs j join asset_history h on h.id = j.history_id
      where j.routine_id = any(${ids}::uuid[])
      order by j.routine_id, h.done_on desc, h.miles desc nulls last, h.id desc`.execute(db())
        ).rows
      : [],
    needs = ids.length ? await needsOf(ids) : [];
  return assets.map((a) => {
    const mileage: Mileage | null =
      a.kind === 'auto'
        ? mileageOn(
            readings.filter((r) => r.autoId === a.id),
            !a.haEntity,
            now,
          )
        : null;
    const car = { mileage, today: now, remindMiles: a.remindMiles, remindDays: a.remindDays };
    return {
      ...a,
      mileage,
      routines: routines
        .filter((r) => r.assetId === a.id)
        .flatMap(({ sinceDone, ...r }): Routine[] => {
          const t = tasks.find((x) => x.routineId === r.id);
          if (!t) return [];
          const l = last.find((x) => x.routineId === r.id),
            before = l
              ? { historyId: l.historyId, miles: l.miles, milesGuessed: l.milesGuessed, doneOn: l.doneOn }
              : null,
            repeat = t.repeatRule as RepeatRule | null,
            done = !!t.completedAt,
            rule = {
              everyMiles: t.repeatMiles,
              repeat,
              onceMiles: repeat || t.repeatMiles ? null : t.dueMiles,
              sinceMiles: r.sinceMiles ?? 0,
              sinceOn: r.sinceOn,
            };
          const due: RoutineDue =
            a.kind === 'auto'
              ? routineDue(rule, { chosenOn: t.chosenOn, chosenFrom: t.chosenFrom, done }, before, car)
              : {
                  // Its task has the dates.
                  ...houseDue({ dueOn: t.dueOn, startOn: t.startOn, done }, before?.doneOn ?? r.sinceOn, now),
                  dueOn: done ? null : t.dueOn,
                  aboutOn: done ? null : t.dueOn,
                  soonOn: done ? null : t.startOn,
                  dueMiles: null,
                  milesLeft: null,
                };
          return [
            {
              ...r,
              ...rule,
              taskId: t.id,
              name: t.title,
              notes: t.notes,
              assigneeId: t.assigneeId,
              assigneeName: t.assigneeName,
              categoryId: t.categoryId,
              repeatAnchor: t.repeatAnchor,
              ...due,
              last:
                before ?? (sinceDone ? { historyId: null, miles: null, milesGuessed: false, doneOn: r.sinceOn } : null),
              needs: needs.filter((n) => n.routineId === r.id).map(({ routineId: _i, ...n }) => n),
            },
          ];
        })
        .toSorted(byUrgency),
    };
  });
}
export type Kept = Awaited<ReturnType<typeof withRoutines>>[number];

/** The routine maintenance of several for a list: with what to buy for it, and where, in place of how it is done. */
export async function forList(all: Kept[]) {
  const buy = new Map(all.flatMap((a) => a.routines.map((r) => [r.id, shortOf(r.needs)] as const))),
    parts = await partsOf([...new Set([...buy.values()].flatMap((l) => l.map((n) => n.kindId)))]);
  return (a: Pick<Kept, 'routines'>) =>
    a.routines.map(({ steps: _s, notes: _n, needs: _w, ...r }) => ({
      ...r,
      toBuy: buy.get(r.id)!.map((n) => ({ ...n, part: parts.find((p) => p.kindId === n.kindId) ?? null })),
    }));
}

// ── What a task is for ───────────────────────────────────────────────────────────────
/** Whether a task is for `a`, as SQL: linked to it, or to a room of it. */
const isFor = (taskId: string) => sql`(a.id in (select asset_id from task_assets where task_id = ${taskId})
  or a.id in (select r.home_id from task_rooms l join rooms r on r.id = l.room_id where l.task_id = ${taskId}))`;
/** What is done to something in a house is of that thing, and not of the house as well. */
const isTheHouse = (a: Pick<Asset, 'id'>, those: Pick<Asset, 'homeId'>[]): boolean =>
  those.some((x) => x.homeId === a.id);
/** Those of what a task is for that get a line in their history. */
const withLines = (those: For[]): For[] => those.filter((a) => a.isItsRoutine || !isTheHouse(a, those));
/** A car, house or thing that a task is for, as what changes with the task needs it. */
export type For = Pick<Asset, 'id' | 'kind' | 'homeId' | 'haEntity'> & {
  /** Whether the task is a turn of routine maintenance of this one. */
  isItsRoutine: boolean;
};
/**
 * The cars, houses and things a task is for, held: that always before the task. A room is in its house. `and` are ones it is
 * about to be for. Whatever this person sees of them, since the history of each has to be right.
 */
export const holdAssetsOf = (taskId: string, and: string[] = []): Promise<For[]> =>
  elevate('system', async () => {
    const find = async () =>
      (
        await sql<For>`select a.id, a.kind, a.home_id, a.ha_entity, coalesce(a.id = (
            select r.asset_id from routines r join tasks t on t.routine_id = r.id where t.id = ${taskId}), false) as is_its_routine
          from assets a where a.deleted_at is null and (${isFor(taskId)}
            or a.id in (select r.asset_id from routines r join tasks t on t.routine_id = r.id where t.id = ${taskId}))
          order by a.id`.execute(db())
      ).rows;
    const ids = [...new Set([...(await find()).map((a) => a.id), ...and])];
    if (!ids.length) return [];
    await holdAssets(ids);
    // It may be for something else since this waited.
    return find();
  });

// ── When it is due ───────────────────────────────────────────────────────────────────
/**
 * Set where and when each open task of a car's routine maintenance is due, and from when it shows, from what the car has
 * gone. Hold the car first, and call this once, after all that it is worked out from has changed. The answer is the
 * car's routines as they are then, all of them, whoever may see them. What isn't a car keeps its dates in its tasks.
 */
export const dateRoutines = (autoId: string): Promise<Routine[]> =>
  elevate('system', async () => {
    const [car] = await withRoutines({ ids: [autoId] });
    if (car?.kind !== 'auto') return [];
    const now = await today(),
      were = await db()
        .selectFrom('tasks')
        .select(['id', 'dueOn', 'startOn', 'dueMiles'])
        .where('id', 'in', [...car.routines.map((r) => r.taskId), sql<string>`null`])
        .execute();
    /** The day something passed is when it was first seen to have, not today, every day. */
    const since = (was: string | null): string => (was && was < now ? was : now);
    for (const r of car.routines) {
      const was = were.find((t) => t.id === r.taskId)!;
      if (r.state === 'done') continue;
      const passed = r.milesLeft !== null && r.milesLeft <= 0 ? since(was.dueOn) : r.aboutOn,
        dueOn = passed && r.dueOn && r.dueOn < passed ? r.dueOn : passed,
        soon = r.state === 'ok' ? r.soonOn : since(was.startOn),
        startOn = soon && dueOn && dueOn < soon ? dueOn : soon;
      if (dueOn !== was.dueOn || startOn !== was.startOn || r.dueMiles !== was.dueMiles)
        await db()
          .updateTable('tasks')
          .set({ dueOn, startOn, dueMiles: r.dueMiles })
          .where('id', '=', r.taskId)
          .execute();
    }
    return car.routines;
  });
/** A person moves the day this turn of a routine is due, until it counts from another day. Hold its car first. */
export const moveDue = (autoId: string, routineId: string, dueOn: string): Promise<void> =>
  elevate('system', async () => {
    const r = (await withRoutines({ ids: [autoId] }))[0]!.routines.find((x) => x.id === routineId)!;
    await db()
      .updateTable('tasks')
      // Its start follows from when it is due.
      .set({ startOn: null, chosenOn: dueOn, chosenFrom: r.last?.doneOn ?? r.sinceOn })
      .where('id', '=', r.taskId)
      .execute();
    await dateRoutines(autoId);
  });
/** The cars of these have their dates worked out again: what isn't a car keeps its own. */
export const dateAll = async (those: { id: string; kind: AssetKind }[]): Promise<void> => {
  for (const a of those) if (a.kind === 'auto') await dateRoutines(a.id);
};
/**
 * Work on a house or a thing was written down without its task: if nothing of that routine was done since, its next time
 * counts from then. Hold it first. A car's is worked out from the car.
 */
export const countFrom = (
  r: Pick<Routine, 'taskId' | 'repeat' | 'repeatAnchor' | 'dueOn' | 'last'>,
  doneOn: string,
): Promise<void> =>
  elevate('system', async () => {
    if (!r.repeat || !r.dueOn || (r.last?.doneOn && r.last.doneOn > doneOn)) return;
    let dueOn = r.repeatAnchor === 'done' ? nextDate(r.repeat, doneOn) : r.dueOn;
    // On its own days, whenever it was done: the next of them.
    while (dueOn <= doneOn) dueOn = nextDate(r.repeat, dueOn);
    await db()
      .updateTable('tasks')
      .set({ dueOn, startOn: showsFrom(r.repeat, dueOn) })
      .where('id', '=', r.taskId)
      .where('completedAt', 'is', null)
      .execute();
  });
/** The warranties with a last day whose car has gone past the mileage they end at, so that day no longer counts. */
export async function endedByMiles(): Promise<string[]> {
  const both = await db()
    .selectFrom('warranties as w')
    .innerJoin('assets as a', 'a.id', 'w.assetId')
    .select(['w.id', 'w.assetId', 'w.endsMiles'])
    .where('a.deletedAt', 'is', null)
    .where('w.endsMiles', 'is not', null)
    .where('w.coveredUntil', '>=', await today())
    .execute();
  if (!both.length) return [];
  const cars = await withRoutines({ ids: [...new Set(both.map((w) => w.assetId))] });
  return both
    .filter((w) => (cars.find((c) => c.id === w.assetId)?.mileage?.miles ?? 0) > w.endsMiles!)
    .map((w) => w.id);
}
/** Whether a done task is the last turn of its routine: nothing was done after it. */
const isLastTurn = async (t: Pick<Task, 'id' | 'routineId' | 'completedAt'>): Promise<boolean> =>
  !(await db()
    .selectFrom('tasks')
    .select('id')
    .where('routineId', '=', t.routineId)
    .where('id', '!=', t.id)
    .where('deletedAt', 'is', null)
    .where((eb) =>
      eb.or([
        eb('completedAt', '>', t.completedAt),
        eb.and([eb('completedAt', 'is', null), eb('previousId', 'is distinct from', t.id)]),
      ]),
    )
    .limit(1)
    .executeTakeFirst());
/** Routines are being deleted: their open tasks go. What was done stays done, as a task of its own. */
export const dropRoutines = (ids: string[]): Promise<void> =>
  elevate('system', async () => {
    if (!ids.length) return;
    const open = await db()
      .selectFrom('tasks')
      .select('id')
      .where('routineId', 'in', ids)
      .where('completedAt', 'is', null)
      .where('deletedAt', 'is', null)
      .execute();
    for (const t of open) {
      await releaseWork(t.id);
      await db().updateTable('tasks').set({ deletedAt: new Date() }).where('id', '=', t.id).execute();
    }
    // An ordinary task from here on, which counts no miles, and which doesn't come back.
    await db()
      .updateTable('tasks')
      .set({ routineId: null, repeatRule: null, repeatMiles: null, dueMiles: null, chosenOn: null, chosenFrom: null })
      .where('routineId', 'in', ids)
      .execute();
  });
/** Delete a routine and its open task. Its files stay in the folder of what it was for. */
export async function deleteRoutine(routineId: string): Promise<void> {
  await dropRoutines([routineId]);
  await db().deleteFrom('routines').where('id', '=', routineId).execute();
}
export const routineIdsOf = async (assetId: string): Promise<string[]> =>
  (await db().selectFrom('routines').select('id').where('assetId', '=', assetId).execute()).map((r) => r.id);
/** Whether this is the task its routine is at. Without it the routine would go back to an older one, long done. */
export const isCurrentTurn = async (t: Pick<Task, 'id' | 'routineId'>): Promise<boolean> =>
  (await turnsOf([t.routineId!]))[0] === t.id;

// ── History ──────────────────────────────────────────────────────────────────────────
/** The day a task `t` was done, in the household's zone, as SQL. */
const doneOn = sql<string>`(t.completed_at at time zone (select z.time_zone from households z limit 1))::date`;
/** The household's day a finished task was done. */
export const dayDone = async (taskId: string): Promise<string> =>
  (await sql<{ day: string }>`select ${doneOn} as day from tasks t where t.id = ${taskId}`.execute(db())).rows[0]!.day;
/** Whether someone wrote anything on the line `h` of a history, which finishing a task didn't. */
const filledIn = sql<boolean>`(not h.by_tick or exists (select 1 from asset_history_parts x where x.history_id = h.id)
  or exists (select 1 from asset_history_purchases x where x.history_id = h.id)
  or exists (select 1 from document_links x join documents d on d.id = x.document_id where x.history_id = h.id and d.deleted_at is null))`;
interface Line {
  id: string;
  assetId: string;
  filledIn: boolean;
  /** Whether it says that other jobs were done too. */
  others: boolean;
}
const linesOf = async (taskId: string): Promise<Line[]> =>
  (
    await sql<Line>`select h.id, h.asset_id, ${filledIn} as filled_in,
        exists (select 1 from asset_history_jobs o where o.history_id = h.id and o.task_id is distinct from ${taskId}) as others
      from asset_history h where h.id in (select j.history_id from asset_history_jobs j where j.task_id = ${taskId})
      order by h.id`.execute(db())
  ).rows;
/** The lines of a history that opening this task again would delete, with what someone wrote on them. */
export const linesLost = (taskId: string): Promise<string[]> =>
  elevate('system', async () => (await linesOf(taskId)).filter((l) => l.filledIn && !l.others).map((l) => l.id));
/** A line goes, and the parts it used go back on the shelf. Hold what it is of first. */
export async function deleteLine(o: Pick<Asset, 'id' | 'homeId'>, historyId: string): Promise<void> {
  await setLineParts(o, historyId, []);
  await db().deleteFrom('assetHistory').where('id', '=', historyId).execute();
}
/** What was done used these parts: only what differs is taken off the shelf or put back. */
export async function setLineParts(
  o: Pick<Asset, 'id' | 'homeId'>,
  historyId: string,
  list: { partId: string; place?: string; quantity: number }[],
): Promise<void> {
  const were = await db()
      .selectFrom('assetHistoryParts')
      .select(['id', 'partId', 'place', 'quantity', 'taken'])
      .where('historyId', '=', historyId)
      .execute(),
    { gone, changed, added } = await settleShelf(o, were, list);
  await sql`delete from asset_history_parts where id = any(${gone}::uuid[])`.execute(db());
  for (const { id, ...set } of changed)
    await db().updateTable('assetHistoryParts').set(set).where('id', '=', id).execute();
  if (added.length)
    await db()
      .insertInto('assetHistoryParts')
      .values(added.map((p) => ({ historyId, ...p })))
      .execute();
}
/** What is bought for a task is bought for what the task is for. */
export const boughtFor = (taskId: string): Promise<void> =>
  elevate('system', async () => {
    const bought = await db().selectFrom('taskPurchases').select('purchaseId').where('taskId', '=', taskId).execute();
    if (!bought.length) return;
    const { rows: those } = await sql<Pick<Asset, 'id' | 'homeId'>>`select a.id, a.home_id from assets a
      where a.deleted_at is null and ${isFor(taskId)}`.execute(db());
    await buyFor(
      those.filter((a) => !isTheHouse(a, those)).map((a) => a.id),
      bought.map((p) => p.purchaseId),
    );
  });
/**
 * A done task is a line in the history of each thing it is for, whoever finished it. Brings the lines to what the task is for
 * now: one that someone wrote on stays when it isn't any more, and one of what it was for before (`were`) that someone
 * deleted stays deleted. Hold `those` first, with `holdAssetsOf`. A house has no
 * line for what was done to something in it, which has its own.
 */
export const syncLines = (taskId: string, those: For[], were: For[] = []) =>
  elevate('system', async () => {
    const t = await db()
      .selectFrom('tasks as t')
      .select(['t.id', 't.title', 't.routineId', 't.completedBy', 't.dueMiles', doneOn.as('on')])
      .where('t.id', '=', taskId)
      .where('t.completedAt', 'is not', null)
      .where('t.deletedAt', 'is', null)
      .executeTakeFirst();
    if (!t) return [];
    const wanted = withLines(those),
      before = withLines(were),
      had = await linesOf(taskId),
      lines: { id: string; assetId: string; kind: AssetKind }[] = [];
    for (const l of had)
      if (!wanted.some((a) => a.id === l.assetId)) {
        if (l.filledIn || l.others) await keepLines(taskId, l.id);
        else await db().deleteFrom('assetHistory').where('id', '=', l.id).execute();
      }
    for (const a of wanted) {
      let id = had.find((l) => l.assetId === a.id)?.id;
      if (!id && before.some((b) => b.id === a.id)) continue;
      if (!id) {
        const m = a.kind === 'auto' ? await milesOn(a, t.on) : null;
        id = (
          await db()
            .insertInto('assetHistory')
            .values({
              assetId: a.id,
              doneOn: t.on,
              // Nothing at all may be known of a car whose maintenance goes by date.
              miles: a.kind === 'auto' ? least(m?.miles ?? t.dueMiles) : null,
              milesGuessed: a.kind === 'auto' && !m?.known,
              byTick: true,
              memberId: t.completedBy,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
        await db()
          .insertInto('assetHistoryJobs')
          .values({ historyId: id, routineId: a.isItsRoutine ? t.routineId : null, name: t.title, taskId })
          .execute();
      }
      lines.push({ id, assetId: a.id, kind: a.kind });
    }
    return lines;
  });
const least = (miles: number | null): number | null => miles && Math.min(miles, 2_000_000);

/**
 * Put a done task at another day: at that day's noon, or at this moment while that is still to come. One of routine
 * maintenance stays between the times before and after it, and the next one counts from it, unless someone moved that.
 */
async function moveTask(t: Task, on: string): Promise<void> {
  const was = await dayDone(t.id);
  if (on === was) return;
  await notAhead(on);
  if (t.routineId) {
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
    if (beside.some((b) => b.on === on || b.on > on === b.before))
      throw invalid('That is before or on another day it was done. Correct that one first.');
  }
  await sql`update tasks set completed_at = least(now(), (${on}::date + time '12:00') at time zone (select time_zone from households limit 1))
    where id = ${t.id}`.execute(db());
  const next = await nextTurn(t.id),
    rule = next?.repeatRule as RepeatRule | null | undefined;
  // One that goes by miles gets its dates from its car.
  if (!next || !rule || next.repeatMiles || next.repeatAnchor !== 'done' || next.dueOn !== nextDate(rule, was)) return;
  const dueOn = nextDate(rule, on);
  await db()
    .updateTable('tasks')
    .set({ dueOn, startOn: startFor(next, dueOn) })
    .where('id', '=', next.id)
    .execute();
}
/** Finish a task, and write it in the history of what it is for. Hold `those`, then the task. */
export const finish = (ctx: Ctx, t: Task, those: For[], on?: string) =>
  elevate('system', async () => {
    const next = await finishTask(ctx, t, on ?? (await today()));
    if (on) await moveTask(t, on);
    const history = await syncLines(t.id, those);
    await dateAll(those);
    const nextDueOn = next.nextId
      ? (await db().selectFrom('tasks').select('dueOn').where('id', '=', next.nextId).executeTakeFirstOrThrow()).dueOn
      : null;
    return { ...next, nextDueOn, history };
  });
/**
 * Say when something was done, and by whom, the same on a done task and on every line it is in, whichever is corrected.
 * Hold what they are of first, then the task.
 */
export const correctDone = (
  ctx: Ctx,
  of: { taskId: string } | { historyId: string },
  i: { doneOn?: string | undefined; memberId?: string | null | undefined },
): Promise<void> =>
  elevate('system', async () => {
    if (i.doneOn === undefined && i.memberId === undefined) return;
    const tasks = await db()
        .selectFrom('tasks')
        .selectAll()
        .where('deletedAt', 'is', null)
        .where('completedAt', 'is not', null)
        // The others that were done with it, too: they share a line.
        .where(
          'taskId' in of
            ? sql<boolean>`(id = ${of.taskId} or id in (select o.task_id from asset_history_jobs j
                join asset_history_jobs o on o.history_id = j.history_id where j.task_id = ${of.taskId}))`
            : sql<boolean>`id in (select task_id from asset_history_jobs where history_id = ${of.historyId})`,
        )
        .orderBy('id')
        .forNoKeyUpdate()
        .execute(),
      ids = tasks.map((t) => t.id);
    for (const t of tasks) {
      if (i.doneOn) await moveTask(t, i.doneOn);
      if (i.memberId !== undefined)
        await db().updateTable('tasks').set({ completedBy: i.memberId }).where('id', '=', t.id).execute();
    }
    const { rows: lines } = await sql<
      { id: string; on: string; miles: number | null; milesGuessed: boolean; atShop: boolean } & {
        assetId: string;
        kind: AssetKind;
        haEntity: string | null;
      }
    >`select h.id, h.done_on as on, h.miles, h.miles_guessed, h.at_shop, a.id as asset_id, a.kind, a.ha_entity
      from asset_history h join assets a on a.id = h.asset_id
      where ${'historyId' in of ? sql`h.id = ${of.historyId} or` : sql``}
        h.id in (select j.history_id from asset_history_jobs j where j.task_id = any(${ids}::uuid[])) order by h.id`.execute(
      db(),
    );
    for (const l of lines) {
      const on = i.doneOn ?? l.on,
        moved = on !== l.on;
      let { miles } = l;
      if (moved && l.kind === 'auto') {
        if (l.milesGuessed) miles = least((await milesOn({ id: l.assetId, haEntity: l.haEntity }, on))?.miles ?? miles);
        else if (miles !== null) await checkMiles(l.assetId, on, miles, l.id, ctx.access.autos !== 'none');
      }
      await db()
        .updateTable('assetHistory')
        .set({ doneOn: on, miles, ...(i.memberId === undefined || l.atShop ? {} : { memberId: i.memberId }) })
        .where('id', '=', l.id)
        .execute();
    }
    await dateAll(lines.map((l) => ({ id: l.assetId, kind: l.kind })));
  });
/** Routine maintenance that was done again since stays done. Asked before anyone is asked to approve it, too. */
export async function mayReopen(t: Task): Promise<void> {
  if (t.routineId && !(await elevate('system', () => isLastTurn(t))))
    throw invalid('This was done again since. The next one is on your list.');
}
/**
 * Open a done task again. Its lines in the history go, with what was written on them, and the parts they used go back on
 * the shelf. Of a line for other work too, only this goes. Hold `those`, then the task.
 */
export const reopen = (t: Task, those: For[]): Promise<void> =>
  elevate('system', async () => {
    await mayReopen(t);
    for (const l of await linesOf(t.id)) {
      if (l.others)
        await db().deleteFrom('assetHistoryJobs').where('historyId', '=', l.id).where('taskId', '=', t.id).execute();
      else {
        const { homeId } = await db()
          .selectFrom('assets')
          .select('homeId')
          .where('id', '=', l.assetId)
          .executeTakeFirstOrThrow();
        await deleteLine({ id: l.assetId, homeId }, l.id);
      }
    }
    // A car's dates are worked out from the car.
    await reopenTask(t.id, !those.some((a) => a.isItsRoutine && a.kind === 'auto'));
    await dateAll(those);
  });
/**
 * A finished task is being deleted, or is no longer for what one line is of: what was done stays in the history, with what
 * was bought for it.
 */
export const keepLines = (taskId: string, historyId: string | null = null): Promise<void> =>
  elevate('system', async () => {
    await sql`insert into asset_history_purchases (history_id, purchase_id)
      select j.history_id, p.purchase_id from asset_history_jobs j join task_purchases p on p.task_id = j.task_id
      where j.task_id = ${taskId} and (${historyId}::uuid is null or j.history_id = ${historyId}::uuid) on conflict do nothing`.execute(
      db(),
    );
    await db()
      .updateTable('assetHistoryJobs')
      .set({ taskId: null })
      .where('taskId', '=', taskId)
      .$if(!!historyId, (q) => q.where('historyId', '=', historyId!))
      .execute();
  });
/** The history of these, or what was done `since` a day, newest first, with what it cost. What a purchase cost is its price, whatever else it is on. */
export async function historyOf(assetIds: string[], since: string | null = null) {
  if (!assetIds.length) return [];
  const { rows } = await sql<{
    id: string;
    assetId: string;
    doneOn: string;
    miles: number | null;
    milesGuessed: boolean;
    atShop: boolean;
    shop: string;
    contactId: string | null;
    memberId: string | null;
    memberName: string | null;
    costCents: number | null;
    other: string;
    notes: string;
  }>`select h.id, h.asset_id, h.done_on, h.miles, h.miles_guessed, h.at_shop, coalesce(c.display_name, h.shop) as shop, c.id as contact_id,
      h.member_id, m.name as member_name, h.cost_cents, h.other, h.notes
    from asset_history h left join contacts c on c.id = h.contact_id and c.deleted_at is null left join members m on m.id = h.member_id
    where h.asset_id = any(${assetIds}::uuid[]) and (${since}::date is null or h.done_on >= ${since}::date)
    order by h.done_on desc, h.id desc limit 1000`.execute(db());
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id),
    [jobs, parts, { rows: bought }] = await Promise.all([
      db()
        .selectFrom('assetHistoryJobs')
        .select(['historyId', 'routineId', 'taskId', 'name'])
        .where('historyId', 'in', ids)
        .orderBy('id')
        .execute(),
      db()
        .selectFrom('assetHistoryParts')
        .select(['historyId', 'partId', 'name', 'place', 'quantity'])
        .where('historyId', 'in', ids)
        .orderBy('id')
        .execute(),
      sql<{ historyId: string; id: string; name: string; priceCents: number | null; viaTask: boolean }>`
        select x.history_id, p.id, p.item as name, p.price_cents, bool_or(x.via) as via_task from (
          select history_id, purchase_id, false as via from asset_history_purchases where history_id = any(${ids}::uuid[])
          union all select j.history_id, l.purchase_id, true from asset_history_jobs j join task_purchases l on l.task_id = j.task_id
            where j.history_id = any(${ids}::uuid[])) x
        join purchases p on p.id = x.purchase_id where p.deleted_at is null
        group by x.history_id, p.id order by p.id`.execute(db()),
    ]);
  const of = <T extends { historyId: string }>(list: T[], id: string) =>
    list.filter((x) => x.historyId === id).map(({ historyId: _h, ...x }) => x);
  return rows.map((h) => ({
    ...h,
    jobs: of(jobs, h.id),
    parts: of(parts, h.id),
    purchases: of(bought, h.id),
  }));
}

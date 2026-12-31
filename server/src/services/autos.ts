import { createHash } from 'node:crypto';
import {
  addDays,
  byUrgency,
  LOOK_BACK,
  mi,
  mileageOn,
  routineDue,
  type Mileage,
  type Reading,
  type RepeatRule,
  type RoutineDue,
} from '@lp/shared';
import { sql } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { conflict, invalid } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { needsOf } from './parts.ts';
import { releaseWork } from './planning.ts';
import { finishTask, losesNext, nextTurn, reopenTask, type Task } from './repeats.ts';

/** What a photo is called where it is shown: another photo has another name, and neither says where it is kept. */
export const photoVersion = (key: string | null): string | null =>
  key && createHash('sha256').update(key).digest('base64url').slice(0, 10);

/** The category for new routine maintenance: the first that everyone sees. */
export async function sharedCategory(): Promise<string> {
  const c = await db()
    .selectFrom('taskCategories')
    .select('id')
    .where('deletedAt', 'is', null)
    .where('visibility', '=', 'everyone')
    .orderBy('rank')
    .limit(1)
    .executeTakeFirst();
  if (!c) throw invalid('Routine maintenance needs a task category that everyone sees. Add one first.');
  return c.id;
}
/** What a routine needs of one kind of part, and how many there are of it. */
export interface Need {
  kindId: string;
  kind: string;
  quantity: number;
  onHand: number;
}
/** A piece of routine maintenance: the task it is, and what its car keeps for it. */
export interface CarRoutine extends RoutineDue {
  id: string;
  autoId: string;
  /** The open task for this turn of it, or the one that was done, when it comes only once. */
  taskId: string;
  name: string;
  notes: string;
  assigneeId: string | null;
  assigneeName: string | null;
  categoryId: string;
  everyMiles: number | null;
  repeat: RepeatRule | null;
  onceMiles: number | null;
  sinceMiles: number;
  sinceOn: string;
  steps: string;
  last: { serviceId: string; miles: number | null; milesGuessed: boolean; doneOn: string } | null;
  needs: Need[];
}

/**
 * All that is known of cars' mileage: what was typed in or read, and what each work was done at. Work isn't copied to a
 * reading, so correcting or deleting it can't leave one behind, or take one that was typed. A
 * mileage that was only worked out, when a task was ticked, isn't known.
 */
export const readingsOf = (autoIds: string[]) => sql<
  Reading & { id: string; autoId: string; source: string }
>`select id, auto_id, read_on, miles, source from auto_readings where auto_id = any(${autoIds}::uuid[])
  union all select id, auto_id, done_on, miles, 'work' from auto_services
    where auto_id = any(${autoIds}::uuid[]) and not miles_guessed`;

/**
 * The id of the task a routine is at, as SQL: the open one, or the last that was done. Of those this person can see, so
 * ask it as the system where it matters.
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
 * The cars there are, or those named, each with its mileage today and its routine maintenance, the most pressing first.
 * A routine whose task this person can't see is left out.
 */
export async function carsWithRoutines(ids?: string[]) {
  const now = await today();
  const cars = await db()
    .selectFrom('autos')
    .selectAll()
    .where('deletedAt', 'is', null)
    .$if(!!ids, (q) => q.where('id', 'in', ids!))
    .orderBy('id')
    .execute();
  if (!cars.length) return [];
  const those = cars.map((c) => c.id);
  const { rows: readings } = await sql<Reading & { autoId: string }>`
    with r as (${readingsOf(those)}), newest as (select r.auto_id, max(r.read_on) as read_on from r group by r.auto_id)
    select r.auto_id, r.read_on, r.miles from r join newest n on n.auto_id = r.auto_id
      where r.read_on >= n.read_on - ${LOOK_BACK}::int`.execute(db());
  const routines = await db()
    .selectFrom('routines')
    .select(['id', 'ownerId as autoId', sql<number>`since_miles`.as('sinceMiles'), 'sinceOn', 'steps'])
    .where('autoId', 'in', those)
    .orderBy('id')
    .execute();
  const turns = routines.length ? await turnsOf(routines.map((r) => r.id)) : [],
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
            't.chosenOn',
            't.chosenFrom',
            't.dueMiles',
            't.repeatRule',
            't.repeatMiles',
            't.completedAt',
            't.assigneeId',
            'm.name as assigneeName',
            't.categoryId',
          ])
          .where('t.id', 'in', turns)
          .execute()
      : [];
  const { rows: last } = await sql<{ routineId: string } & NonNullable<CarRoutine['last']>>`
    select distinct on (w.routine_id) w.routine_id, s.id as service_id, s.miles, s.miles_guessed, s.done_on
      from auto_service_routines w join auto_services s on s.id = w.service_id
      where w.auto_id = any(${those}::uuid[]) and w.routine_id is not null
      order by w.routine_id, s.done_on desc, s.miles desc nulls last, s.id desc`.execute(db());
  const needs = await needsOf(those);
  return cars.map((c) => {
    const mileage: Mileage | null = mileageOn(
      readings.filter((r) => r.autoId === c.id),
      !c.haEntity,
      now,
    );
    const car = { mileage, today: now, remindMiles: c.remindMiles, remindDays: c.remindDays };
    return {
      ...c,
      mileage,
      routines: routines
        .filter((r) => r.autoId === c.id)
        .flatMap((r): CarRoutine[] => {
          const t = tasks.find((x) => x.routineId === r.id);
          if (!t) return [];
          const l = last.find((x) => x.routineId === r.id),
            before = l
              ? { serviceId: l.serviceId, miles: l.miles, milesGuessed: l.milesGuessed, doneOn: l.doneOn }
              : null,
            repeat = t.repeatRule as RepeatRule | null,
            rule = {
              everyMiles: t.repeatMiles,
              repeat,
              onceMiles: repeat || t.repeatMiles ? null : t.dueMiles,
              sinceMiles: r.sinceMiles,
              sinceOn: r.sinceOn,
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
              ...routineDue(
                rule,
                { chosenOn: t.chosenOn, chosenFrom: t.chosenFrom, done: !!t.completedAt },
                before,
                car,
              ),
              last: before,
              needs: needs.filter((n) => n.routineId === r.id).map(({ routineId: _i, place: _p, ...n }) => n),
            },
          ];
        })
        .toSorted(byUrgency),
    };
  });
}
export type Car = Awaited<ReturnType<typeof carsWithRoutines>>[number];

/** Hold a car while its mileage or its shelf changes, so two that change it together are put in order. */
export const holdCar = async (autoId: string): Promise<void> => {
  await db().selectFrom('autos').select('id').where('id', '=', autoId).forNoKeyUpdate().execute();
};
/** The same for a house, its supplies and its routines. */
export const holdHome = async (homeId: string): Promise<void> => {
  await db().selectFrom('purchases').select('id').where('id', '=', homeId).forNoKeyUpdate().execute();
};
/**
 * An odometer only goes up: refuse a mileage that the ones on days before and after it say is wrong. `but` is the work
 * that is being corrected.
 */
export async function checkMiles(autoId: string, on: string, miles: number, but: string | null = null): Promise<void> {
  const { rows } = await sql<Reading & { source: string }>`
    with r as (${readingsOf([autoId])})
    (select * from r where read_on < ${on} and id is distinct from ${but}::uuid order by miles desc limit 1)
    union all (select * from r where read_on > ${on} and id is distinct from ${but}::uuid order by miles limit 1)`.execute(
    db(),
  );
  for (const r of rows) {
    const before = r.readOn < on;
    if (before ? miles >= r.miles : miles <= r.miles) continue;
    throw invalid(
      `The odometer ${before ? 'already said' : 'said only'} ${mi(r.miles)}${before ? '' : ' later,'} on ${r.readOn}. If that one is wrong, ${
        r.source === 'work' ? 'correct that work in the History' : 'delete it under Mileage and reminders'
      }.`,
    );
  }
}
export async function saveReading(
  autoId: string,
  readOn: string,
  miles: number,
  source: 'hand' | 'home_assistant',
): Promise<void> {
  await db()
    .insertInto('autoReadings')
    .values({ autoId, readOn, miles, source })
    .onConflict((oc) => oc.columns(['autoId', 'readOn']).doUpdateSet({ miles, source }))
    .execute();
}

// ── Routine maintenance and its tasks ────────────────────────────────────────────────
/**
 * The routine a task is a turn of, with its car or its house held: that always before the task. Null for any other task.
 */
export const holdRoutineOf = (
  taskId: string,
): Promise<{ routineId: string; autoId: string | null; homeId: string | null } | null> =>
  elevate('system', async () => {
    const find = () =>
      db()
        .selectFrom('tasks as t')
        .innerJoin('routines as r', 'r.id', 't.routineId')
        .leftJoin('autos as a', (j) => j.onRef('a.id', '=', 'r.autoId').on('a.deletedAt', 'is', null))
        .leftJoin('purchases as p', (j) => j.onRef('p.id', '=', 'r.purchaseId').on('p.deletedAt', 'is', null))
        .select(['r.id as routineId', 'a.id as autoId', 'p.id as homeId'])
        .where('t.id', '=', taskId)
        .where(sql<boolean>`coalesce(a.id, p.id) is not null`)
        .executeTakeFirst();
    const row = await find();
    if (!row) return null;
    if (row.autoId) await holdCar(row.autoId);
    else await holdHome(row.homeId!);
    // The routine may have been deleted while this waited.
    return (await find()) ?? null;
  });
const SHARED =
  'Everyone who can see a car or a house sees its routine maintenance, so it can’t go in a category that hides its tasks.';
export async function assertShowsRoutines(categoryId: string): Promise<void> {
  const c = await db()
    .selectFrom('taskCategories')
    .select('visibility')
    .where('id', '=', categoryId)
    .executeTakeFirst();
  if (c?.visibility === 'owner') throw invalid(`${SHARED} Choose another.`);
}
/** Refuse to hide a category that a routine is in now, or to move its tasks to a hidden one. */
export const assertNoRoutines = (categoryId: string): Promise<void> =>
  elevate('system', async () => {
    const { rows } = await sql`select 1 from routines r join tasks t on t.id = ${turnOf('r.id')}
      where t.category_id = ${categoryId} limit 1`.execute(db());
    if (rows.length) throw conflict(`${SHARED} Move that maintenance to another category first.`);
  });
/**
 * Set where and when each open task of a car's routine maintenance is due, and from when it shows, from what the car has
 * gone. Hold the car first, and call this once, after all that it is worked out from has changed. The answer is the
 * car's routines as they are then, all of them, whoever may see them.
 */
export const dateRoutines = (autoId: string): Promise<CarRoutine[]> =>
  elevate('system', async () => {
    const [car] = await carsWithRoutines([autoId]);
    if (!car) return [];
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
    const r = (await carsWithRoutines([autoId]))[0]!.routines.find((x) => x.id === routineId)!;
    await db()
      .updateTable('tasks')
      // Its start follows from when it is due.
      .set({ startOn: null, chosenOn: dueOn, chosenFrom: r.last?.doneOn ?? r.sinceOn })
      .where('id', '=', r.taskId)
      .execute();
    await dateRoutines(autoId);
  });
const least = (miles: number | null): number | null => miles && Math.min(miles, 2_000_000);
/**
 * A routine's task was ticked in Tasks: write it in the car's history, whoever ticked it, with the mileage worked out
 * until someone says. The answer is that work.
 */
export const logTick = (ctx: Ctx, t: Task, autoId: string, on: string): Promise<string> =>
  elevate('system', async () => {
    const m = (await carsWithRoutines([autoId]))[0]?.mileage,
      known = !!m && !m.estimated && m.readOn === on;
    const { id: serviceId } = await db()
      .insertInto('autoServices')
      .values({
        autoId,
        doneOn: on,
        // Nothing at all may be known of a car whose maintenance goes by date.
        miles: least(m?.miles ?? t.dueMiles),
        milesGuessed: !known,
        byTick: true,
        memberId: ctx.memberId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('autoServiceRoutines')
      .values({
        autoId,
        serviceId,
        routineId: t.routineId,
        name: t.title,
        taskId: t.id,
      })
      .execute();
    await dateRoutines(autoId);
    return serviceId;
  });
/**
 * Work was logged for these routines: their tasks are done with it, and each starts over. Work from long ago, written
 * down to fill in the history, only moves what one counts from. The answer is how many tasks it finished. The person may
 * change the car, whoever's tasks they are. Call dateRoutines after it.
 */
export const finishRoutines = (ctx: Ctx, autoId: string, serviceId: string, ids: string[]): Promise<number> =>
  elevate('system', async () => {
    if (!ids.length) return 0;
    const recent = addDays(await today(), -30),
      routines = (await carsWithRoutines([autoId]))[0]!.routines.filter(
        (r) =>
          ids.includes(r.id) &&
          r.state !== 'done' &&
          r.last?.serviceId === serviceId &&
          (r.onceMiles !== null || r.last.doneOn >= recent),
      );
    for (const r of routines) {
      const t = await db()
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', r.taskId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await finishTask(ctx, t, r.last!.doneOn);
      await db()
        .updateTable('autoServiceRoutines')
        .set({ taskId: t.id })
        .where('serviceId', '=', serviceId)
        .where('routineId', '=', r.id)
        .execute();
    }
    return routines.length;
  });
/** Whether a done task is the last turn of its routine: nothing was done after it. */
export const isLastTurn = async (t: Pick<Task, 'id' | 'routineId' | 'completedAt'>): Promise<boolean> =>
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
/** The tasks this work finished that open again without it, but of the routines it keeps: none that was done since. */
const finishedBy = (serviceId: string, but: string[]): Promise<string[]> =>
  elevate('system', async () => {
    const lines = await db()
      .selectFrom('autoServiceRoutines as w')
      .leftJoin('tasks as t', (j) =>
        j.onRef('t.id', '=', 'w.taskId').on('t.deletedAt', 'is', null).on('t.completedAt', 'is not', null),
      )
      .select(['w.routineId', 't.id', 't.routineId as of', 't.completedAt'])
      .where('w.serviceId', '=', serviceId)
      .where('w.routineId', 'is not', null)
      .execute();
    const open: string[] = [];
    for (const { routineId, id, of, completedAt } of lines)
      if (id && of === routineId && !but.includes(of!) && (await isLastTurn({ id, routineId, completedAt })))
        open.push(id);
    return open;
  });
/** The next tasks of routines that go when this work is taken back from them, and that someone put something on. */
export const turnsLost = (serviceId: string, but: string[] = []): Promise<string[]> =>
  elevate('system', async () => {
    const lost: string[] = [];
    for (const id of await finishedBy(serviceId, but)) {
      const t = await db().selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
        next = await nextTurn(id);
      if (next && (await losesNext(t, next))) lost.push(next.id);
    }
    return lost;
  });
/**
 * Work was taken back from these routines, or all of its routines, before its rows go: a task it finished opens again,
 * unless it was done again since. Call dateRoutines after it.
 */
export async function undoRoutines(serviceId: string, but: string[] = []): Promise<void> {
  await elevate('system', async () => {
    for (const id of await finishedBy(serviceId, but)) await reopenTask(id);
  });
}
/**
 * A routine's done task is opened again in Tasks. What ticking it wrote in the history goes with it, but never what
 * someone filled in.
 */
export const untick = (t: Task, autoId: string): Promise<void> =>
  elevate('system', async () => {
    if (!(await isLastTurn(t))) throw invalid('This was done again since. The car’s page has its whole history.');
    const line = await db()
      .selectFrom('autoServiceRoutines')
      .select('serviceId')
      .where('taskId', '=', t.id)
      .executeTakeFirst();
    if (line) {
      const { rows } = await sql`select 1 from auto_services s where s.id = ${line.serviceId} and (not s.by_tick
        or exists (select 1 from document_links l join documents d on d.id = l.document_id
          where l.auto_service_id = s.id and d.deleted_at is null))`.execute(db());
      if (rows.length)
        throw invalid('What was done is written down in the car’s History. Delete it there, and this opens again.');
      await db().deleteFrom('autoServices').where('id', '=', line.serviceId).execute();
    }
    await reopenTask(t.id);
    await dateRoutines(autoId);
  });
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
    // An ordinary task from here on, which no car counts the miles of, and which doesn't come back.
    await db()
      .updateTable('tasks')
      .set({ routineId: null, repeatRule: null, repeatMiles: null, dueMiles: null, chosenOn: null, chosenFrom: null })
      .where('routineId', 'in', ids)
      .execute();
  });
/** Delete a routine and its open task. Its files stay in the folder of its car or its house. */
export async function deleteRoutine(routineId: string): Promise<void> {
  await dropRoutines([routineId]);
  await db().deleteFrom('routines').where('id', '=', routineId).execute();
}
/** Whether this is the task its routine is at. Without it the routine would go back to an older one, long done. */
export const isCurrentTurn = async (t: Pick<Task, 'id' | 'routineId'>): Promise<boolean> =>
  (await turnsOf([t.routineId!]))[0] === t.id;

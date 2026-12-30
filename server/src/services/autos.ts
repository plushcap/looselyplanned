import { createHash } from 'node:crypto';
import {
  addDays,
  byUrgency,
  daysBetween,
  jobDue,
  mi,
  mileageOn,
  type JobDue,
  type Mileage,
  type Reading,
} from '@lp/shared';
import { sql } from 'kysely';
import type { Ctx } from '../core/context.ts';
import { invalid } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { addTaskFirst } from './first-task.ts';
import { releaseWork, tellReady } from './planning.ts';

/** What a photo is called where it is shown: another photo has another name, and neither says where it is kept. */
export const photoVersion = (key: string | null): string | null =>
  key && createHash('sha256').update(key).digest('base64url').slice(0, 10);

/** What a job needs of one kind of part, and how many there are of it. */
export interface Need {
  kindId: string;
  kind: string;
  quantity: number;
  onHand: number;
}
export interface CarJob extends JobDue {
  id: string;
  autoId: string;
  name: string;
  everyMiles: number | null;
  everyMonths: number | null;
  onceMiles: number | null;
  sinceMiles: number;
  sinceOn: string;
  steps: string;
  notes: string;
  last: { serviceId: string; miles: number; doneOn: string } | null;
  needs: Need[];
}

/** The cars there are, or those named, each with its mileage today and its jobs, the most pressing first. */
export async function carsWithJobs(ids?: string[]) {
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
  // A year and a bit of readings says what a car is usually driven. Its newest counts however old it is.
  const { rows: readings } = await sql<Reading & { autoId: string }>`
    select r.auto_id, r.read_on, r.miles from auto_readings r
      where r.auto_id = any(${those}::uuid[]) and r.read_on >= ${addDays(now, -400)}
    union select n.auto_id, n.read_on, n.miles from unnest(${those}::uuid[]) c (id)
      cross join lateral (select * from auto_readings r where r.auto_id = c.id order by r.read_on desc limit 1) n`.execute(
    db(),
  );
  const jobs = await db().selectFrom('autoJobs').selectAll().where('autoId', 'in', those).orderBy('id').execute();
  const { rows: last } = await sql<{ jobId: string; serviceId: string; miles: number; doneOn: string }>`
    select distinct on (w.job_id) w.job_id, s.id as service_id, s.miles, s.done_on
      from auto_service_jobs w join auto_services s on s.id = w.service_id
      where w.auto_id = any(${those}::uuid[]) and w.job_id is not null order by w.job_id, s.done_on desc, s.miles desc, s.id desc`.execute(
    db(),
  );
  const needs = await db()
    .selectFrom('autoJobParts as l')
    .innerJoin('autoPartKinds as k', 'k.id', 'l.kindId')
    .select((eb) => [
      'l.jobId',
      'l.kindId',
      'k.name as kind',
      'l.quantity',
      eb
        .selectFrom('autoParts as p')
        .select((e) => e.fn.coalesce(e.fn.sum<number>('p.onHand'), sql<number>`0`).as('n'))
        .whereRef('p.kindId', '=', 'k.id')
        .as('onHand'),
    ])
    .where('l.autoId', 'in', those)
    .orderBy('l.id')
    .execute();
  return cars.map((c) => {
    const mileage: Mileage | null = mileageOn(
      readings.filter((r) => r.autoId === c.id),
      c.mileageSource === 'hand',
      now,
    );
    const car = { mileage, today: now, remindMiles: c.remindMiles, remindDays: c.remindDays };
    return {
      ...c,
      mileage,
      jobs: jobs
        .filter((j) => j.autoId === c.id)
        .map((j): CarJob => {
          const done = last.find((l) => l.jobId === j.id);
          const { householdId: _h, createdAt: _c, updatedAt: _u, createdBy: _b, ...rest } = j;
          return {
            ...rest,
            ...jobDue(rest, done ?? null, car),
            last: done ? { serviceId: done.serviceId, miles: done.miles, doneOn: done.doneOn } : null,
            needs: needs
              .filter((n) => n.jobId === j.id)
              .map(({ jobId: _j, onHand, ...n }) => ({ ...n, onHand: Number(onHand ?? 0) })),
          };
        })
        .toSorted(byUrgency),
    };
  });
}
export type Car = Awaited<ReturnType<typeof carsWithJobs>>[number];

/** Hold a car while its mileage or its shelf changes, so two that change it together are put in order. */
export const holdCar = async (autoId: string): Promise<void> => {
  await db().selectFrom('autos').select('id').where('id', '=', autoId).forNoKeyUpdate().execute();
};
/** An odometer only goes up: refuse a mileage that the ones before and after it say is wrong. */
export async function checkMiles(autoId: string, on: string, miles: number): Promise<void> {
  const near = (way: 'before' | 'after') =>
    db()
      .selectFrom('autoReadings')
      .select(['miles', 'readOn'])
      .where('autoId', '=', autoId)
      .where('readOn', way === 'before' ? '<' : '>', on)
      .orderBy('readOn', way === 'before' ? 'desc' : 'asc')
      .limit(1)
      .executeTakeFirst();
  const before = await near('before'),
    after = await near('after');
  if (before && miles < before.miles)
    throw invalid(
      `The odometer already said ${mi(before.miles)} on ${before.readOn}. If that one is wrong, delete it under Mileage and reminders.`,
    );
  if (after && miles > after.miles)
    throw invalid(
      `The odometer said only ${mi(after.miles)} later, on ${after.readOn}. If that one is wrong, delete it under Mileage and reminders.`,
    );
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
/** The mileage work was done at is a reading too, unless that day has a higher one. */
export async function readingFromWork(autoId: string, on: string, miles: number): Promise<void> {
  await checkMiles(autoId, on, miles);
  const there = await db()
    .selectFrom('autoReadings')
    .select('miles')
    .where('autoId', '=', autoId)
    .where('readOn', '=', on)
    .executeTakeFirst();
  if (!there || there.miles < miles) await saveReading(autoId, on, miles, 'hand');
}
/**
 * Work that is taken back takes the reading it made with it, unless that is all that is known of the car. Work that is
 * `corrected` makes another in its place.
 */
export async function forgetReadingOf(
  work: { autoId: string; doneOn: string; miles: number },
  corrected = false,
): Promise<void> {
  await sql`delete from auto_readings r where r.auto_id = ${work.autoId} and r.read_on = ${work.doneOn} and r.miles = ${work.miles}
    and r.source = 'hand' and (${corrected} or exists (select 1 from auto_readings o where o.auto_id = r.auto_id and o.id <> r.id))
    and not exists (select 1 from auto_services s where s.auto_id = r.auto_id and s.done_on = r.read_on and s.miles = r.miles)`.execute(
    db(),
  );
}

// ── The tasks jobs add ───────────────────────────────────────────────────────────────
/** The tasks the app itself added for these jobs. One a person made or repeats is theirs. */
const added = (jobIds: string[]) =>
  sql<boolean>`t.source_key like 'auto:%' and exists (select 1 from task_autos l where l.task_id = t.id and l.job_id = any(${jobIds}::uuid[]))`;
/** Done with the work: the tasks for these jobs are ticked, but one a person made repeat, which is theirs. The person may change the car, whoever's tasks they are. */
export async function finishTasks(ctx: Ctx, jobIds: string[]): Promise<number> {
  if (!jobIds.length) return 0;
  const { rows } = await elevate('system', () =>
    sql<{ id: string }>`update tasks t set completed_at = now(), completed_by = ${ctx.memberId}
      where t.completed_at is null and t.deleted_at is null and t.repeat_rule is null and ${added(jobIds)} returning t.id`.execute(
      db(),
    ),
  );
  for (const t of rows) await tellReady(ctx, { type: 'task', id: t.id });
  return rows.length;
}
/** Work taken back: a job that is due again may have a task again, though it had one for this turn. */
export const allowTasksAgain = (jobIds: string[]): Promise<void> =>
  elevate('system', async () => {
    if (jobIds.length)
      await sql`update tasks t set source_key = null where t.completed_at is not null and ${added(jobIds)}`.execute(
        db(),
      );
  });
/** The open tasks the app added for jobs that are being deleted go with them. */
export async function dropTasks(jobIds: string[]): Promise<void> {
  if (!jobIds.length) return;
  const { rows } = await elevate('system', () =>
    sql<{ id: string }>`update tasks t set deleted_at = now()
      where t.completed_at is null and t.deleted_at is null and t.repeat_rule is null and ${added(jobIds)} returning t.id`.execute(
      db(),
    ),
  );
  for (const t of rows) await releaseWork(t.id);
}
/** What is due, in words: "At 45,000 mi, or on 2027-01-05, whichever comes first." */
const dueText = (j: CarJob): string =>
  j.dueMiles !== null && j.dueOn
    ? `Due at ${mi(j.dueMiles)} or on ${j.dueOn}, whichever comes first.`
    : j.dueMiles !== null
      ? `Due at ${mi(j.dueMiles)}.`
      : `Due on ${j.dueOn}.`;
/**
 * A task for each job that is due or nearly, once for each turn of it. Run as the household, a car at a time.
 * `here` is who is still in the household.
 */
export async function addDueTasks(car: Car, here: ReadonlySet<string>, now: string): Promise<void> {
  if (!car.remind) return;
  const open = await db()
    .selectFrom('taskAutos as l')
    .innerJoin('tasks as t', 't.id', 'l.taskId')
    .select('l.jobId')
    .where('l.autoId', '=', car.id)
    .where('t.completedAt', 'is', null)
    .where('t.deletedAt', 'is', null)
    .execute();
  for (const j of car.jobs) {
    if (j.state !== 'late' && j.state !== 'soon') continue;
    // History written down later starts another turn, while the task for this one is still to do.
    if (open.some((t) => t.jobId === j.id)) continue;
    const taskId = await addTaskFirst({
      title: `${car.name}: ${j.name}`.slice(0, 200),
      notes: dueText(j),
      dueOn: j.aboutOn && daysBetween(now, j.aboutOn) > 0 ? j.aboutOn : now,
      assigneeId: [car.remindMemberId, car.createdBy].find((m) => m && here.has(m)) ?? null,
      createdBy: car.createdBy,
      sourceKey: `auto:${j.id}:${j.last?.serviceId ?? 'first'}`,
    });
    if (taskId) await db().insertInto('taskAutos').values({ taskId, autoId: car.id, jobId: j.id }).execute();
  }
}

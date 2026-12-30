import { createHash } from 'node:crypto';
import {
  byUrgency,
  daysBetween,
  LOOK_BACK,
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

/**
 * All that is known of cars' mileage: what was typed in or read, and what each work was done at. Work isn't copied to a
 * reading, so correcting or deleting it can't leave one behind, or take one that was typed.
 */
export const readingsOf = (autoIds: string[]) => sql<
  Reading & { id: string; autoId: string; source: string }
>`select id, auto_id, read_on, miles, source from auto_readings where auto_id = any(${autoIds}::uuid[])
  union all select id, auto_id, done_on, miles, 'work' from auto_services where auto_id = any(${autoIds}::uuid[])`;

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
  const { rows: readings } = await sql<Reading & { autoId: string }>`
    with r as (${readingsOf(those)}), newest as (select r.auto_id, max(r.read_on) as read_on from r group by r.auto_id)
    select r.auto_id, r.read_on, r.miles from r join newest n on n.auto_id = r.auto_id
      where r.read_on >= n.read_on - ${LOOK_BACK}::int`.execute(db());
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
/** Work taken back or moved: a job that is due again may have a task again, though it had one for this turn. */
export const allowTasksAgain = (jobIds: string[]): Promise<void> =>
  elevate('system', async () => {
    if (jobIds.length)
      await sql`update tasks t set source_key = 'auto:retired:' || t.id where t.completed_at is not null and ${added(jobIds)}`.execute(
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
export async function addDueTasks(autoId: string, here: ReadonlySet<string>, now: string): Promise<void> {
  // Held first, so work being logged now is either counted here or finds the task to tick.
  await holdCar(autoId);
  const [car] = await carsWithJobs([autoId]);
  if (!car?.remind) return;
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
      // Another rule, or another day to count from, is another turn.
      sourceKey: `auto:${j.id}:${j.last?.serviceId ?? 'first'}:${j.dueMiles ?? ''}:${j.dueOn ?? ''}`,
    });
    if (taskId) await db().insertInto('taskAutos').values({ taskId, autoId: car.id, jobId: j.id }).execute();
  }
}

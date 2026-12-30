import { z } from 'zod';
import { db } from '../db/db.ts';
import { invalid } from '../core/errors.ts';
import { id } from '../core/action.ts';
import type { Owner } from './folders.ts';

export const LINK_TYPES = ['project', 'trip', 'contact', 'person', 'purchase', 'auto'] as const;
export type LinkType = (typeof LINK_TYPES)[number];
export const linkRef = z.strictObject({ type: z.enum(LINK_TYPES), id });
export type LinkRef = z.infer<typeof linkRef>;
export const TASK_LINKS = {
  project: { table: 'taskProjects', column: 'projectId' },
  trip: { table: 'taskTrips', column: 'tripId' },
  contact: { table: 'taskContacts', column: 'contactId' },
  person: { table: 'taskPeople', column: 'memberId' },
  purchase: { table: 'taskPurchases', column: 'purchaseId' },
  auto: { table: 'taskAutos', column: 'autoId' },
} as const;
const TARGET = {
  project: 'projects',
  trip: 'trips',
  contact: 'contacts',
  person: 'members',
  purchase: 'purchases',
  auto: 'autos',
} as const;
/** What is part of a car: its routine maintenance, or work done on it. A file can be on one, and is kept in the car's folder. */
const CAR_PARTS = {
  auto_routine: { table: 'autoRoutines', called: 'routine maintenance' },
  auto_service: { table: 'autoServices', called: 'work' },
} as const;
type CarPart = keyof typeof CAR_PARTS;
/** What a file can be on: anything a task can, or a part of a car. */
export const OWNER_TYPES = [...LINK_TYPES, ...(Object.keys(CAR_PARTS) as CarPart[])] as const;
type CarPartRef = { type: CarPart; id: string };
export type ItemRef = LinkRef | CarPartRef;
export const isCarPart = (ref: ItemRef): ref is CarPartRef => ref.type in CAR_PARTS;
/** The car a routine or a service is on, when this person sees it. */
async function carOf(ref: CarPartRef): Promise<string> {
  const { table, called } = CAR_PARTS[ref.type];
  const row = await db()
    .selectFrom('autos as a')
    .select('a.id')
    .where('a.deletedAt', 'is', null)
    .where('a.id', '=', (eb) => eb.selectFrom(table).select('autoId').where('id', '=', ref.id))
    .executeTakeFirst();
  if (!row) throw invalid(`That ${called} isn't here any more.`);
  return row.id;
}

/** The item whose folder holds the files of another: a routine's, and those of work done, are in their car's. */
export const homeOf = async (ref: ItemRef): Promise<Owner> =>
  isCarPart(ref) ? { type: 'auto', id: await carOf(ref) } : ref;
/** The item whose own folder this is about: a part of a car has none. */
export const ownFolder = (ref: ItemRef): Owner | null => (isCarPart(ref) ? null : ref);

/** The target must be there, and theirs to see: row-level security answers for both. */
export async function assertVisible(ref: ItemRef): Promise<void> {
  if (isCarPart(ref)) {
    await carOf(ref);
    return;
  }
  const row = await db()
    .selectFrom(TARGET[ref.type])
    .select('id')
    .where('id', '=', ref.id)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!row) throw invalid(`That ${ref.type} isn't here any more.`);
}
/** Everyone named must be in the household now. */
export async function assertMembers(ids: (string | null | undefined)[]): Promise<void> {
  const asked = [...new Set(ids.filter((x) => !!x))] as string[];
  if (
    asked.length &&
    (await db().selectFrom('members').select('id').where('id', 'in', asked).where('deletedAt', 'is', null).execute())
      .length < asked.length
  )
    throw invalid('Choose someone in the household.');
}
export async function linkTask(taskId: string, ref: LinkRef): Promise<void> {
  await assertVisible(ref);
  const { table, column } = TASK_LINKS[ref.type];
  // One table per kind keeps real foreign keys; the pairs above are the only ones there are.
  await (
    db() as never as {
      insertInto: (t: string) => {
        values: (v: object) => {
          onConflict: (f: (oc: { doNothing: () => unknown }) => unknown) => { execute: () => Promise<unknown> };
        };
      };
    }
  )
    .insertInto(table)
    .values({ taskId, [column]: ref.id })
    .onConflict((oc) => oc.doNothing())
    .execute();
}
export async function unlinkTask(taskId: string, ref: LinkRef): Promise<void> {
  const { table, column } = TASK_LINKS[ref.type];
  await db()
    .deleteFrom(table)
    .where('taskId', '=', taskId)
    .where(column as never, '=', ref.id as never)
    .execute();
}
export interface Chip {
  type: ItemRef['type'];
  id: string;
  name: string;
  tint?: number;
  /** The car, of routine maintenance or work on one. */
  autoId?: string;
  /** Where a task is in this project, when it is in a milestone. */
  milestone?: { id: string; name: string } | null;
}
/** The chips of each task: only links whose other end this person may see. */
export async function chipsFor(taskIds: string[]): Promise<Map<string, Chip[]>> {
  const map = new Map<string, Chip[]>(taskIds.map((t) => [t, []]));
  if (!taskIds.length) return map;
  const [p, t, c, m, u, a] = await Promise.all([
    db()
      .selectFrom('taskProjects as l')
      .innerJoin('projects as x', 'x.id', 'l.projectId')
      .leftJoin('milestones as s', 's.id', 'l.milestoneId')
      .select(['l.taskId', 'x.id', 'x.name', 's.id as milestoneId', 's.name as milestoneName'])
      .where('x.deletedAt', 'is', null)
      .where('l.taskId', 'in', taskIds)
      .execute(),
    db()
      .selectFrom('taskTrips as l')
      .innerJoin('trips as x', 'x.id', 'l.tripId')
      .select(['l.taskId', 'x.id', 'x.name'])
      .where('x.deletedAt', 'is', null)
      .where('l.taskId', 'in', taskIds)
      .execute(),
    db()
      .selectFrom('taskContacts as l')
      .innerJoin('contacts as x', 'x.id', 'l.contactId')
      .select(['l.taskId', 'x.id', 'x.displayName as name'])
      .where('x.deletedAt', 'is', null)
      .where('l.taskId', 'in', taskIds)
      .execute(),
    db()
      .selectFrom('taskPeople as l')
      .innerJoin('members as x', 'x.id', 'l.memberId')
      .select(['l.taskId', 'x.id', 'x.name', 'x.tint'])
      .where('x.deletedAt', 'is', null)
      .where('l.taskId', 'in', taskIds)
      .execute(),
    db()
      .selectFrom('taskPurchases as l')
      .innerJoin('purchases as x', 'x.id', 'l.purchaseId')
      .select(['l.taskId', 'x.id', 'x.item as name'])
      .where('x.deletedAt', 'is', null)
      .where('l.taskId', 'in', taskIds)
      .execute(),
    db()
      .selectFrom('taskAutos as l')
      .innerJoin('autos as x', 'x.id', 'l.autoId')
      .select(['l.taskId', 'x.id', 'x.name'])
      .where('x.deletedAt', 'is', null)
      .where('l.taskId', 'in', taskIds)
      .execute(),
  ]);
  const add = (type: LinkType, rows: ({ taskId: string } & Omit<Chip, 'type'>)[]) =>
    rows.forEach(({ taskId, ...r }) => map.get(taskId)?.push({ type, ...r }));
  add(
    'project',
    p.map(({ milestoneId, milestoneName, ...r }) => ({
      ...r,
      milestone: milestoneId ? { id: milestoneId, name: milestoneName! } : null,
    })),
  );
  add('trip', t);
  add('contact', c);
  add('person', m);
  add('purchase', u);
  add('auto', a);
  return map;
}

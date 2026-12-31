import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../db/db.ts';
import { invalid } from '../core/errors.ts';
import { id } from '../core/action.ts';
import type { Owner } from './folders.ts';

export const LINK_TYPES = ['project', 'trip', 'contact', 'person', 'purchase', 'auto', 'room'] as const;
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
  room: { table: 'taskRooms', column: 'roomId' },
} as const;
const TARGET = {
  project: 'projects',
  trip: 'trips',
  contact: 'contacts',
  person: 'members',
  purchase: 'purchases',
  auto: 'autos',
} as const;
/**
 * What is part of a car or a house: a room, routine maintenance, or work done on a car. A file can be on one, and is kept
 * in the folder of the whole.
 */
const PARTS = {
  routine: { called: 'routine maintenance', of: 'select auto_id, purchase_id from routines' },
  auto_service: { called: 'work', of: 'select auto_id, null::uuid as purchase_id from auto_services' },
  room: { called: 'room', of: 'select null::uuid as auto_id, home_id as purchase_id from rooms' },
} as const;
type Part = keyof typeof PARTS;
/** What a file can be on: anything a task can, or another part of a car or a house. */
export const OWNER_TYPES = [...LINK_TYPES, 'routine', 'auto_service'] as const;
type PartRef = { type: Part; id: string };
type WholeRef = { type: Exclude<LinkType, 'room'>; id: string };
export type ItemRef = WholeRef | PartRef;
export const isPart = (ref: ItemRef): ref is PartRef => ref.type in PARTS;
/** The car or the house one is part of, when this person sees it. */
async function wholeOf(ref: PartRef): Promise<WholeRef> {
  const { called, of } = PARTS[ref.type];
  const { rows } = await sql<WholeRef>`with x as (${sql.raw(of)} where id = ${ref.id})
    select 'auto' as type, a.id from x join autos a on a.id = x.auto_id where a.deleted_at is null
    union all select 'purchase', p.id from x join purchases p on p.id = x.purchase_id where p.deleted_at is null`.execute(
    db(),
  );
  if (!rows[0]) throw invalid(`That ${called} isn't here any more.`);
  return rows[0];
}

/** The item whose folder holds the files of another: those of a part are in the folder of its car or its house. */
export const homeOf = async (ref: ItemRef): Promise<Owner> => (isPart(ref) ? wholeOf(ref) : ref);
/** The item whose own folder this is about: a part has none. */
export const ownFolder = (ref: ItemRef): Owner | null => (isPart(ref) ? null : ref);

export const isPrivateContact = async (contactId: string): Promise<boolean> =>
  (await db().selectFrom('contacts').select('visibility').where('id', '=', contactId).executeTakeFirst())
    ?.visibility === 'only_me';
/** Whether a link to this shows only to one person: a private contact's does, on whatever it is put. */
export const isPrivateLink = async (ref: { type: string; id: string }): Promise<boolean> =>
  ref.type === 'contact' && isPrivateContact(ref.id);

/** The target must be there, and theirs to see: row-level security answers for both. */
export async function assertVisible(ref: ItemRef): Promise<void> {
  if (isPart(ref)) {
    await wholeOf(ref);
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
  /** The house, of a room or its routine maintenance. */
  homeId?: string;
  /** Where a task is in this project, when it is in a milestone. */
  milestone?: { id: string; name: string } | null;
}
/** The chips of each task: only links whose other end this person may see. */
export async function chipsFor(taskIds: string[]): Promise<Map<string, Chip[]>> {
  const map = new Map<string, Chip[]>(taskIds.map((t) => [t, []]));
  if (!taskIds.length) return map;
  const [p, t, c, m, u, a, r] = await Promise.all([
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
    db()
      .selectFrom('taskRooms as l')
      .innerJoin('rooms as x', 'x.id', 'l.roomId')
      .select(['l.taskId', 'x.id', 'x.name', 'x.homeId'])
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
  add('room', r);
  return map;
}

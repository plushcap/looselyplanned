import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { db } from '../db/db.ts';
import { invalid } from '../core/errors.ts';
import { id } from '../core/action.ts';
import { turnOf } from './autos.ts';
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
/** How each kind of item is found from the rows that join it to something, and what it is called. Only those not deleted. */
const SHOWN = (): Record<ItemRef['type'], RawBuilder<unknown>> => ({
  project: sql`x.id, x.name, null::uuid, null::uuid from l join projects x on x.id = l.project_id where x.deleted_at is null`,
  trip: sql`x.id, x.name, null, null from l join trips x on x.id = l.trip_id where x.deleted_at is null`,
  purchase: sql`x.id, x.item, null, null from l join purchases x on x.id = l.purchase_id where x.deleted_at is null`,
  person: sql`x.id, x.name, null, null from l join members x on x.id = l.member_id where x.deleted_at is null`,
  contact: sql`x.id, x.display_name, null, null from l join contacts x on x.id = l.contact_id where x.deleted_at is null`,
  auto: sql`x.id, x.name, null, null from l join autos x on x.id = l.auto_id where x.deleted_at is null`,
  routine: sql`r.id, coalesce(x.name, h.item) || ' · ' || coalesce((select t.title from tasks t where t.id = ${turnOf('r.id')}), 'Routine maintenance'), x.id, h.id
    from l join routines r on r.id = l.routine_id left join autos x on x.id = r.auto_id left join purchases h on h.id = r.purchase_id
    where coalesce(x.id, h.id) is not null and coalesce(x.deleted_at, h.deleted_at) is null`,
  auto_service: sql`v.id, x.name || ' · ' || coalesce((select string_agg(w.name, ', ' order by w.id) from auto_service_routines w where w.service_id = v.id), nullif(v.other, ''), 'Work done'), x.id, null
    from l join auto_services v on v.id = l.auto_service_id join autos x on x.id = v.auto_id where x.deleted_at is null`,
  room: sql`r.id, h.item || ' · ' || r.name, null, h.id from l join rooms r on r.id = l.room_id join purchases h on h.id = r.home_id where h.deleted_at is null`,
});
/** The items each of these shows on that this person sees. `joins` has each one as `what`, and a column for each type. */
export async function shownOn(
  joins: RawBuilder<unknown>,
  ids: string[],
  types: readonly ItemRef['type'][],
): Promise<Map<string, Chip[]>> {
  const map = new Map<string, Chip[]>(ids.map((x) => [x, []]));
  if (!ids.length) return map;
  const shown = SHOWN();
  const { rows } = await sql<
    { what: string; autoId: string | null; homeId: string | null } & Omit<Chip, 'autoId' | 'homeId'>
  >`with l as materialized ${joins}, s (what, type, id, name, "autoId", "homeId") as (${sql.join(
    types.map((t) => sql`select l.what, ${sql.lit(t)}, ${shown[t]}`),
    sql` union all `,
  )}) select * from s order by type, name, id`.execute(db());
  for (const { what, autoId, homeId, ...chip } of rows)
    map.get(what)?.push({ ...chip, ...(autoId ? { autoId } : {}), ...(homeId ? { homeId } : {}) });
  return map;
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

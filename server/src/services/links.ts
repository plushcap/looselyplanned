import { ASSET_KINDS, type AssetKind } from '@lp/shared';
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { db } from '../db/db.ts';
import { invalid } from '../core/errors.ts';
import { id } from '../core/action.ts';
import { turnOf } from './maintenance.ts';
import type { Owner } from './folders.ts';

export const LINK_TYPES = ['project', 'trip', 'contact', 'person', 'purchase', ...ASSET_KINDS, 'room'] as const;
export type LinkType = (typeof LINK_TYPES)[number];
export const linkRef = z.strictObject({ type: z.enum(LINK_TYPES), id });
export type LinkRef = z.infer<typeof linkRef>;
export const TASK_LINKS = {
  project: { table: 'taskProjects', column: 'projectId' },
  trip: { table: 'taskTrips', column: 'tripId' },
  contact: { table: 'taskContacts', column: 'contactId' },
  person: { table: 'taskPeople', column: 'memberId' },
  purchase: { table: 'taskPurchases', column: 'purchaseId' },
  auto: { table: 'taskAssets', column: 'assetId' },
  house: { table: 'taskAssets', column: 'assetId' },
  stuff: { table: 'taskAssets', column: 'assetId' },
  room: { table: 'taskRooms', column: 'roomId' },
} as const;
const TARGET = {
  project: 'projects',
  trip: 'trips',
  contact: 'contacts',
  person: 'members',
  purchase: 'purchases',
  auto: 'assets',
  house: 'assets',
  stuff: 'assets',
  task: 'tasks',
} as const;
export const isAsset = (type: string): type is AssetKind => (ASSET_KINDS as readonly string[]).includes(type);
/**
 * What is part of a car, a house or other stuff: a room, routine maintenance, or a line of its history. A file can be on
 * one, and is kept in the folder of the whole.
 */
const PARTS = {
  routine: { called: 'routine maintenance', of: 'select asset_id from routines' },
  history: { called: 'line of the history', of: 'select asset_id from asset_history' },
  room: { called: 'room', of: 'select home_id as asset_id from rooms' },
} as const;
type Part = keyof typeof PARTS;
/** What a file can be on: anything a task can, a task, or another part of a car, a house or other stuff. */
export const OWNER_TYPES = [...LINK_TYPES, 'task', 'routine', 'history'] as const;
type PartRef = { type: Part; id: string };
type TaskRef = { type: 'task'; id: string };
type WholeRef = { type: Exclude<LinkType, 'room'>; id: string };
export type ItemRef = WholeRef | TaskRef | PartRef;
const isPart = (ref: ItemRef): ref is PartRef => ref.type in PARTS;
/** Whether it has a folder of its own. The files of anything else are in another's. */
export const hasFolder = (ref: ItemRef): ref is WholeRef => !isPart(ref) && ref.type !== 'task';
/** The car, house or other thing one is part of, when this person sees it. */
async function wholeOf(ref: PartRef): Promise<{ type: AssetKind; id: string }> {
  const { called, of } = PARTS[ref.type];
  const { rows } = await sql<{ type: AssetKind; id: string }>`select a.kind as type, a.id from assets a
    where a.id = (${sql.raw(of)} where id = ${ref.id}) and a.deleted_at is null`.execute(db());
  if (!rows[0]) throw invalid(`That ${called} isn't here any more.`);
  return rows[0];
}
/** What a task is for, of what this person sees: the first car, house or other thing, or the first project. */
async function taskIsFor(taskId: string): Promise<WholeRef | null> {
  const { rows } = await sql<WholeRef>`select type, id from (
      select a.kind as type, a.id, 1 as first from task_assets l join assets a on a.id = l.asset_id where l.task_id = ${taskId} and a.deleted_at is null
      union all select 'house', a.id, 2 from task_rooms l join rooms r on r.id = l.room_id join assets a on a.id = r.home_id
        where l.task_id = ${taskId} and a.deleted_at is null
      union all select 'project', p.id, 3 from task_projects l join projects p on p.id = l.project_id where l.task_id = ${taskId} and p.deleted_at is null
    ) x order by first, id limit 1`.execute(db());
  return rows[0] ?? null;
}

/**
 * The item whose folder holds the files of another: those of a part are in the folder of the whole, and those of a task
 * in the folder of what it is for. Null for a task that is for nothing with a folder.
 */
export const homeOf = async (ref: ItemRef): Promise<Owner | null> =>
  isPart(ref) ? wholeOf(ref) : hasFolder(ref) ? ref : taskIsFor(ref.id);
/** The item whose own folder this is about: a part or a task has none. */
export const ownFolder = (ref: ItemRef): Owner | null => (hasFolder(ref) ? ref : null);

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
    .$if(isAsset(ref.type), (q) => q.where('kind' as never, '=', ref.type as never))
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
  /** The car, house or other thing, of a part of one. */
  of?: { type: AssetKind; id: string };
  /** Where a task is in this project, when it is in a milestone. */
  milestone?: { id: string; name: string } | null;
}
/** How each kind of item is found from the rows that join it to something, and what it is called. Only those not deleted. */
const SHOWN = (): Record<ItemRef['type'], RawBuilder<unknown>> => ({
  project: sql`x.id, x.name, null::text, null::uuid from l join projects x on x.id = l.project_id where x.deleted_at is null`,
  trip: sql`x.id, x.name, null, null from l join trips x on x.id = l.trip_id where x.deleted_at is null`,
  purchase: sql`x.id, x.item, null, null from l join purchases x on x.id = l.purchase_id where x.deleted_at is null`,
  person: sql`x.id, x.name, null, null from l join members x on x.id = l.member_id where x.deleted_at is null`,
  contact: sql`x.id, x.display_name, null, null from l join contacts x on x.id = l.contact_id where x.deleted_at is null`,
  ...(Object.fromEntries(
    ASSET_KINDS.map((k) => [
      k,
      sql`x.id, x.name, null, null from l join assets x on x.id = l.asset_id where x.deleted_at is null and x.kind = ${sql.lit(k)}`,
    ]),
  ) as Record<AssetKind, RawBuilder<unknown>>),
  task: sql`x.id, x.title, null, null from l join tasks x on x.id = l.task_id where x.deleted_at is null`,
  routine: sql`r.id, x.name || ' · ' || coalesce((select t.title from tasks t where t.id = ${turnOf('r.id')}), 'Routine maintenance'), x.kind, x.id
    from l join routines r on r.id = l.routine_id join assets x on x.id = r.asset_id where x.deleted_at is null`,
  history: sql`v.id, x.name || ' · ' || coalesce((select string_agg(j.name, ', ' order by j.id) from asset_history_jobs j where j.history_id = v.id), nullif(v.other, ''), 'Work done'), x.kind, x.id
    from l join asset_history v on v.id = l.history_id join assets x on x.id = v.asset_id where x.deleted_at is null`,
  room: sql`r.id, h.name || ' · ' || r.name, h.kind, h.id from l join rooms r on r.id = l.room_id join assets h on h.id = r.home_id where h.deleted_at is null`,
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
    { what: string; ofType: AssetKind | null; ofId: string | null } & Omit<Chip, 'of'>
  >`with l as materialized ${joins}, s (what, type, id, name, "ofType", "ofId") as (${sql.join(
    types.map((t) => sql`select l.what, ${sql.lit(t)}, ${shown[t]}`),
    sql` union all `,
  )}) select * from s order by type, name, id`.execute(db());
  for (const { what, ofType, ofId, ...chip } of rows)
    map.get(what)?.push({ ...chip, ...(ofId ? { of: { type: ofType!, id: ofId } } : {}) });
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
      .selectFrom('taskAssets as l')
      .innerJoin('assets as x', 'x.id', 'l.assetId')
      .select(['l.taskId', 'x.id', 'x.name', 'x.kind'])
      .orderBy('x.id')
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
  for (const { taskId, kind, ...x } of a) map.get(taskId)?.push({ type: kind as AssetKind, ...x });
  add(
    'room',
    r.map(({ homeId, ...x }) => ({ ...x, of: { type: 'house', id: homeId } })),
  );
  return map;
}

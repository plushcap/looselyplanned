import { z } from 'zod';
import { db } from '../db/db.ts';
import { invalid } from '../core/errors.ts';
import { id } from '../core/action.ts';

export const LINK_TYPES = ['project', 'trip', 'contact', 'person', 'purchase'] as const;
export type LinkType = (typeof LINK_TYPES)[number];
export const linkRef = z.strictObject({ type: z.enum(LINK_TYPES), id });
export type LinkRef = z.infer<typeof linkRef>;
export const TASK_LINKS = {
  project: { table: 'taskProjects', column: 'projectId' },
  trip: { table: 'taskTrips', column: 'tripId' },
  contact: { table: 'taskContacts', column: 'contactId' },
  person: { table: 'taskPeople', column: 'memberId' },
  purchase: { table: 'taskPurchases', column: 'purchaseId' },
} as const;
const TARGET = {
  project: 'projects',
  trip: 'trips',
  contact: 'contacts',
  person: 'members',
  purchase: 'purchases',
} as const;

/** The target must be there, and theirs to see: row-level security answers for both. */
export async function assertVisible(ref: LinkRef): Promise<void> {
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
  type: LinkType;
  id: string;
  name: string;
  tint?: number;
  /** Where a task is in this project, when it is in a milestone. */
  milestone?: { id: string; name: string } | null;
}
/** The chips of each task: only links whose other end this person may see. */
export async function chipsFor(taskIds: string[]): Promise<Map<string, Chip[]>> {
  const map = new Map<string, Chip[]>(taskIds.map((t) => [t, []]));
  if (!taskIds.length) return map;
  const [p, t, c, m, u] = await Promise.all([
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
  return map;
}

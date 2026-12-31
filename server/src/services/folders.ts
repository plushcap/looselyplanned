import { sql } from 'kysely';
import { db, elevate, today } from '../db/db.ts';
import { drops, type Asks } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { invalid, notFound } from '../core/errors.ts';

/** The folder of a project, trip, contact, purchase or person, made when its first file arrives. */
export type Owner = { type: 'project' | 'trip' | 'contact' | 'purchase' | 'person' | 'health' | 'auto'; id: string };
export const FOLDER_COLUMN = {
  project: 'projectId',
  trip: 'tripId',
  contact: 'contactId',
  purchase: 'purchaseId',
  person: 'memberId',
  health: 'healthMemberId',
  auto: 'autoId',
} as const;
const ROOT = {
  project: 'projects',
  trip: 'trips',
  contact: 'contacts',
  purchase: 'purchases',
  person: 'family',
  health: 'health',
  auto: 'autos',
} as const;

async function folderName(o: Owner): Promise<string> {
  const now = await today(),
    { timeZone } = await db().selectFrom('households').select('timeZone').executeTakeFirstOrThrow();
  const day = (d: string | Date | null): string =>
    (d instanceof Date ? new Intl.DateTimeFormat('en-CA', { timeZone }).format(d) : (d ?? now)).replaceAll('-', '.');
  if (o.type === 'person' || o.type === 'health')
    return (await db().selectFrom('members').select('name').where('id', '=', o.id).executeTakeFirstOrThrow()).name;
  // Its name alone: a car is kept for years, and has no day of its own.
  if (o.type === 'auto')
    return (await db().selectFrom('autos').select('name').where('id', '=', o.id).executeTakeFirstOrThrow()).name;
  if (o.type === 'project') {
    const x = await db()
      .selectFrom('projects')
      .select(['name', 'startedOn'])
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();
    return `${day(x.startedOn)} ${x.name} Project`;
  }
  if (o.type === 'trip') {
    const x = await db()
      .selectFrom('trips')
      .select(['name', 'startDate', 'createdAt'])
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();
    return `${day(x.startDate ?? x.createdAt)} ${x.name} Trip`;
  }
  if (o.type === 'contact') {
    const x = await db()
      .selectFrom('contacts')
      .select(['displayName as name', 'createdAt'])
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();
    return `${day(x.createdAt)} ${x.name} Contact`;
  }
  const x = await db()
    .selectFrom('purchases')
    .select(['item', 'purchasedOn'])
    .where('id', '=', o.id)
    .executeTakeFirstOrThrow();
  return `${day(x.purchasedOn)} ${x.item} Purchase`;
}
export const findFolder = (o: Owner) =>
  db()
    .selectFrom('folders')
    .select(['id', 'name'])
    .where(FOLDER_COLUMN[o.type], '=', o.id)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
/** The caller has checked that this person sees the item. The folder itself may be one they can't change. */
export const ensureFolder = (o: Owner): Promise<string> =>
  elevate('system', async () => {
    const there = await findFolder(o);
    if (there) return there.id;
    const root = await db()
      .selectFrom('folders')
      .select('id')
      .where('root', '=', ROOT[o.type])
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('folders')
      .values({ parentId: root.id, name: await folderName(o), [FOLDER_COLUMN[o.type]]: o.id })
      .onConflict((oc) => oc.column(FOLDER_COLUMN[o.type]).doNothing())
      .execute();
    return (await findFolder(o))!.id;
  });
type ItemColumn = (typeof FOLDER_COLUMN)[Owner['type']];
/** Every folder of these items, the ones inside an item's own included: `id`, and `item`, whose it is. */
export const foldersOf = (column: ItemColumn, ids: string[]) =>
  sql<{ id: string; item: string | null }>`(with recursive f as (
      select id, ${sql.ref(column)} as item from folders where ${sql.ref(column)} = any(${ids}::uuid[]) and deleted_at is null
      union all select c.id, f.item from folders c join f on c.parent_id = f.id where c.deleted_at is null
    ) select id, item from f)`;
/** A folder and every one inside it. */
export const foldersIn = (folderId: string) =>
  sql<{ id: string }>`with recursive f as (select id from folders where id = ${folderId} and deleted_at is null
      union all select c.id from folders c join f on c.parent_id = f.id where c.deleted_at is null) select id from f`;
/**
 * One change to the folders at a time: two together could put each inside the other, or something in one just deleted.
 * Taken before looking at any, since what was seen before may have changed.
 */
export const lockFolders = () => sql`select pg_advisory_xact_lock(hashtext('lp-folders'))`.execute(db());
/** Putting a file in a folder: many at a time, but not while the folders change. */
export const holdFolders = () => sql`select pg_advisory_xact_lock_shared(hashtext('lp-folders'))`.execute(db());
/** Renaming an item, or changing its date, renames its folder. */
export const renameFolder = (o: Owner): Promise<void> =>
  elevate('system', async () => {
    await db()
      .updateTable('folders')
      .set({ name: await folderName(o) })
      .where(FOLDER_COLUMN[o.type], '=', o.id)
      .execute();
  });
/** The column of document_links that names each kind of item a file can be linked to. */
export const DOCUMENT_LINK_COLUMN = {
  project: 'projectId',
  trip: 'tripId',
  purchase: 'purchaseId',
  person: 'memberId',
  auto: 'autoId',
  routine: 'routineId',
  auto_service: 'autoServiceId',
  room: 'roomId',
} as const;
/**
 * When an item goes, its files go with it, or stay in a folder of their own. 'delete' takes only
 * files this person could delete one by one: someone else's private file stays, and so does its folder,
 * and so does a file linked to another item, which still shows there. What an agent was allowed takes only the files that
 * its request named.
 */
export async function settleFiles(ctx: Ctx, o: Owner, files: 'keep' | 'delete'): Promise<void> {
  await lockFolders();
  await elevate('system', async () => {
    // Its links go with it, those to files this person can't see included.
    if (o.type in DOCUMENT_LINK_COLUMN)
      await db()
        .deleteFrom('documentLinks')
        .where(DOCUMENT_LINK_COLUMN[o.type as keyof typeof DOCUMENT_LINK_COLUMN], '=', o.id)
        .execute();
    if (o.type === 'auto')
      await sql`delete from document_links l where l.routine_id in (select id from routines where auto_id = ${o.id})
        or l.auto_service_id in (select id from auto_services where auto_id = ${o.id})`.execute(db());
    if (o.type === 'purchase')
      await sql`delete from document_links l where l.routine_id in (select id from routines where purchase_id = ${o.id})
        or l.room_id in (select id from rooms where home_id = ${o.id})`.execute(db());
  });
  const { inside, linkedElsewhere } = await filesIn(o);
  if (!inside.length) return;
  const now = new Date();
  if (files === 'delete') {
    const named = ctx.approved && (ctx.approved.goes?.gone ?? []),
      go = (await filesToGo(inside, linkedElsewhere)).filter((id) => !named || named.includes(id));
    if (go.length) await db().updateTable('documents').set({ deletedAt: now }).where('id', 'in', go).execute();
  }
  await elevate('system', async () => {
    // The innermost empty folders first, then the ones that leaves empty.
    if (files === 'delete')
      while (
        (
          await sql`update folders f set deleted_at = ${now} where id = any(${inside}::uuid[]) and deleted_at is null
      and not exists (select 1 from documents d where d.folder_id = f.id and d.deleted_at is null) and not exists (select 1 from folders c where c.parent_id = f.id and c.deleted_at is null)`.execute(
            db(),
          )
        ).numAffectedRows
      );
    // Without its contact a private folder would look like anyone's.
    const contact =
      o.type === 'contact'
        ? await db().selectFrom('contacts').select(['ownerId', 'visibility']).where('id', '=', o.id).executeTakeFirst()
        : undefined;
    await db()
      .updateTable('folders')
      .set({
        [FOLDER_COLUMN[o.type]]: null,
        ...(contact?.visibility === 'only_me' ? { privateTo: contact.ownerId } : {}),
      })
      .where(FOLDER_COLUMN[o.type], '=', o.id)
      .execute();
  });
}
/** That a folder is an item's own. */
const isItems = sql`num_nonnulls(${sql.join(Object.values(FOLDER_COLUMN).map((c) => sql.ref(c)))}) > 0`;
/** Where a folder is, seen whole: the section it is in, and the item whose folder it is or is inside. */
export const placeOf = (folderId: string) =>
  elevate('system', async () => {
    const { rows } = await sql<{ section: string | null; inItem: boolean }>`with recursive up as (
        select * from folders where id = ${folderId} union all select p.* from folders p join up on p.id = up.parent_id)
      select max(root) as section, bool_or(${isItems}) as "inItem" from up`.execute(db());
    return rows[0]!;
  });
/** What a folder holds, all the way down, seen whole: what this person can't see counts too. */
export const contentsOf = (folderId: string) =>
  elevate('system', async () => {
    const { rows } = await sql<{
      levels: number;
      items: boolean;
      makers: (string | null)[];
      owners: (string | null)[];
      files: string[];
      folders: string[];
    }>`
      with recursive f as (select folders.*, 1 as level from folders where id = ${folderId}
        union all select c.*, f.level + 1 from folders c join f on c.parent_id = f.id where c.deleted_at is null),
      d as (select id, created_by from documents where folder_id in (select id from f) and deleted_at is null)
      select (select max(level) from f) as levels,
        exists (select 1 from f where ${isItems}) as items,
        array(select created_by from f union select created_by from d) as makers,
        array(select distinct created_by from d) as owners,
        array(select id from d) as files,
        array(select id from f) as folders`.execute(db());
    return rows[0]!;
  });
/** The files in these folders that go with their item: what a request names, and what is deleted. */
const filesToGo = async (inside: string[], linkedElsewhere: string[]): Promise<string[]> =>
  (
    await db()
      .selectFrom('documents')
      .select('id')
      .where('folderId', 'in', inside)
      .where('deletedAt', 'is', null)
      .$if(linkedElsewhere.length > 0, (q) => q.where('id', 'not in', linkedElsewhere))
      .execute()
  ).map((d) => d.id);
/** For an agent that asks to delete an item with its files: each file that would go, of those its person sees. */
export const dropsFiles =
  (type: Owner['type']) =>
  async (ctx: Ctx, i: { id: string; files: 'keep' | 'delete' }): Promise<Asks | null> => {
    if (i.files === 'keep') return null;
    // Nothing more goes in until this is done.
    if (ctx.approved) await lockFolders();
    const { inside, linkedElsewhere } = await filesIn({ type, id: i.id });
    const go = inside.length ? await filesToGo(inside, linkedElsewhere) : [];
    return go.length ? drops('Deletes the files in its folder too.', go) : null;
  };
/** The folders of an item, and the files in them that something else has too, so they stay. */
const filesIn = (o: Owner) =>
  elevate('system', async () => {
    const folders = (
      await db()
        .selectFrom(foldersOf(FOLDER_COLUMN[o.type], [o.id]).as<'f'>('f'))
        .select('f.id')
        .execute()
    ).map((r) => r.id);
    const linked = folders.length
      ? (
          await sql<{
            id: string;
          }>`select d.id from documents d where d.folder_id = any(${folders}::uuid[]) and d.deleted_at is null and (
        exists (select 1 from document_links l
          left join projects p on p.id = l.project_id left join trips t on t.id = l.trip_id
          left join routines j on j.id = l.routine_id left join auto_services v on v.id = l.auto_service_id
          left join rooms r on r.id = l.room_id left join members m on m.id = l.member_id
          left join purchases u on u.id = coalesce(l.purchase_id, j.purchase_id, r.home_id)
          left join autos a on a.id = coalesce(l.auto_id, j.auto_id, v.auto_id)
          where l.document_id = d.id and coalesce(p.deleted_at, t.deleted_at, u.deleted_at, m.deleted_at, a.deleted_at) is null
            and coalesce(p.id, t.id, u.id, m.id, a.id) is distinct from ${o.id})
        or exists (select 1 from contact_documents x join contacts c on c.id = x.contact_id
          where x.document_id = d.id and c.deleted_at is null and x.contact_id is distinct from ${o.type === 'contact' ? o.id : null}::uuid))`.execute(
            db(),
          )
        ).rows.map((r) => r.id)
      : [];
    return { inside: folders, linkedElsewhere: linked };
  });
/** The person whose Health folder holds this folder, itself or through one it is in. */
export const healthPersonOf = (id: string | null): Promise<string | null> =>
  !id
    ? Promise.resolve(null)
    : elevate(
        'system',
        async () =>
          (
            await sql<{
              person: string | null;
            }>`with recursive up as (select id, parent_id, health_member_id from folders where id = ${id} and deleted_at is null
  union all select p.id, p.parent_id, p.health_member_id from folders p join up on p.id = up.parent_id where p.deleted_at is null)
  select (select health_member_id from up where health_member_id is not null limit 1) as person`.execute(db())
          ).rows[0]?.person ?? null,
      );
/** Whether a folder is one person's alone, itself or through one it is in. */
export const isPrivateFolder = (id: string | null): Promise<boolean> =>
  !id
    ? Promise.resolve(false)
    : elevate(
        'system',
        async () =>
          (
            await sql<{
              yes: boolean;
            }>`with recursive up as (select * from folders where id = ${id} union all select p.* from folders p join up on p.id = up.parent_id)
  select exists (select 1 from up left join contacts c on c.id = up.contact_id where up.private_to is not null or c.visibility = 'only_me') as yes`.execute(
              db(),
            )
          ).rows[0]!.yes,
      );
/** Folders go so deep and no deeper: who may see one is worked out from those above it, one by one. */
const DEEPEST = 20;
export async function assertRoomBelow(folderId: string, levels = 1): Promise<void> {
  const { rows } = await elevate('system', () =>
    sql<{ depth: number }>`with recursive above as (
        select parent_id, 1 as depth from folders where id = ${folderId}
        union all select f.parent_id, a.depth + 1 from folders f join above a on f.id = a.parent_id where a.depth < ${DEEPEST}
      ) select max(depth) as depth from above`.execute(db()),
  );
  if (rows[0]!.depth + levels > DEEPEST) throw invalid('Folders can only go so deep. Add this one higher up.');
}
export const getDocument = async (did: string) =>
  (await db()
    .selectFrom('documents')
    .selectAll()
    .where('id', '=', did)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('document');
  })();
/** Whether a file is one person's alone: marked so, or in the folder of a private contact. */
export async function isPrivateFile(did: string): Promise<boolean> {
  // One that was deleted is still on what it was put on. A health file's record says who sees it.
  const d = await db()
    .selectFrom('documents as d')
    .leftJoin('healthDocuments as h', 'h.id', 'd.healthDocumentId')
    .select((eb) => [eb.fn.coalesce('h.visibility', 'd.visibility').as('visibility'), 'd.folderId'])
    .where('d.id', '=', did)
    .executeTakeFirst();
  return !!d && (d.visibility === 'only_me' || (await isPrivateFolder(d.folderId)));
}

import { randomUUID } from 'node:crypto';
import { FILE_KINDS, ID_TYPES, addMonths, daysBetween, type IdType } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { recentlyReauthenticated } from '../auth/service.ts';
import {
  action,
  asksPerson,
  asksToShare,
  nobodyToAsk,
  byId,
  date,
  drops,
  given,
  id,
  like,
  name,
  page,
  text,
} from '../core/action.ts';
import { isAdult, requireWriteScope, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { conflict, forbidden, invalid, notFound, reauthRequired } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { turnOf } from '../services/autos.ts';
import { audit } from '../services/audit.ts';
import { load, prepareUpload, store, type Upload } from '../services/files.ts';
import {
  DOCUMENT_LINK_COLUMN,
  FOLDER_COLUMN,
  ensureFolder,
  findFolder,
  assertRoomBelow,
  contentsOf,
  foldersIn,
  holdFolders,
  healthPersonOf,
  getDocument,
  isPrivateFile,
  isPrivateFolder,
  lockFolders,
  placeOf,
  renameFolder,
} from '../services/folders.ts';
import {
  OWNER_TYPES,
  assertVisible,
  homeOf,
  isPart,
  isPrivateContact,
  isPrivateLink,
  linkTask,
  ownFolder,
  type Chip,
} from '../services/links.ts';
import { notify } from '../services/notify.ts';
import { adultsWhoSee, whoSeesHidden } from '../services/readers.ts';
import { changeable as changeableContact } from './contacts.ts';
import {
  addHealthDocument,
  refileHealthFile,
  isHidden,
  isWider,
  refuseCardPhoto,
  requireHealthChange,
  softDelete,
} from './health.ts';
import { allTasksOf } from './plans.ts';
import { insertTask, mayHaveTask, takeTasks } from './tasks.ts';

const owner = z.strictObject({ type: z.enum(OWNER_TYPES), id });
const visibility = z.enum(['everyone', 'adults', 'only_me']);
const getFolder = async (fid: string) =>
  (await db()
    .selectFrom('folders')
    .selectAll()
    .where('id', '=', fid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('folder');
  })();
/** What was done with an ID, for the security log. The Owner reads that, so of one that is only its person's it says no more. */
const auditId = (
  event: string,
  ctx: Ctx,
  d: { id: string; visibility: string },
  detail: Record<string, unknown> = {},
): Promise<void> => audit(event, ctx, d.visibility === 'only_me' ? {} : { identityDocumentId: d.id, ...detail });
/** The task to renew an ID, linked to its holder. It names the ID, so it is no more open than the ID is. */
async function renewalTask(
  d: {
    id: string;
    memberId: string;
    type: string;
    visibility: string;
    expiresOn: unknown;
    remindMonthsBefore: number | null;
  },
  assigneeId: string,
): Promise<string> {
  const holder = await getMember(d.memberId);
  const dueOn = d.expiresOn ? addMonths(d.expiresOn as string, -(d.remindMonthsBefore ?? 2)) : null;
  const taskId = await insertTask(
    { title: `Renew ${holder.name}’s ${ID_TYPES[d.type as IdType].toLowerCase()}`, assigneeId, dueOn },
    { private: isHidden(d.visibility), identityDocumentId: d.id },
  );
  await linkTask(taskId, { type: 'person', id: holder.id });
  await db().updateTable('identityDocuments').set({ renewalTaskId: taskId }).where('id', '=', d.id).execute();
  return taskId;
}
/** An ID now seen by fewer people takes its notices and its tasks from whoever no longer sees it; when nobody has the task
 * then, the writer gets one. */
async function hideWhatNamesIt(ctx: Ctx, d: Parameters<typeof renewalTask>[0]): Promise<void> {
  if (!isHidden(d.visibility)) return;
  const none = await elevate('system', async () => {
    const sees = await whoSeesHidden('family', d);
    await db()
      .deleteFrom('notifications')
      .where('sourceKey', 'like', `id:${d.id}:%`)
      .where('memberId', 'not in', sees)
      .execute();
    const { lost, kept } = await takeTasks(ctx, { identityDocumentId: d.id }, d.memberId, sees);
    if (lost) await db().updateTable('identityDocuments').set({ renewalTaskId: kept }).where('id', '=', d.id).execute();
    return lost && !kept;
  });
  if (none && mayHaveTask(ctx)) await renewalTask(d, ctx.memberId);
}
type Doc = Awaited<ReturnType<typeof getDocument>>;
/** An ID scan is changed on its ID, and an agent changes a health file in Health. */
function mayChange(ctx: Ctx, d: Doc): void {
  if (d.kind === 'id') throw forbidden('Change an ID scan from the ID it belongs to.');
  if (d.healthDocumentId && ctx.agent) throw forbidden('An agent changes health files with health.update_document.');
}
/** Only whoever added a file keeps it from others. */
function mayHide(ctx: Ctx, d: Doc, visibility: string | undefined): void {
  if (visibility === 'only_me' && d.createdBy !== ctx.memberId)
    throw forbidden('Only the person who added this file can make it private.');
}
const isAutomatic = (f: Record<string, unknown>): boolean =>
  !!f['root'] || Object.values(FOLDER_COLUMN).some((c) => f[c]);

const ONE_PLACE = 'Choose a folder or an item, not both.';
/** In a private contact's folder, or added for one. */
const isPrivatePlace = async (folderId: string | undefined, of: z.infer<typeof owner> | undefined): Promise<boolean> =>
  (await isPrivateFolder(folderId ?? null)) || (!!of && (await isPrivateLink(of)));
/** Files as the lists show them. ID scans show only on their ID. */
const fileLines = () =>
  db()
    .selectFrom('documents as d')
    .leftJoin('members as m', 'm.id', 'd.createdBy')
    // A health file's record says who sees it.
    .leftJoin('healthDocuments as h', 'h.id', 'd.healthDocumentId')
    .select((eb) => [
      'd.id',
      'd.name',
      'd.kind',
      'd.mime',
      'd.sizeBytes',
      'd.expiresOn',
      eb.fn.coalesce('h.visibility', 'd.visibility').as('visibility'),
      'd.folderId',
      'd.createdAt',
      'm.name as addedBy',
    ])
    .where('d.deletedAt', 'is', null)
    .where('d.identityDocumentId', 'is', null);
/** Where else each file shows: the items it is linked to that this person sees. */
export async function linksOf(documentIds: string[]): Promise<Map<string, Chip[]>> {
  const map = new Map<string, Chip[]>(documentIds.map((d) => [d, []]));
  if (!documentIds.length) return map;
  const ids = sql`any(${documentIds}::uuid[])`;
  const { rows } = await sql<
    { documentId: string; autoId: string | null; homeId: string | null } & Omit<Chip, 'autoId' | 'homeId'>
  >`
    select l.document_id as "documentId", 'project' as type, x.id, x.name, null::uuid as "autoId", null::uuid as "homeId" from document_links l join projects x on x.id = l.project_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'trip', x.id, x.name, null, null from document_links l join trips x on x.id = l.trip_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'purchase', x.id, x.item, null, null from document_links l join purchases x on x.id = l.purchase_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'person', x.id, x.name, null, null from document_links l join members x on x.id = l.member_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'contact', x.id, x.display_name, null, null from contact_documents l join contacts x on x.id = l.contact_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'auto', x.id, x.name, null, null from document_links l join autos x on x.id = l.auto_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'routine', r.id, coalesce(x.name, h.item) || ' · ' || coalesce((select t.title from tasks t where t.id = ${turnOf('r.id')}), 'Routine maintenance'), x.id, h.id
      from document_links l join routines r on r.id = l.routine_id left join autos x on x.id = r.auto_id left join purchases h on h.id = r.purchase_id
      where coalesce(x.id, h.id) is not null and coalesce(x.deleted_at, h.deleted_at) is null and l.document_id = ${ids}
    union all select l.document_id, 'auto_service', v.id, x.name || ' · ' || coalesce((select string_agg(w.name, ', ' order by w.id) from auto_service_routines w where w.service_id = v.id), nullif(v.other, ''), 'Work done'), x.id, null
      from document_links l join auto_services v on v.id = l.auto_service_id join autos x on x.id = v.auto_id where x.deleted_at is null and l.document_id = ${ids}
    union all select l.document_id, 'room', r.id, h.item || ' · ' || r.name, null, h.id from document_links l join rooms r on r.id = l.room_id join purchases h on h.id = r.home_id where h.deleted_at is null and l.document_id = ${ids}
    order by 2, 4`.execute(db());
  for (const { documentId, autoId, homeId, ...chip } of rows)
    map.get(documentId)?.push({ ...chip, ...(autoId ? { autoId } : {}), ...(homeId ? { homeId } : {}) });
  return map;
}
const withLinks = async <T extends { id: string }>(files: T[]): Promise<(T & { links: Chip[] })[]> => {
  const links = await linksOf(files.map((f) => f.id));
  return files.map((f) => ({ ...f, links: links.get(f.id) ?? [] }));
};
/** A file a person may link to an item: one of their Documents, never an ID scan or a health file. */
async function linkable(ctx: Ctx, did: string, to: z.infer<typeof owner>) {
  const d = await getDocument(did);
  if (d.kind === 'id') throw invalid('An ID scan stays with its ID.');
  if (d.healthDocumentId) throw invalid('Link a health file to health records, on its Healthcare page.');
  await seesFilesOf(ctx, to);
  if (to.type === 'contact') await changeableContact(ctx, to.id);
  return d;
}
/** A folder in a person's Health folder is changed only by whoever may change that person's health records. */
const healthFolderChange = async (ctx: Ctx, folderId: string | null): Promise<void> => {
  const person = await healthPersonOf(folderId);
  if (person) await requireHealthChange(ctx, person);
};
type ForItem = z.infer<typeof owner>;
/** Before anything is added for an item, or shown of it: an agent never reaches a person's own family files. */
async function seesFilesOf(ctx: Ctx, of: ForItem): Promise<void> {
  if (ctx.agent && of.type === 'person') throw forbidden('Agents can never add or open a person’s own family files.');
  await assertVisible(of);
}
async function addsTo(ctx: Ctx, of: ForItem): Promise<void> {
  await seesFilesOf(ctx, of);
  // Another person's family papers are for whoever has everyone's.
  if (of.type === 'person' && ctx.access.documents !== 'all' && of.id !== ctx.memberId) throw forbidden();
}
/** The files of an item, by the folders they are in and the links that show them there. A part of a car or a house has only links. */
async function filesOf(of: ForItem) {
  const own = ownFolder(of),
    folder = (own && (await findFolder(own))) ?? null;
  const inside = folder ? (await foldersIn(folder.id).execute(db())).rows.map((r) => r.id) : [];
  const linked = (
    of.type === 'contact'
      ? await db().selectFrom('contactDocuments').select('documentId').where('contactId', '=', of.id).execute()
      : await db()
          .selectFrom('documentLinks')
          .select('documentId')
          .where(DOCUMENT_LINK_COLUMN[of.type], '=', of.id)
          .execute()
  ).map((r) => r.documentId);
  /** In its folder, or one inside it. */
  const kept = sql<boolean>`coalesce(d.folder_id = any(${inside}::uuid[]), false)`;
  // Bare, so the indexes serve it: without them every file of the library is read, and who sees each worked out.
  const shown = sql<boolean>`(d.folder_id = any(${inside}::uuid[]) or d.id = any(${linked}::uuid[]))`;
  return { folder, inside, kept, shown };
}
type Line = { id: string; folderId: string | null; kept: boolean; links: Chip[] };
/** Files as an item's page shows them: one linked here from elsewhere says where it lives. */
async function onItem<T extends Line>(files: T[], of: ForItem | undefined) {
  const homes = new Map(
    (
      await db()
        .selectFrom('folders')
        .select(['id', 'name'])
        .where('deletedAt', 'is', null)
        .where('id', 'in', [...new Set(files.map((f) => f.folderId).filter((x) => !!x)), sql<string>`null`])
        .execute()
    ).map((f) => [f.id, f.name]),
  );
  return files.map(({ kept, ...f }) => ({
    ...f,
    linked: !!of && !kept,
    home: f.folderId && homes.has(f.folderId) ? { id: f.folderId, name: homes.get(f.folderId)! } : null,
    links: f.links.filter((l) => !(l.type === of?.type && l.id === of.id)),
  }));
}
/** What putting a file in a folder comes to. A section of the app holds folders, never a file. */
async function destination(folderId: string | null) {
  await holdFolders();
  if (folderId && (await getFolder(folderId)).root)
    throw invalid('Open an item, or one of your own folders, to add a file there.');
  return { folderId, healthPerson: await healthPersonOf(folderId), isPrivate: await isPrivateFolder(folderId) };
}
type Destination = Awaited<ReturnType<typeof destination>>;
/** Whether a file may go there. Asked before a person is, too, so nobody approves what is then refused. */
function mayMove(ctx: Ctx, d: Doc, to: Destination): void {
  mayChange(ctx, d);
  if (d.healthDocumentId) {
    if (!to.folderId) throw invalid('A health file stays in its person’s Health folder.');
    return;
  }
  if (to.healthPerson) throw invalid('Upload a health file to a Health folder, or add it from Healthcare.');
  if (to.isPrivate && d.createdBy !== ctx.memberId)
    throw forbidden('Only the person who added this file can move it to a private folder.');
}
/** Put a file in another folder, or in none. Every way of moving one comes through here. */
async function moveDocument(ctx: Ctx, d: Doc, to: Destination): Promise<void> {
  mayMove(ctx, d, to);
  if (d.healthDocumentId) return refileHealthFile(d.healthDocumentId, { folderId: to.folderId! });
  await db().updateTable('documents').set({ folderId: to.folderId }).where('id', '=', d.id).execute();
}
/** Folders next to each other: the ones people made in their order, then the ones the app keeps. */
type Beside = { id: string; name: string; root: string | null; position: number | null } & Record<string, unknown>;
const SECTIONS = ['projects', 'purchases', 'trips', 'contacts', 'autos', 'family', 'health'];
/** A section, then what is known by its name alone, then the items whose folders start with their day. */
const rankOf = (f: Beside): number =>
  f.root ? 1 : f['memberId'] || f['healthMemberId'] || f['autoId'] ? 2 : isAutomatic(f) ? 3 : 0;
const inOrder = (a: Beside, b: Beside): number => {
  const rank = rankOf(a);
  return (
    rank - rankOf(b) ||
    SECTIONS.indexOf(a.root ?? '') - SECTIONS.indexOf(b.root ?? '') ||
    (a.position ?? Infinity) - (b.position ?? Infinity) ||
    // The newest first.
    (rank === 3 ? -1 : 1) * a.name.localeCompare(b.name, 'en', { numeric: true }) ||
    (a.id < b.id ? -1 : 1)
  );
};

/** What moving a folder comes to, refused where it can't be. Asked before a person is, too. */
async function folderMove(ctx: Ctx, i: { id: string; parentId: string | null; before?: string | null | undefined }) {
  await lockFolders();
  const folder = await getFolder(i.id),
    parent = i.parentId ? await getFolder(i.parentId) : null;
  if (folder.root) throw invalid('This is a section of the app, so it stays where it is.');
  if (ctx.access.documents !== 'all' && folder.createdBy !== ctx.memberId) throw forbidden();
  const held = await contentsOf(i.id),
    was = await isPrivateFolder(i.id),
    // Private itself, it stays so wherever it goes.
    itself = !!folder.privateTo || (!!folder.contactId && (await isPrivateContact(folder.contactId))),
    now = itself || (i.parentId === folder.parentId ? was : await isPrivateFolder(i.parentId));
  if (i.parentId !== folder.parentId) {
    const { rows } = await sql`select 1 where ${i.parentId}::uuid in (${foldersIn(i.id)})`.execute(db());
    if (rows.length) throw invalid('A folder can’t go inside itself.');
    if (parent) await assertRoomBelow(parent.id, held.levels);
    const from = await placeOf(i.id),
      to = parent ? await placeOf(parent.id) : { section: null, inItem: false };
    if (held.items && (to.section !== from.section || to.inItem))
      throw invalid('An item’s folder stays in its section, and outside other items’ folders.');
    const person = await healthPersonOf(i.id);
    if (person !== (await healthPersonOf(i.parentId)) || (to.section === 'health') !== (from.section === 'health'))
      throw invalid('What is in a person’s Health folder stays there, and nothing else is moved in.');
    await healthFolderChange(ctx, i.id);
    if (now && !was && held.makers.some((m) => m !== ctx.memberId))
      throw forbidden('Someone else added to this folder, so it can’t go in a private one.');
    // Where a folder is can decide who sees what is in it, so nobody moves what they can't see into their own.
    if (ctx.access.documents !== 'all' && held.files.length) {
      const seen = await db().selectFrom('documents').select('id').where('id', 'in', held.files).execute();
      if (seen.length < held.files.length)
        throw forbidden('This folder has files you can’t see. Ask whoever has everyone’s documents to move it.');
    }
  }
  if (i.before && !isAutomatic(folder)) {
    const next = await elevate('system', () => getFolder(i.before!));
    if (next.id === i.id || next.parentId !== i.parentId || isAutomatic(next)) throw notFound('folder');
  }
  // It is there already, and keeps the place it was given.
  return { folder, held, was, now, stays: i.parentId === folder.parentId && i.before === undefined };
}
/** The folder, if this person may rename it. */
async function toRename(ctx: Ctx, fid: string) {
  const folder = await getFolder(fid);
  if (isAutomatic(folder)) throw invalid('This folder is named after its item. Rename the item instead.');
  if (ctx.access.documents !== 'all' && folder.createdBy !== ctx.memberId) throw forbidden();
  await healthFolderChange(ctx, fid);
  return folder;
}
/** The folder, if this person may delete it. */
async function toDelete(ctx: Ctx, fid: string) {
  await lockFolders();
  const folder = await getFolder(fid);
  if (isAutomatic(folder)) throw invalid('This folder belongs to an item.');
  if (ctx.access.documents !== 'all' && folder.createdBy !== ctx.memberId) throw forbidden();
  await healthFolderChange(ctx, fid);
  if (folder.privateTo) {
    const held = await contentsOf(fid);
    if (held.files.length || held.levels > 1)
      throw conflict('This folder is private. Move or delete what is in it first.');
  }
  return folder;
}
type Adding = { for?: ForItem | undefined; folderId?: string | undefined };
/** Whose health file it becomes, if anyone's: what is added to a person's Health folder is kept by Health's rules. */
async function mayAdd(ctx: Ctx, i: Adding): Promise<string | null> {
  await holdFolders();
  if (i.for) await addsTo(ctx, i.for);
  const person = i.folderId ? (await destination(i.folderId)).healthPerson : null;
  if (person && ctx.agent) throw forbidden('An agent adds health files with health.upload_document.');
  return person;
}
/** Refused where a folder can't be added. An item's own may not be made yet. */
async function mayAddFolder(ctx: Ctx, i: { for?: ForItem | undefined; parentId?: string | undefined }) {
  await lockFolders();
  if (i.for) await addsTo(ctx, i.for);
  const parentId = i.for
    ? (await elevate('system', async () => findFolder(await homeOf(i.for!))))?.id
    : i.parentId && (await getFolder(i.parentId)).id;
  if (!parentId) return;
  if (i.parentId && (await getFolder(i.parentId)).root === 'health')
    throw invalid('Open a person’s Health folder to add one there.');
  await assertRoomBelow(parentId);
  await healthFolderChange(ctx, parentId);
}
/** Every file comes through here: the web app's upload and documents.upload alike. */
export async function addDocument(
  ctx: Ctx,
  i: {
    name: string;
    kind?: string | undefined;
    folderId?: string | undefined;
    for?: z.infer<typeof owner> | undefined;
    identityDocumentId?: string | undefined;
    expiresOn?: string | null | undefined;
    visibility?: 'everyone' | 'adults' | 'only_me' | undefined;
  },
  file: Upload,
): Promise<{ id: string }> {
  if ((i.kind === 'id') !== !!i.identityDocumentId) throw invalid('An ID scan is added to the ID it belongs to.');
  if (i.identityDocumentId && (i.for || i.folderId)) throw invalid('An ID scan stays with its ID.');
  if (i.folderId && i.for) throw invalid(ONE_PLACE);
  if (i.kind === 'id') {
    if (ctx.agent) throw forbidden('Agents can never add or open ID scans.');
    await getId(i.identityDocumentId!);
  } else if (ctx.access.documents !== 'all' && ctx.access.documents !== 'own') throw forbidden();
  const healthPerson = i.identityDocumentId ? null : await mayAdd(ctx, i),
    folderId = i.for ? await ensureFolder(await homeOf(i.for)) : (i.folderId ?? null);
  if (healthPerson) {
    return addHealthDocument(
      ctx,
      {
        memberId: healthPerson,
        name: i.name,
        folderId: folderId!,
        documentType: 'other',
        ...(i.visibility ? { visibility: i.visibility } : {}),
      },
      file,
    );
  }
  const { bytes, mime } = file,
    documentId = randomUUID(),
    { storageKey, key } = await store(bytes);
  await db()
    .insertInto('documents')
    .values({
      id: documentId,
      folderId,
      identityDocumentId: i.identityDocumentId ?? null,
      name: i.name,
      kind: i.kind ?? 'other',
      mime,
      sizeBytes: bytes.length,
      storageKey,
      keySealed: seal(key, `documents.key:${documentId}`),
      expiresOn: i.expiresOn ?? null,
      visibility: i.kind === 'id' ? 'person_and_adults' : (i.visibility ?? 'everyone'),
    })
    .execute();
  if (i.for && isPart(i.for))
    await db()
      .insertInto('documentLinks')
      .values({ documentId, [DOCUMENT_LINK_COLUMN[i.for.type]]: i.for.id })
      .execute();
  return { id: documentId };
}
export async function readDocument(
  ctx: Ctx,
  documentId: string,
): Promise<{ name: string; mime: string; bytes: Buffer }> {
  const d = await getDocument(documentId);
  if (d.kind === 'id') {
    if (ctx.agent) throw forbidden('Agents can never add or open ID scans.');
    // A scan shows the whole number, so it asks again who you are, as showing the number does.
    if (!recentlyReauthenticated(ctx)) throw reauthRequired();
    await auditId('id.scan_opened', ctx, await getId(d.identityDocumentId!), { documentId });
  }
  if (d.healthDocumentId) await refuseCardPhoto(ctx, d.healthDocumentId);
  return {
    name: d.name,
    mime: d.mime,
    bytes: await load(d.storageKey, openSealed(d.keySealed, `documents.key:${d.id}`)),
  };
}

export const documents = {
  'documents.folder': action({
    summary: 'See a folder: its folders and files. Leave the id out for the top',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ id: id.optional() }),
    run: async (_ctx, i) => {
      const folder = i.id ? await getFolder(i.id) : null;
      const folders = await db()
        .selectFrom('folders as f')
        .select([
          'f.id',
          'f.name',
          'f.root',
          'f.projectId',
          'f.tripId',
          'f.contactId',
          'f.purchaseId',
          'f.memberId',
          'f.healthMemberId',
          'f.autoId',
          'f.position',
          'f.createdAt',
          (eb) =>
            eb
              .selectFrom('documents as d')
              .select((e) => e.fn.countAll<number>().as('n'))
              .whereRef('d.folderId', '=', 'f.id')
              .where('d.deletedAt', 'is', null)
              .as('files'),
          (eb) =>
            eb
              .selectFrom('folders as s')
              .select((e) => e.fn.countAll<number>().as('n'))
              .whereRef('s.parentId', '=', 'f.id')
              .where('s.deletedAt', 'is', null)
              .as('folders'),
        ])
        .where('f.deletedAt', 'is', null)
        .where('f.parentId', folder ? '=' : 'is', folder?.id ?? null)
        .execute();
      const files = await withLinks(
        await fileLines()
          .where('d.folderId', folder ? '=' : 'is', folder?.id ?? null)
          .orderBy('d.createdAt', 'desc')
          .execute(),
      );
      const path: { id: string; name: string }[] = [];
      for (let at = folder?.parentId ?? null, n = 0; at && n < 20; n++) {
        const f = await getFolder(at);
        path.unshift({ id: f.id, name: f.name });
        at = f.parentId;
      }
      return {
        folder: folder && {
          id: folder.id,
          name: folder.name,
          root: folder.root,
          automatic: isAutomatic(folder),
          projectId: folder.projectId,
          tripId: folder.tripId,
          contactId: folder.contactId,
          purchaseId: folder.purchaseId,
          memberId: folder.memberId,
          healthMemberId: folder.healthMemberId,
          autoId: folder.autoId,
          // Whose Health folder it is in: everything added here is that person's health file.
          healthOf: await healthPersonOf(folder.id),
        },
        path,
        folders: folders.toSorted(inOrder).map((f) => ({ ...f, files: Number(f.files), folders: Number(f.folders) })),
        files,
      };
    },
  }),
  'documents.search': action({
    summary: 'Search files and folders by name',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      search: text(200),
      notOn: owner.optional().describe('Only files that can still be linked to this item.'),
      ...page,
    }),
    run: async (ctx, i) => {
      if (i.notOn) await seesFilesOf(ctx, i.notOn);
      const of = i.notOn && (await filesOf(i.notOn));
      return {
        files: await db()
          .selectFrom('documents as d')
          .select(['id', 'name', 'kind', 'mime', 'sizeBytes', 'folderId', 'createdAt', 'expiresOn'])
          .where('deletedAt', 'is', null)
          .where('identityDocumentId', 'is', null)
          .where('name', 'ilike', like(i.search))
          .$if(!!of, (q) => q.where('healthDocumentId', 'is', null).where(sql<boolean>`(${of!.shown}) is not true`))
          .orderBy('createdAt', 'desc')
          .limit(i.limit)
          .offset(i.offset)
          .execute(),
        folders: await db()
          .selectFrom('folders')
          .select(['id', 'name'])
          .where('deletedAt', 'is', null)
          .where('root', 'is', null)
          .where('name', 'ilike', like(i.search))
          .orderBy('name', 'desc')
          .limit(50)
          .execute(),
      };
    },
  }),
  'documents.upload': action({
    summary: 'Add a file to an item or a folder. An item’s folder is made for it',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({
        name: name(200),
        contentBase64: z.base64().max(14_000_000),
        kind: z.enum(FILE_KINDS).default('other'),
        for: owner.optional(),
        folderId: id.optional(),
        expiresOn: date.optional(),
        visibility: visibility.optional(),
      })
      .refine((i) => !i.folderId || !i.for, { message: ONE_PLACE }),
    ownOnly: async (_ctx, i) => i.visibility === 'only_me' || (await isPrivatePlace(i.folderId, i.for)),
    consent: async (ctx, i) => (await mayAdd(ctx, i), null),
    prepare: (ctx, i) => prepareUpload(ctx, Buffer.from(i.contentBase64, 'base64')),
    run: addDocument,
  }),
  'documents.of_item': action({
    summary:
      'The files of a project, trip, purchase, contact, person or car, or of a room, one piece of routine maintenance or work done on a car: those in its folder and those linked to it from elsewhere',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ for: owner }),
    run: async (ctx, i) => {
      await seesFilesOf(ctx, i.for);
      const { folder, kept, shown } = await filesOf(i.for);
      const files = await withLinks(
        await fileLines().select(kept.as('kept')).where(shown).orderBy('d.createdAt', 'desc').execute(),
      );
      return { folder, files: await onItem(files, i.for) };
    },
  }),
  'documents.tree': action({
    summary:
      'Every folder of an item, or of the whole library, in order, each with how many files are right in it. Also how many files there are in all, in no folder, and shown on the item from elsewhere',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ for: owner.optional() }),
    run: async (ctx, i) => {
      if (i.for) await seesFilesOf(ctx, i.for);
      const of = i.for && (await filesOf(i.for)),
        home = of?.folder?.id ?? null;
      const folders =
        of && !home
          ? []
          : await db()
              .selectFrom('folders')
              .select(['id', 'parentId', 'name', 'root', 'position', ...Object.values(FOLDER_COLUMN)])
              .where('deletedAt', 'is', null)
              .$if(!!of, (q) => q.where('id', 'in', of!.inside))
              .execute();
      const counts = await db()
        .selectFrom('documents as d')
        .select((eb) => ['d.folderId', eb.fn.countAll<number>().as('n')])
        .where('d.deletedAt', 'is', null)
        .where('d.identityDocumentId', 'is', null)
        .$if(!!of, (q) => q.where(of!.shown))
        .groupBy('d.folderId')
        .execute();
      const right = new Map(counts.map((c) => [c.folderId, Number(c.n)])),
        inside = of && new Set(of.inside);
      const total = (list: [string | null, number][]) => list.reduce((n, [, c]) => n + c, 0);
      return {
        home,
        all: total([...right]),
        loose: of && !home ? 0 : (right.get(home) ?? 0),
        elsewhere: inside ? total([...right].filter(([f]) => !f || !inside.has(f))) : 0,
        folders: folders
          .filter((f) => f.id !== home)
          .toSorted(inOrder)
          .map((f) => {
            const type = (Object.keys(FOLDER_COLUMN) as (keyof typeof FOLDER_COLUMN)[]).find(
              (t) => f[FOLDER_COLUMN[t]],
            );
            return {
              id: f.id,
              parentId: f.parentId,
              name: f.name,
              root: f.root,
              item: type ? { type, id: f[FOLDER_COLUMN[type]]! } : null,
              files: right.get(f.id) ?? 0,
            };
          }),
      };
    },
  }),
  'documents.list': action({
    summary:
      'Files, newest first: of an item or the whole library, in one folder, in none, kept with the item, or shown on it from elsewhere. A search in a folder looks in those inside it too',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      for: owner.optional(),
      folderId: id.optional(),
      place: z.enum(['all', 'kept', 'loose', 'elsewhere']).default('all'),
      search: text(200).optional(),
      ...page,
    }),
    run: async (ctx, i) => {
      if (i.for) await seesFilesOf(ctx, i.for);
      if (i.folderId) await getFolder(i.folderId);
      const of = i.for && (await filesOf(i.for)),
        home = of?.folder?.id ?? null;
      const found = fileLines()
        .select((of?.kept ?? sql<boolean>`true`).as('kept'))
        .$if(!!of, (q) => q.where(of!.shown))
        .$if(!!i.folderId, (q) =>
          i.search
            ? q.where('d.folderId', 'in', sql<string>`(${foldersIn(i.folderId!)})`)
            : q.where('d.folderId', '=', i.folderId!),
        )
        .$if(i.place === 'kept' && !!of, (q) => q.where(of!.kept))
        .$if(i.place === 'elsewhere', (q) => q.where(of ? sql<boolean>`not ${of.kept}` : sql<boolean>`false`))
        .$if(i.place === 'loose', (q) =>
          home
            ? q.where('d.folderId', '=', home)
            : of
              ? q.where(sql<boolean>`false`)
              : q.where('d.folderId', 'is', null),
        )
        .$if(!!i.search, (q) => q.where('d.name', 'ilike', like(i.search!)));
      const files = await withLinks(
        await found.orderBy('d.createdAt', 'desc').orderBy('d.id').limit(i.limit).offset(i.offset).execute(),
      );
      return { files: await onItem(files, i.for) };
    },
  }),
  'documents.link': action({
    summary:
      'Show a file on another project, trip, purchase, contact, person, car, room, piece of routine maintenance or work done on a car as well. It stays in its folder, and still shows there',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, to: owner }),
    ownOnly: async (_ctx, i) => (await isPrivateFile(i.id)) || isPrivateLink(i.to),
    run: async (ctx, i) => {
      const d = await linkable(ctx, i.id, i.to),
        { kept } = await filesOf(i.to);
      if (
        await db().selectFrom('documents as d').select('d.id').where('d.id', '=', d.id).where(kept).executeTakeFirst()
      )
        throw conflict('This file is already in its folder.');
      if (i.to.type === 'contact') {
        await db()
          .insertInto('contactDocuments')
          .values({ contactId: i.to.id, documentId: d.id, kind: 'document' })
          .onConflict((oc) => oc.columns(['contactId', 'documentId']).doNothing())
          .execute();
        return;
      }
      await db()
        .insertInto('documentLinks')
        .values({ documentId: d.id, [DOCUMENT_LINK_COLUMN[i.to.type]]: i.to.id })
        .onConflict((oc) => oc.doNothing())
        .execute();
    },
  }),
  'documents.unlink': action({
    summary: 'Stop showing a file on an item it was linked to. The file stays in its folder',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, from: owner }),
    ownOnly: (_ctx, i) => isPrivateFile(i.id),
    run: async (ctx, i) => {
      // Taking a file off a contact is a delete there, which waits for a person's approval.
      if (ctx.agent && i.from.type === 'contact')
        throw forbidden('An agent takes a file off a contact with contacts.detach_document.');
      await linkable(ctx, i.id, i.from);
      const gone =
        i.from.type === 'contact'
          ? await db()
              .deleteFrom('contactDocuments')
              .where('contactId', '=', i.from.id)
              .where('documentId', '=', i.id)
              .executeTakeFirst()
          : await db()
              .deleteFrom('documentLinks')
              .where('documentId', '=', i.id)
              .where(DOCUMENT_LINK_COLUMN[i.from.type], '=', i.from.id)
              .executeTakeFirst();
      if (!gone.numDeletedRows) throw notFound('link');
    },
  }),
  'documents.download': action({
    summary: 'Read a file (up to 10 MB)',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      if ((await getDocument(i.id)).sizeBytes > 10 * 1024 * 1024)
        throw invalid('That file is too large to read this way. Open it in the app.');
      const d = await readDocument(ctx, i.id);
      return { name: d.name, mime: d.mime, contentBase64: d.bytes.toString('base64') };
    },
  }),
  'documents.update': action({
    summary: 'Rename, move or re-label a file',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      name: name(200).optional(),
      kind: z.enum(FILE_KINDS).optional(),
      folderId: id.nullable().optional(),
      expiresOn: date.nullable().optional(),
      visibility: visibility.optional(),
    }),
    ownOnly: (_ctx, i) => isPrivateFile(i.id),
    // Moving a file out of a private folder shares it as much as changing who sees it.
    consent: async (ctx, i) => {
      const d = await getDocument(i.id);
      // Before anyone is asked to approve what would then be refused.
      mayChange(ctx, d);
      if (!i.visibility && i.folderId === undefined) return null;
      mayHide(ctx, d, i.visibility);
      if (i.folderId !== undefined) mayMove(ctx, d, await destination(i.folderId));
      const was = await isPrivateFile(d.id),
        now =
          (i.visibility ?? d.visibility) === 'only_me' ||
          (await isPrivateFolder(i.folderId === undefined ? d.folderId : i.folderId));
      if (now && !was) return drops('Hides this file from everyone else.');
      if (!was && i.visibility && isWider(d.visibility, i.visibility))
        return drops('Hides this file from people who see it now.');
      if (!asksToShare(ctx)) return null;
      if (i.visibility && isWider(i.visibility, d.visibility))
        return asksPerson('Shows this file to more people than see it now.');
      return was && !now ? asksPerson('Moves this file out of a private folder, so others can see it.') : null;
    },
    run: async (ctx, { id: did, folderId, ...i }) => {
      const to = folderId === undefined ? undefined : await destination(folderId);
      const d = await getDocument(did);
      mayChange(ctx, d);
      if (d.healthDocumentId) {
        if (i.kind || i.expiresOn !== undefined || i.visibility)
          throw invalid('Change what a health file is, or who sees it, on its Healthcare page.');
        if (i.name) await refileHealthFile(d.healthDocumentId, { name: i.name });
      } else {
        mayHide(ctx, d, i.visibility);
        const set = given(i);
        if (Object.keys(set).length) await db().updateTable('documents').set(set).where('id', '=', did).execute();
      }
      if (to) await moveDocument(ctx, d, to);
    },
  }),
  'documents.move': action({
    summary: 'Move files to a folder, or to none. All of them move, or none does',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ ids: z.array(id).min(1).max(100), folderId: id.nullable() }),
    ownOnly: async (_ctx, i) => {
      for (const did of i.ids) if (!(await isPrivateFile(did))) return false;
      return true;
    },
    consent: async (ctx, i) => {
      // Whoever is asked is shown so many of a list by name, and has to see each.
      if (i.ids.length > 20) throw invalid('An agent moves at most 20 files at a time.');
      const to = await destination(i.folderId),
        hides: string[] = [],
        shows: string[] = [];
      let secret = 0;
      for (const did of new Set(i.ids)) {
        const d = await getDocument(did);
        mayMove(ctx, d, to);
        const was = await isPrivateFile(did),
          now = d.visibility === 'only_me' || to.isPrivate;
        if (was) secret++;
        if (was !== now) (now ? hides : shows).push(did);
      }
      // A Teen answers for what is private, never for what is shared and moves along with it.
      if (ctx.access.agent === 'asks' && secret && secret < new Set(i.ids).size) throw nobodyToAsk(ctx);
      if (hides.length) return drops(`Hides ${hides.length} of these files from everyone else.`, [], hides);
      return shows.length && asksToShare(ctx)
        ? asksPerson(`Moves ${shows.length} of these files out of a private folder, so others can see them.`, shows)
        : null;
    },
    run: async (ctx, i) => {
      const to = await destination(i.folderId);
      // In one order, so two people moving the same files don't wait for each other.
      for (const did of [...new Set(i.ids)].sort()) await moveDocument(ctx, await getDocument(did), to);
    },
  }),
  'documents.delete': action({
    summary: 'Delete a file',
    area: 'documents',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: (_ctx, i) => isPrivateFile(i.id),
    run: async (ctx, i) => {
      const d = await getDocument(i.id);
      if (d.kind === 'id' && ctx.agent) throw forbidden('Agents can never change ID scans.');
      if (d.healthDocumentId) {
        if (ctx.agent) throw forbidden('An agent deletes health files with health.delete_document.');
        await softDelete('healthDocuments', d.healthDocumentId);
        await audit('document.deleted', ctx, { documentId: i.id });
        return;
      }
      await db().updateTable('documents').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
      await audit('document.deleted', ctx, { documentId: i.id });
    },
  }),
  'documents.create_folder': action({
    summary: 'Add a folder: inside another, inside the folder of an item, or at the top',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({ name: name(200), parentId: id.optional(), for: owner.optional() })
      .refine((i) => !i.parentId || !i.for, { message: ONE_PLACE }),
    ownOnly: (_ctx, i) => isPrivatePlace(i.parentId, i.for),
    consent: async (ctx, i) => (await mayAddFolder(ctx, i), null),
    run: async (ctx, i) => {
      await mayAddFolder(ctx, i);
      const parentId = i.for ? await ensureFolder(await homeOf(i.for)) : (i.parentId ?? null);
      return db().insertInto('folders').values({ name: i.name, parentId }).returning('id').executeTakeFirstOrThrow();
    },
  }),
  'documents.move_folder': action({
    summary:
      'Move a folder, with everything in it, into another or to the top. Give the folder it comes before, or null for last, to order it among the others',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, parentId: id.nullable(), before: id.nullable().optional() }),
    ownOnly: (_ctx, i) => isPrivateFolder(i.id),
    // Out of a private contact's folder, everyone would see it.
    consent: async (ctx, i) => {
      const { was, now, held } = await folderMove(ctx, i),
        all = [...held.files, ...held.folders];
      if (now && !was) return drops('Hides this folder, with everything in it, from everyone else.', [], all);
      return was && !now && asksToShare(ctx)
        ? asksPerson('Moves this folder, with everything in it, out of a private one, so others can see it.', all)
        : null;
    },
    run: async (ctx, i) => {
      const { folder, stays } = await folderMove(ctx, i);
      if (stays) return;
      const moved = await db()
        .updateTable('folders')
        .set({ parentId: i.parentId, position: null })
        .where('id', '=', i.id)
        .returning('id')
        .execute();
      if (!moved.length) throw forbidden();
      if (i.before === undefined || isAutomatic(folder)) return;
      // Seen whole, so one this person can't see keeps its place.
      await elevate('system', async () => {
        const beside = (
          await db()
            .selectFrom('folders')
            .select(['id', 'name', 'root', 'position', ...Object.values(FOLDER_COLUMN)])
            .where('parentId', i.parentId ? '=' : 'is', i.parentId)
            .where('deletedAt', 'is', null)
            .where('id', '!=', i.id)
            .execute()
        )
          .filter((f) => !isAutomatic(f))
          .toSorted(inOrder)
          .map((f) => f.id);
        const at = i.before ? beside.indexOf(i.before) : beside.length;
        if (at < 0) throw notFound('folder');
        await sql`update folders f set position = o.n from unnest(${beside.toSpliced(at, 0, i.id)}::uuid[]) with ordinality o(id, n)
          where f.id = o.id and f.position is distinct from o.n`.execute(db());
      });
    },
  }),
  'documents.rename_folder': action({
    summary: 'Rename a folder',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, name: name(200) }),
    ownOnly: (_ctx, i) => isPrivateFolder(i.id),
    consent: async (ctx, i) => (await toRename(ctx, i.id), null),
    run: async (ctx, i) => {
      await toRename(ctx, i.id);
      await db().updateTable('folders').set({ name: i.name }).where('id', '=', i.id).execute();
    },
  }),
  'documents.delete_folder': action({
    summary: 'Delete a folder. No file is deleted: what is in it moves to the folder it was in, or to none',
    area: 'documents',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: (_ctx, i) => isPrivateFolder(i.id),
    consent: async (ctx, i) => (await toDelete(ctx, i.id), null),
    run: async (ctx, i) => {
      const folder = await toDelete(ctx, i.id);
      const up = folder.parentId ? await getFolder(folder.parentId) : null;
      // Whole, so what is hidden from this person moves too. It is as private there: who sees it is decided by the
      // folders above, which stay the same. All but one kept from a private contact, which is private itself.
      await elevate('system', async () => {
        const files = db().updateTable('documents').where('folderId', '=', i.id),
          folders = db().updateTable('folders').where('parentId', '=', i.id);
        // A section of the app holds folders, never a file.
        await files.set({ folderId: up?.root ? null : (up?.id ?? null) }).execute();
        await folders.set({ parentId: up?.id ?? null, position: null }).execute();
      });
      await db().updateTable('folders').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
};

// ── Family and IDs ───────────────────────────────────────────────────────────────────
const s = text(200).optional();
/** What each ID's form holds besides its number and dates. Sealed as one. */
export const ID_FIELDS = {
  passport: z.strictObject({
    form: z.enum(['book', 'card']).optional(),
    surname: s,
    givenNames: s,
    country: s,
    nationality: s,
    dateOfBirth: date.optional(),
    placeOfBirth: s,
    authority: s,
  }),
  global_entry: z.strictObject({ linkedPassportId: id.optional() }),
  drivers_license: z.strictObject({
    state: s,
    class: s,
    realId: z.boolean().optional(),
    permit: z.boolean().optional(),
  }),
  social_security: z.strictObject({ nameOnCard: s }),
  state_id: z.strictObject({ state: s, realId: z.boolean().optional() }),
  other: z.strictObject({ label: s, issuer: s }),
} satisfies Record<IdType, z.ZodObject>;
const idType = z.enum(Object.keys(ID_TYPES) as [IdType, ...IdType[]]);
const ONLY_HOLDER = 'Only the person an ID belongs to can keep it to themselves.';
const idFields = {
  number: text(40).nullable(),
  fields: z.record(z.string(), z.unknown()),
  issuedOn: date.nullable(),
  expiresOn: date.nullable(),
  remindMonthsBefore: z.number().int().min(0).max(24).nullable(),
  visibility: z.enum(['adults', 'person_and_adults', 'only_me']),
};
const getId = async (iid: string) =>
  (await db()
    .selectFrom('identityDocuments')
    .selectAll()
    .where('id', '=', iid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('ID');
  })();
/** The ID, held until this is done, so its task and who sees it never change past each other. Not FOR UPDATE: finishing a
 * task made for it holds its key, for the next turn. */
const holdId = async (iid: string) => {
  await getId(iid);
  await elevate('system', () =>
    db().selectFrom('identityDocuments').select('id').where('id', '=', iid).forNoKeyUpdate().execute(),
  );
  return getId(iid);
};
const ctxOf = {
  number: (i: string) => `identity_documents.number:${i}`,
  fields: (i: string) => `identity_documents.fields:${i}`,
};
const sealFields = (type: string, iid: string, fields: unknown): string => {
  const parsed = ID_FIELDS[type as IdType].safeParse(fields);
  if (!parsed.success)
    throw invalid(
      `Check ${parsed.error.issues[0]!.path.join('.') || 'the details'}: ${parsed.error.issues[0]!.message}`,
    );
  return seal(JSON.stringify(parsed.data), ctxOf.fields(iid));
};
const sealNumber = (iid: string, number: string | null | undefined) => {
  const clean = number?.trim();
  // Four characters of a very short number would be most of it.
  return clean
    ? { numberSealed: seal(clean, ctxOf.number(iid)), numberLast4: clean.length >= 7 ? clean.slice(-4) : null }
    : { numberSealed: null, numberLast4: null };
};
/** What anyone may read of IDs. For an agent: type, holder and expiry, and for Social Security only that it exists. */
export async function listIds(ctx: Ctx, memberId?: string) {
  const now = await today();
  const rows = await db()
    .selectFrom('identityDocuments as i')
    .innerJoin('members as m', 'm.id', 'i.memberId')
    .leftJoin('tasks as t', (j) =>
      j.onRef('t.id', '=', 'i.renewalTaskId').on('t.deletedAt', 'is', null).on('t.completedAt', 'is', null),
    )
    .select([
      'i.id',
      'i.type',
      'i.memberId',
      'm.name as holder',
      'i.expiresOn',
      'i.issuedOn',
      'i.numberSealed',
      'i.fieldsSealed',
      'i.numberLast4',
      'i.visibility',
      't.id as renewalTaskId',
      'i.remindMonthsBefore',
    ])
    .where('i.deletedAt', 'is', null)
    .where('m.deletedAt', 'is', null)
    .$if(!!memberId, (q) => q.where('i.memberId', '=', memberId!))
    .orderBy('m.name')
    .orderBy('i.type')
    .execute();
  return rows.map(
    ({ numberLast4, numberSealed, fieldsSealed, issuedOn, visibility: v, renewalTaskId, remindMonthsBefore, ...r }) => {
      const label = ID_TYPES[r.type as IdType];
      if (ctx.agent)
        return r.type === 'social_security'
          ? { type: r.type, label, memberId: r.memberId, holder: r.holder }
          : { ...r, label };
      // Two 'Other' IDs are told apart by the name they were given.
      const named =
        r.type === 'other' && fieldsSealed
          ? (JSON.parse(openSealed(fieldsSealed, ctxOf.fields(r.id)).toString()) as { label?: string }).label
          : undefined;
      return {
        ...r,
        label: named || label,
        hasNumber: !!numberSealed,
        issuedOn,
        visibility: v,
        renewalTaskId,
        remindMonthsBefore,
        last4: numberLast4,
        daysLeft: r.expiresOn ? daysBetween(now, r.expiresOn) : null,
      };
    },
  );
}
const profileFields = {
  name: name(60),
  legalName: text(200).nullable(),
  birthDate: date.nullable(),
  phone: text(40).nullable(),
  email: z.email().max(320).nullable().describe('Changed only in the app: leave it out'),
  schoolOrWork: text(200).nullable(),
  allergies: text(1000).nullable(),
  emergencyContact: text(300).nullable(),
  tint: z.number().int().min(0).max(4),
};
const getMember = async (mid: string) =>
  (await db()
    .selectFrom('members')
    .selectAll()
    .where('id', '=', mid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('person');
  })();
const NOT_BY_AGENT = 'An email address is changed in the app, not by an agent.';
const isNewEmail = async (memberId: string, email: string | null): Promise<boolean> =>
  ((await db().selectFrom('memberProfiles').select('email').where('memberId', '=', memberId).executeTakeFirst())
    ?.email ?? null) !== email;
/**
 * An invitation, which can replace how someone signs in, is sent to this address. So only they change it, or whoever makes
 * invitations; an adult too for a Kid, who can't be invited. Never an agent (the database holds to all of this, too:
 * `guard_profile_email`). Someone else changing it is logged and told.
 */
async function changeEmail(ctx: Ctx, m: { id: string; role: string }, email: string | null): Promise<void> {
  if ((!ctx.agent && m.id === ctx.memberId) || !(await isNewEmail(m.id, email))) return;
  if (ctx.agent) throw forbidden(NOT_BY_AGENT);
  if (ctx.access.settings !== 'all' && !(m.role === 'kid' && isAdult(ctx)))
    throw forbidden('Each person changes their own email address, or the Owner does. An adult changes a Kid’s.');
  await audit('member.email_changed', ctx, { memberId: m.id });
  await elevate('system', () =>
    notify([m.id], {
      kind: 'system',
      title: `${ctx.memberName} changed your email address`,
      body: 'Invitations to sign in are sent to it. If you didn’t expect that, talk to them.',
      link: `/family/${m.id}`,
    }),
  );
}
const seesProfile = (ctx: Ctx, memberId: string): void => {
  if (
    ctx.access.family !== 'all' &&
    ctx.access.family !== 'view' &&
    (memberId !== ctx.memberId || (ctx.agent && ctx.access.family === 'none'))
  )
    throw forbidden();
};
export const family = {
  'family.list': action({
    summary: 'The people in the household',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      const people = await db()
        .selectFrom('members as m')
        .leftJoin('agents as a', 'a.memberId', 'm.id')
        .select(['m.id', 'm.name', 'm.role', 'm.tint', 'a.name as agentName'])
        .where('m.deletedAt', 'is', null)
        .orderBy('m.role')
        .orderBy('m.createdAt')
        .execute();
      // An agent without Family gets names to assign tasks to, and no more.
      return ctx.agent && ctx.access.family === 'none'
        ? people.map(({ id: pid, name: n, tint }) => ({ id: pid, name: n, tint, role: null, agentName: null }))
        : people;
    },
  }),
  'family.get': action({
    summary: 'See a person’s profile, IDs and linked tasks',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      seesProfile(ctx, i.id);
      const m = await getMember(i.id);
      const p = await db().selectFrom('memberProfiles').selectAll().where('memberId', '=', m.id).executeTakeFirst();
      const agent = await db()
        .selectFrom('agents')
        .select(['name', 'enabled'])
        .where('memberId', '=', m.id)
        .executeTakeFirst();
      const folder =
        ctx.access.documents === 'none'
          ? null
          : await db()
              .selectFrom('folders')
              .select(['id', 'name'])
              .where('memberId', '=', m.id)
              .where('deletedAt', 'is', null)
              .executeTakeFirst();
      return {
        id: m.id,
        name: m.name,
        role: m.role,
        tint: m.tint,
        legalName: p?.legalName ?? null,
        birthDate: p?.birthDate ?? null,
        phone: p?.phone ?? null,
        email: p?.email ?? null,
        schoolOrWork: p?.schoolOrWork ?? null,
        allergies: p?.allergies ?? null,
        emergencyContact: p?.emergencyContact ?? null,
        agent: agent ?? null,
        // Who else may work with this person's health.
        healthAccess: (
          await db().selectFrom('memberHealthAccess').select('givenTo').where('memberId', '=', m.id).execute()
        ).map((x) => x.givenTo),
        ids: ctx.access.family === 'none' ? [] : await listIds(ctx, m.id),
        tasks: await allTasksOf(ctx, 'person', m.id),
        folder: folder ?? null,
      };
    },
  }),
  'family.update_profile': action({
    summary: 'Change a person’s profile',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(profileFields).partial().shape }),
    ownOnly: (ctx, i) => i.id === ctx.memberId,
    // Before anyone is asked to approve what would then be refused.
    consent: async (_ctx, i) => {
      if (i.email !== undefined && (await isNewEmail(i.id, i.email))) throw forbidden(NOT_BY_AGENT);
      return null;
    },
    run: async (ctx, { id: mid, name: newName, tint, ...i }) => {
      requireWriteScope(ctx, 'family');
      if (ctx.access.family !== 'all' && !(mid === ctx.memberId && ctx.access.family === 'own')) throw forbidden();
      const m = await getMember(mid);
      if (i.email !== undefined) await changeEmail(ctx, m, i.email);
      const shown = given({ name: newName, tint }),
        set = given(i);
      if (Object.keys(shown).length) await db().updateTable('members').set(shown).where('id', '=', mid).execute();
      if (newName) for (const type of ['person', 'health'] as const) await renameFolder({ type, id: mid });
      if (Object.keys(set).length)
        await db()
          .insertInto('memberProfiles')
          .values({ memberId: mid, ...set })
          .onConflict((oc) => oc.column('memberId').doUpdateSet(set))
          .execute();
    },
  }),
  'family.list_ids': action({
    summary: 'List IDs and when they expire',
    area: 'family',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ memberId: id.optional() }),
    run: (ctx, i) => listIds(ctx, i.memberId),
  }),
  'family.create_renewal_task': action({
    summary: 'Add the task to renew an ID, linked to its holder',
    area: 'family',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, assigneeId: id.optional() }),
    run: async (ctx, i) => {
      const d = await holdId(i.id);
      if (ctx.agent && d.type === 'social_security') throw forbidden('Agents can never use Social Security records.');
      // It may be another adult's alone. Only that there is one comes back. One that is private to people who have left is
      // nobody's any more.
      const [open, adults] = await elevate('system', async () => [
        d.renewalTaskId &&
          (await db()
            .selectFrom('tasks as t')
            .select('t.id')
            .where('t.id', '=', d.renewalTaskId)
            .where('t.deletedAt', 'is', null)
            .where('t.completedAt', 'is', null)
            .where((eb) =>
              eb.or([
                eb('t.private', '=', false),
                eb.exists(
                  eb
                    .selectFrom('members as m')
                    .select('m.id')
                    .where('m.deletedAt', 'is', null)
                    .where((m) => m.or([m('m.id', '=', m.ref('t.createdBy')), m('m.id', '=', m.ref('t.assigneeId'))])),
                ),
              ]),
            )
            .executeTakeFirst()),
        await adultsWhoSee('family'),
      ]);
      if (open) throw conflict('There is already a task to renew this.');
      const assigneeId = i.assigneeId ?? ctx.memberId;
      // The task names the ID, so it is no more open than the ID is.
      if (d.visibility === 'only_me' && assigneeId !== ctx.memberId)
        throw invalid('This ID is only yours to see, so its task is yours too.');
      if (d.visibility === 'adults' && !adults.includes(assigneeId))
        throw invalid('This ID is for adults, so its task is too.');
      return { id: await renewalTask(d, assigneeId) };
    },
  }),
  // The rest of IDs is the app's alone: numbers, details and scans never pass through MCP.
  'ids.get': action({
    summary: 'See an ID’s details, with its number masked',
    area: 'family',
    effect: 'read',
    mcp: 'app_only',
    input: byId,
    run: async (_ctx, i) => {
      const { numberSealed, fieldsSealed, ...d } = await getId(i.id);
      const { placeOfBirth, ...rest } = fieldsSealed
        ? (JSON.parse(openSealed(fieldsSealed, ctxOf.fields(d.id)).toString()) as Record<string, unknown>)
        : ({} as Record<string, unknown>);
      const scans = await db()
        .selectFrom('documents')
        .select(['id', 'name', 'mime', 'sizeBytes', 'createdAt'])
        .where('identityDocumentId', '=', d.id)
        .where('deletedAt', 'is', null)
        .execute();
      return {
        ...d,
        label: ID_TYPES[d.type as IdType],
        hasNumber: !!numberSealed,
        fields: { ...rest, ...(placeOfBirth ? { placeOfBirth } : {}) },
        scans,
      };
    },
  }),
  'ids.create': action({
    summary: 'Add an ID',
    area: 'family',
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({ memberId: id, type: idType, ...z.strictObject(idFields).partial().shape }),
    run: async (ctx, i) => {
      if (ctx.access.family !== 'all' && i.memberId !== ctx.memberId) throw forbidden();
      if (i.visibility === 'only_me' && i.memberId !== ctx.memberId) throw invalid(ONLY_HOLDER);
      await getMember(i.memberId);
      const iid = randomUUID();
      await db()
        .insertInto('identityDocuments')
        .values({
          id: iid,
          memberId: i.memberId,
          type: i.type,
          ...sealNumber(iid, i.number),
          fieldsSealed: sealFields(i.type, iid, i.fields ?? {}),
          issuedOn: i.issuedOn ?? null,
          expiresOn: i.type === 'social_security' ? null : (i.expiresOn ?? null),
          remindMonthsBefore:
            i.remindMonthsBefore === undefined
              ? i.type === 'passport'
                ? 9
                : i.type === 'social_security'
                  ? null
                  : 2
              : i.remindMonthsBefore,
          visibility: i.visibility ?? 'person_and_adults',
        })
        .execute();
      await auditId('id.added', ctx, { id: iid, visibility: i.visibility ?? 'person_and_adults' }, { type: i.type });
      return { id: iid };
    },
  }),
  'ids.update': action({
    summary: 'Change an ID',
    area: 'family',
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({ id, ...z.strictObject(idFields).partial().shape }),
    run: async (ctx, { id: iid, number, fields, ...i }) => {
      const d = await holdId(iid);
      if (d.type === 'social_security' && i.expiresOn) throw invalid('A Social Security card doesn’t expire.');
      if (i.visibility === 'only_me' && d.memberId !== ctx.memberId) throw invalid(ONLY_HOLDER);
      const set = {
        ...given(i),
        ...(number === undefined ? {} : sealNumber(iid, number)),
        ...(fields === undefined ? {} : { fieldsSealed: sealFields(d.type, iid, fields) }),
      };
      if (Object.keys(set).length) await db().updateTable('identityDocuments').set(set).where('id', '=', iid).execute();
      if (i.visibility && i.visibility !== d.visibility)
        await hideWhatNamesIt(ctx, { ...d, ...given(i), visibility: i.visibility });
      const hidden = d.visibility === 'only_me' || i.visibility === 'only_me';
      await auditId('id.changed', ctx, { id: iid, visibility: hidden ? 'only_me' : d.visibility });
    },
  }),
  'ids.delete': action({
    summary: 'Delete an ID and its scans',
    area: 'family',
    effect: 'delete',
    mcp: 'app_only',
    input: byId,
    run: async (ctx, i) => {
      const d = await getId(i.id);
      await db()
        .updateTable('documents')
        .set({ deletedAt: new Date() })
        .where('identityDocumentId', '=', i.id)
        .execute();
      await db().updateTable('identityDocuments').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
      await auditId('id.deleted', ctx, d);
    },
  }),
  'ids.reveal': action({
    summary: 'Show a full ID number',
    area: 'family',
    effect: 'read',
    mcp: 'app_only',
    reauth: true,
    input: byId,
    run: async (ctx, i) => {
      const d = await getId(i.id);
      if (!d.numberSealed) throw notFound('number');
      await auditId('id.revealed', ctx, d, { type: d.type });
      return { value: openSealed(d.numberSealed, ctxOf.number(d.id)).toString() };
    },
  }),
};

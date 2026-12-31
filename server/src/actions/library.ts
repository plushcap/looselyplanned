import { randomUUID } from 'node:crypto';
import { FILE_KINDS, ID_TYPES, addMonths, daysBetween, type IdType } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { recentlyReauthenticated } from '../auth/service.ts';
import {
  action,
  asksPerson,
  asksToShare,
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
  healthPersonOf,
  getDocument,
  isPrivateFile,
  isPrivateFolder,
  renameFolder,
} from '../services/folders.ts';
import {
  OWNER_TYPES,
  assertVisible,
  homeOf,
  isPart,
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
async function notToHealth(folderId: string | null | undefined): Promise<void> {
  if (folderId && (await healthPersonOf(folderId)))
    throw invalid('Upload a health file to a Health folder, or add it from Healthcare.');
}
/** Only whoever added a file keeps it from others, however it is done. */
async function mayHide(
  ctx: Ctx,
  d: { createdBy: string | null },
  i: { visibility?: string | undefined; folderId?: string | null | undefined },
): Promise<void> {
  if (d.createdBy === ctx.memberId) return;
  if (i.visibility === 'only_me') throw forbidden('Only the person who added this file can make it private.');
  if (i.folderId && (await isPrivateFolder(i.folderId)))
    throw forbidden('Only the person who added this file can move it to a private folder.');
}
const isAutomatic = (f: Record<string, unknown>): boolean =>
  !!f['root'] || Object.values(FOLDER_COLUMN).some((c) => f[c]);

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
  if (ctx.agent && to.type === 'person') throw forbidden('Agents can never add or open a person’s own family files.');
  await assertVisible(to);
  if (to.type === 'contact') await changeableContact(ctx, to.id);
  return d;
}
/** A folder in a person's Health folder is changed only by whoever may change that person's health records. */
const healthFolderChange = async (ctx: Ctx, folderId: string | null): Promise<void> => {
  const person = await healthPersonOf(folderId);
  if (person) await requireHealthChange(ctx, person);
};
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
  if (i.identityDocumentId && i.for) throw invalid('An ID scan stays with its ID.');
  if (i.kind === 'id') {
    if (ctx.agent) throw forbidden('Agents can never add or open ID scans.');
    await getId(i.identityDocumentId!);
  } else if (ctx.access.documents !== 'all' && ctx.access.documents !== 'own') throw forbidden();
  if (ctx.agent && i.for?.type === 'person')
    throw forbidden('Agents can never add or open a person’s own family files.');
  if (i.for) await assertVisible(i.for);
  // Another person's family papers are for whoever has everyone's.
  if (i.for?.type === 'person' && ctx.access.documents !== 'all' && i.for.id !== ctx.memberId) throw forbidden();
  const folderId = i.identityDocumentId
    ? null
    : i.for
      ? await ensureFolder(await homeOf(i.for))
      : i.folderId
        ? (await getFolder(i.folderId)).id
        : null;
  if (folderId && i.folderId && (await getFolder(folderId)).root)
    throw invalid('Open an item, or one of your own folders, to add a file there.');
  // Whatever is added to a person's Health folder is one of their health files, kept by Health's rules.
  const healthPerson = i.folderId ? await healthPersonOf(folderId) : null;
  if (healthPerson) {
    if (ctx.agent) throw forbidden('An agent adds health files with health.upload_document.');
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
        .orderBy('f.root', (o) => o.asc().nullsLast())
        .orderBy('f.name', 'desc')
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
        folders: folders.map((f) => ({ ...f, files: Number(f.files), folders: Number(f.folders) })),
        files,
      };
    },
  }),
  'documents.search': action({
    summary: 'Search files and folders by name',
    area: 'documents',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ search: text(200), ...page }),
    run: async (_ctx, i) => ({
      files: await db()
        .selectFrom('documents')
        .select(['id', 'name', 'kind', 'mime', 'sizeBytes', 'folderId', 'createdAt', 'expiresOn'])
        .where('deletedAt', 'is', null)
        .where('identityDocumentId', 'is', null)
        .where('name', 'ilike', like(i.search))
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
    }),
  }),
  'documents.upload': action({
    summary: 'Add a file to an item or a folder. An item’s folder is made for it',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      name: name(200),
      contentBase64: z.base64().max(14_000_000),
      kind: z.enum(FILE_KINDS).default('other'),
      for: owner.optional(),
      folderId: id.optional(),
      expiresOn: date.optional(),
      visibility: visibility.optional(),
    }),
    ownOnly: async (_ctx, i) =>
      i.visibility === 'only_me' ||
      (await isPrivateFolder(i.folderId ?? null)) ||
      (!!i.for && (await isPrivateLink(i.for))),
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
      if (ctx.agent && i.for.type === 'person')
        throw forbidden('Agents can never add or open a person’s own family files.');
      await assertVisible(i.for);
      // Those of routine maintenance or of work done are only the ones linked to it: the folder of the car or the house has everything.
      const own = ownFolder(i.for),
        folder = (own && (await findFolder(own))) ?? null;
      const linked =
        i.for.type === 'contact'
          ? db().selectFrom('contactDocuments').select('documentId').where('contactId', '=', i.for.id)
          : db()
              .selectFrom('documentLinks')
              .select('documentId')
              .where(DOCUMENT_LINK_COLUMN[i.for.type], '=', i.for.id);
      const files = await withLinks(
        await fileLines()
          .where((eb) =>
            eb.or([...(folder ? [eb('d.folderId', '=', folder.id)] : []), eb('d.id', 'in', linked as never)]),
          )
          .orderBy('d.createdAt', 'desc')
          .execute(),
      );
      // A file linked here from elsewhere says where it lives.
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
      return {
        folder,
        files: files.map((f) => ({
          ...f,
          linked: !folder || f.folderId !== folder.id,
          home: f.folderId && homes.has(f.folderId) ? { id: f.folderId, name: homes.get(f.folderId)! } : null,
          links: f.links.filter((l) => !(l.type === i.for.type && l.id === i.for.id)),
        })),
      };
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
        own = ownFolder(i.to);
      if (own && d.folderId && d.folderId === (await findFolder(own))?.id)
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
      if (!i.visibility && i.folderId === undefined) return null;
      const d = await getDocument(i.id);
      // Before anyone is asked to approve what would then be refused.
      await mayHide(ctx, d, i);
      if (!d.healthDocumentId) await notToHealth(i.folderId);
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
    run: async (ctx, { id: did, ...i }) => {
      const d = await getDocument(did);
      if (d.kind === 'id') throw forbidden('Change an ID scan from the ID it belongs to.');
      if (d.healthDocumentId) {
        if (ctx.agent) throw forbidden('An agent changes health files with health.update_document.');
        if (i.kind || i.expiresOn !== undefined || i.visibility)
          throw invalid('Change what a health file is, or who sees it, on its Healthcare page.');
        if (i.folderId === null) throw invalid('A health file stays in its person’s Health folder.');
        await refileHealthFile(d.healthDocumentId, { name: i.name, folderId: i.folderId });
        return;
      }
      await notToHealth(i.folderId);
      await mayHide(ctx, d, i);
      if (i.folderId && (await getFolder(i.folderId)).root)
        throw invalid('Open an item, or one of your own folders, to add a file there.');
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('documents').set(set).where('id', '=', did).execute();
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
    summary: 'Add a folder',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ name: name(200), parentId: id.optional() }),
    ownOnly: (_ctx, i) => isPrivateFolder(i.parentId ?? null),
    run: async (ctx, i) => {
      if (i.parentId && (await getFolder(i.parentId)).root && (await getFolder(i.parentId)).root !== 'family')
        throw invalid('Folders here are made automatically.');
      if (i.parentId) await assertRoomBelow(i.parentId);
      await healthFolderChange(ctx, i.parentId ?? null);
      return db()
        .insertInto('folders')
        .values({ name: i.name, parentId: i.parentId ?? null })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'documents.rename_folder': action({
    summary: 'Rename a folder',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, name: name(200) }),
    ownOnly: (_ctx, i) => isPrivateFolder(i.id),
    run: async (ctx, i) => {
      if (isAutomatic(await getFolder(i.id)))
        throw invalid('This folder is named after its item. Rename the item instead.');
      await healthFolderChange(ctx, i.id);
      await db().updateTable('folders').set({ name: i.name }).where('id', '=', i.id).execute();
    },
  }),
  'documents.delete_folder': action({
    summary: 'Delete an empty folder',
    area: 'documents',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: (_ctx, i) => isPrivateFolder(i.id),
    run: async (ctx, i) => {
      const folder = await getFolder(i.id);
      if (isAutomatic(folder)) throw invalid('This folder belongs to an item.');
      if (ctx.access.documents !== 'all' && folder.createdBy !== ctx.memberId) throw forbidden();
      await healthFolderChange(ctx, i.id);
      // Seen as the whole household, so a file hidden from this person still counts.
      const { rows } = await elevate('system', () =>
        sql<{
          used: boolean;
        }>`select exists (select 1 from documents where folder_id = ${i.id} and deleted_at is null) or exists (select 1 from folders where parent_id = ${i.id} and deleted_at is null) as used`.execute(
          db(),
        ),
      );
      if (rows[0]?.used) throw conflict('Move or delete what is in this folder first.');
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

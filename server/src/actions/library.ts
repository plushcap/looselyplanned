import { randomUUID } from 'node:crypto';
import { FILE_KINDS, ID_TYPES, addMonths, daysBetween, type AssetKind, type IdType } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { recentlyReauthenticated } from '../auth/service.ts';
import { action, byId, date, given, id, like, name, page, text } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { conflict, forbidden, invalid, notFound, reauthRequired } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { audit } from '../services/audit.ts';
import { prepareUpload, type Upload } from '../services/files.ts';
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
  downloadable,
  getDocument,
  insertDocument,
  openDocument,
  lockFolders,
  placeOf,
  renameFolder,
  type Owner,
} from '../services/folders.ts';
import {
  OWNER_TYPES,
  assertVisible,
  homeOf,
  hasFolder,
  linkTask,
  ownFolder,
  shownOn,
  type Chip,
} from '../services/links.ts';
import { notify } from '../services/notify.ts';
import { changeable as changeableContact } from './contacts.ts';
import { auditId, deleteId, lastFour, numberContext } from '../services/ids.ts';
import { deleteCard } from './health-insurance.ts';
import { addHealthDocument, dropFileRecords } from './health.ts';
import { allTasksOf } from './plans.ts';
import { insertTask } from './tasks.ts';

const owner = z.strictObject({ type: z.enum(OWNER_TYPES), id });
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
/** The task to renew an ID, linked to its holder. */
async function renewalTask(
  d: {
    id: string;
    memberId: string;
    type: string;
    expiresOn: unknown;
    remindMonthsBefore: number | null;
  },
  assigneeId: string,
): Promise<string> {
  const holder = await getMember(d.memberId);
  const dueOn = d.expiresOn ? addMonths(d.expiresOn as string, -(d.remindMonthsBefore ?? 2)) : null;
  const taskId = await insertTask(
    { title: `Renew ${holder.name}’s ${ID_TYPES[d.type as IdType].toLowerCase()}`, assigneeId, dueOn },
    { identityDocumentId: d.id },
  );
  await linkTask(taskId, { type: 'person', id: holder.id });
  await db().updateTable('identityDocuments').set({ renewalTaskId: taskId }).where('id', '=', d.id).execute();
  return taskId;
}
type Doc = Awaited<ReturnType<typeof getDocument>>;
/** An ID scan is changed on its ID, and an agent changes a health file in Health, where its client was given that. */
function mayChange(ctx: Ctx, d: Doc): void {
  if (d.kind === 'id') throw forbidden('Change an ID scan from the ID it belongs to.');
  if (d.healthMemberId && ctx.agent) throw forbidden('An agent changes health files with health.update_document.');
}
const isAutomatic = (f: Record<string, unknown>): boolean =>
  !!f['root'] || Object.values(FOLDER_COLUMN).some((c) => f[c]);

const ADD_A_FILE = 'Add a file to an item or a folder. An item’s folder is made for it';
const ONE_PLACE = 'Choose a folder or an item, not both.';
/** Files as the lists show them. ID scans show only on their ID. */
const fileLines = () =>
  db()
    .selectFrom('documents as d')
    .leftJoin('members as m', 'm.id', 'd.createdBy')
    .select([
      'd.id',
      'd.name',
      'd.kind',
      'd.mime',
      'd.sizeBytes',
      'd.expiresOn',
      'd.folderId',
      'd.createdAt',
      'm.name as addedBy',
    ])
    .where('d.deletedAt', 'is', null)
    .where('d.identityDocumentId', 'is', null);
/** Where else each file shows: the items it is linked to that this person sees. */
export const linksOf = (documentIds: string[]): Promise<Map<string, Chip[]>> =>
  shownOn(
    sql`(select document_id as what, project_id, trip_id, purchase_id, asset_id, task_id, routine_id, member_id, history_id, room_id, null::uuid as contact_id
        from document_links where document_id = any(${documentIds}::uuid[])
      union all select document_id, null, null, null, null, null, null, null, null, null, contact_id
        from contact_documents where document_id = any(${documentIds}::uuid[]))`,
    documentIds,
    OWNER_TYPES,
  );
const withLinks = async <T extends { id: string }>(files: T[]): Promise<(T & { links: Chip[] })[]> => {
  const links = await linksOf(files.map((f) => f.id));
  return files.map((f) => ({ ...f, links: links.get(f.id) ?? [] }));
};
/** A file a person may link to an item: one of their Documents, never an ID scan. */
async function linkable(ctx: Ctx, did: string, to: z.infer<typeof owner>) {
  const d = await getDocument(did);
  if (d.kind === 'id') throw invalid('An ID scan stays with its ID.');
  await seesFilesOf(ctx, to);
  if (to.type === 'contact') await changeableContact(ctx, to.id);
  return d;
}
/** A folder in a person's Health folder is changed only by whoever may change that person's health records. */
const healthFolderChange = async (ctx: Ctx, folderId: string | null): Promise<void> => {
  const person = await healthPersonOf(folderId);
  if (person) requireAccess(ctx, 'health', 'change');
};
type ForItem = z.infer<typeof owner>;
/** Before anything is added for an item, or shown of it: an agent never reaches a person's own family files. */
async function seesFilesOf(ctx: Ctx, of: ForItem): Promise<void> {
  if (ctx.agent && of.type === 'person') throw forbidden('Agents can never add or open a person’s own family files.');
  await assertVisible(of);
}
/** The files of an item, by the folders they are in and the links that show them there. A task, or a part of a car, a house or other stuff, has only links. */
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
  return { folderId, healthPerson: await healthPersonOf(folderId) };
}
type Destination = Awaited<ReturnType<typeof destination>>;
/** Whether a file may go there. Asked before a person is, too, so nobody approves what is then refused. */
function mayMove(ctx: Ctx, d: Doc, to: Destination): void {
  mayChange(ctx, d);
  if ((d.healthMemberId ?? null) === to.healthPerson) return;
  if (ctx.agent) throw forbidden('An agent adds health files with health.upload_document.');
  requireAccess(ctx, 'health', 'change');
}
/**
 * Put a file in another folder, or in none. Every way of moving one comes through here. A file in a person's Health folder
 * is about their health, so moving it there, or out, makes it theirs or an ordinary file again.
 */
async function moveDocument(ctx: Ctx, d: Doc, to: Destination): Promise<void> {
  mayMove(ctx, d, to);
  const same = (d.healthMemberId ?? null) === to.healthPerson;
  // The draws and visits it was about were the other person's, or nobody's now.
  if (!same && d.healthMemberId) await dropFileRecords(d.id);
  await db()
    .updateTable('documents')
    .set({
      folderId: to.folderId,
      ...(same
        ? {}
        : to.healthPerson
          ? {
              healthMemberId: to.healthPerson,
              documentType: d.documentType ?? 'other',
              kind: 'health',
              expiresOn: null,
            }
          : { healthMemberId: null, documentType: null, kind: 'other' }),
    })
    .where('id', '=', d.id)
    .execute();
}
/** Folders next to each other: the ones people made in their order, then the ones the app keeps. */
type Beside = { id: string; name: string; root: string | null; position: number | null } & Record<string, unknown>;
const SECTIONS = ['projects', 'purchases', 'trips', 'contacts', 'autos', 'house', 'stuff', 'family', 'health'];
/** A section, then what is known by its name alone, then the items whose folders start with their day. */
const rankOf = (f: Beside): number =>
  f.root ? 1 : f['memberId'] || f['healthMemberId'] || f['assetId'] ? 2 : isAutomatic(f) ? 3 : 0;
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
  const { levels, items } = await contentsOf(i.id);
  if (i.parentId !== folder.parentId) {
    const { rows } = await sql`select 1 where ${i.parentId}::uuid in (${foldersIn(i.id)})`.execute(db());
    if (rows.length) throw invalid('A folder can’t go inside itself.');
    if (parent) await assertRoomBelow(parent.id, levels);
    const from = await placeOf(i.id),
      to = parent ? await placeOf(parent.id) : { section: null, inItem: false };
    if (items && (to.section !== from.section || to.inItem))
      throw invalid('An item’s folder stays in its section, and outside other items’ folders.');
    const person = await healthPersonOf(i.id);
    if (person !== (await healthPersonOf(i.parentId)) || (to.section === 'health') !== (from.section === 'health'))
      throw invalid('What is in a person’s Health folder stays there, and nothing else is moved in.');
    await healthFolderChange(ctx, i.id);
  }
  if (i.before && !isAutomatic(folder)) {
    const next = await elevate('system', () => getFolder(i.before!));
    if (next.id === i.id || next.parentId !== i.parentId || isAutomatic(next)) throw notFound('folder');
  }
  // It is there already, and keeps the place it was given.
  return { folder, stays: i.parentId === folder.parentId && i.before === undefined };
}
/** The folder, if this person may rename it. */
async function toRename(ctx: Ctx, fid: string) {
  const folder = await getFolder(fid);
  if (isAutomatic(folder)) throw invalid('This folder is named after its item. Rename the item instead.');
  await healthFolderChange(ctx, fid);
  return folder;
}
/** The folder, if this person may delete it. */
async function toDelete(ctx: Ctx, fid: string) {
  await lockFolders();
  const folder = await getFolder(fid);
  if (isAutomatic(folder)) throw invalid('This folder belongs to an item.');
  await healthFolderChange(ctx, fid);
  return folder;
}
type Adding = { for?: ForItem | undefined; folderId?: string | undefined };
/** Whose health file it becomes, if anyone's: what is added to a person's Health folder is kept by Health's rules. */
async function mayAdd(ctx: Ctx, i: Adding): Promise<string | null> {
  await holdFolders();
  if (i.for) await seesFilesOf(ctx, i.for);
  const person = i.folderId ? (await destination(i.folderId)).healthPerson : null;
  if (person && ctx.agent) throw forbidden('An agent adds health files with health.upload_document.');
  return person;
}
/** The item whose folder holds what is added for this one. */
async function folderFor(of: ForItem): Promise<Owner> {
  const home = await homeOf(of);
  if (!home) throw invalid('This task is for nothing with files of its own, so it has no folder.');
  return home;
}
/** Refused where a folder can't be added. An item's own may not be made yet. */
async function mayAddFolder(ctx: Ctx, i: { for?: ForItem | undefined; parentId?: string | undefined }) {
  await lockFolders();
  if (i.for) await seesFilesOf(ctx, i.for);
  const parentId = i.for
    ? (await elevate('system', async () => findFolder(await folderFor(i.for!))))?.id
    : i.parentId && (await getFolder(i.parentId)).id;
  if (!parentId) return;
  if (i.parentId && (await getFolder(i.parentId)).root === 'health')
    throw invalid('Open a person’s Health folder to add one there.');
  await assertRoomBelow(parentId);
  await healthFolderChange(ctx, parentId);
}
/** documents.upload, for a file that comes as the body of the request instead of in what the tool is sent. */
export const uploadOfBody = (open: () => Promise<Upload>) =>
  action({
    summary: ADD_A_FILE,
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ name: name(200), folderId: id.optional() }),
    consent: async (ctx, i) => (await mayAdd(ctx, i), null),
    prepare: open,
    run: addDocument,
  });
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
  },
  file: Upload,
): Promise<{ id: string }> {
  if ((i.kind === 'id') !== !!i.identityDocumentId) throw invalid('An ID scan is added to the ID it belongs to.');
  if (i.identityDocumentId && (i.for || i.folderId)) throw invalid('An ID scan stays with its ID.');
  if (i.folderId && i.for) throw invalid(ONE_PLACE);
  if (i.kind === 'id') {
    if (ctx.agent) throw forbidden('Agents can never add or open ID scans.');
    if ((await getId(i.identityDocumentId!)).type === 'health_insurance')
      throw invalid('Add a photo of each side of an insurance card on the card.');
  } else requireAccess(ctx, 'documents', 'change');
  const healthPerson = i.identityDocumentId ? null : await mayAdd(ctx, i),
    // A task for nothing with a folder keeps its files in none.
    home = i.for ? await homeOf(i.for) : null,
    folderId = home ? await ensureFolder(home) : (i.folderId ?? null);
  if (healthPerson) {
    return addHealthDocument(
      ctx,
      {
        memberId: healthPerson,
        name: i.name,
        folderId: folderId!,
        documentType: 'other',
      },
      file,
    );
  }
  const made = await insertDocument(
    {
      folderId,
      identityDocumentId: i.identityDocumentId ?? null,
      name: i.name,
      kind: i.kind ?? 'other',
      expiresOn: i.expiresOn ?? null,
    },
    file,
  );
  if (i.for && !hasFolder(i.for))
    await db()
      .insertInto('documentLinks')
      .values({
        documentId: made.id,
        [DOCUMENT_LINK_COLUMN[i.for.type as keyof typeof DOCUMENT_LINK_COLUMN]]: i.for.id,
      })
      .execute();
  return made;
}
export async function readDocument(
  ctx: Ctx,
  documentId: string,
): Promise<{ name: string; mime: string; bytes: Buffer }> {
  const d = await getDocument(documentId);
  if (d.kind === 'id') {
    if (ctx.agent) throw forbidden('Agents can never add or open ID scans.');
    // A scan shows the whole number, so it asks again who you are, as showing the number does. An insurance card is there
    // to be shown at a front desk, and shows its number without.
    if (!d.cardSide) {
      if (!recentlyReauthenticated(ctx)) throw reauthRequired();
      await auditId('id.scan_opened', ctx, d.identityDocumentId!, { documentId });
    }
  }
  return openDocument(d);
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
          'f.assetId',
          (eb) => eb.selectFrom('assets as a').select('a.kind').whereRef('a.id', '=', 'f.assetId').as('assetKind'),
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
          assetId: folder.assetId,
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
          .$if(!!of, (q) => q.where(sql<boolean>`(${of!.shown}) is not true`))
          .orderBy('createdAt', 'desc')
          .limit(i.limit)
          .offset(i.offset)
          .execute(),
        folders: await db()
          .selectFrom('folders')
          .select(['id', 'name'])
          // A person's Health folder, or one below it: a file moved there becomes a health record.
          .select(
            sql<boolean>`exists (with recursive up as (
              select p.parent_id, p.health_member_id from folders p where p.id = folders.id
              union all select p.parent_id, p.health_member_id from folders p join up on p.id = up.parent_id)
              select 1 from up where health_member_id is not null)`.as('inHealth'),
          )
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
    summary: ADD_A_FILE,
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
      })
      .refine((i) => !i.folderId || !i.for, { message: ONE_PLACE }),

    consent: async (ctx, i) => (await mayAdd(ctx, i), null),
    prepare: (ctx, i) => prepareUpload(ctx, Buffer.from(i.contentBase64, 'base64')),
    run: addDocument,
  }),
  'documents.of_item': action({
    summary:
      'The files of a project, task, trip, purchase, contact, person, car, house or other stuff, or of a room, one piece of routine maintenance or a line of the history: those in its folder and those linked to it from elsewhere',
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
              .select(['id', 'parentId', 'name', 'root', 'position', ...new Set(Object.values(FOLDER_COLUMN))])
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
      const kinds = new Map(
        (
          await db()
            .selectFrom('assets')
            .select(['id', 'kind'])
            .where('id', 'in', [...folders.flatMap((x) => x.assetId ?? []), sql<string>`null`])
            .execute()
        ).map((a) => [a.id, a.kind as AssetKind]),
      );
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
              item: type ? { type: (f.assetId && kinds.get(f.assetId)) || type, id: f[FOLDER_COLUMN[type]]! } : null,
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
      'Show a file on another project, trip, purchase, contact, person, task, car, house, room, piece of routine maintenance or line of the history as well. It stays in its folder, and still shows there',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, to: owner }),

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
      return downloadable(await getDocument(i.id), (d) => readDocument(ctx, d.id));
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
    }),

    // Before anyone is asked to approve what would then be refused.
    consent: async (ctx, i) => {
      const d = await getDocument(i.id);
      mayChange(ctx, d);
      if (i.folderId !== undefined) mayMove(ctx, d, await destination(i.folderId));
      return null;
    },
    run: async (ctx, { id: did, folderId, ...i }) => {
      const to = folderId === undefined ? undefined : await destination(folderId);
      const d = await getDocument(did);
      mayChange(ctx, d);
      // What a health file is, is said on its Healthcare page. Moved out of it as well, it is a file like any other.
      if ((to ? to.healthPerson : d.healthMemberId) && (i.kind || i.expiresOn !== undefined))
        throw invalid('Change what a health file is on its Healthcare page.');
      if (to) await moveDocument(ctx, d, to);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('documents').set(set).where('id', '=', did).execute();
    },
  }),
  'documents.move': action({
    summary: 'Move files to a folder, or to none. All of them move, or none does',
    area: 'documents',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ ids: z.array(id).min(1).max(100), folderId: id.nullable() }),

    consent: async (ctx, i) => {
      // Whoever is asked is shown so many of a list by name, and has to see each.
      if (i.ids.length > 20) throw invalid('An agent moves at most 20 files at a time.');
      const to = await destination(i.folderId);
      for (const did of new Set(i.ids)) mayMove(ctx, await getDocument(did), to);
      return null;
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

    run: async (ctx, i) => {
      const d = await getDocument(i.id);
      if (d.kind === 'id' && ctx.agent) throw forbidden('Agents can never change ID scans.');
      if (d.healthMemberId && ctx.agent) throw forbidden('An agent deletes health files with health.delete_document.');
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

    consent: async (ctx, i) => (await mayAddFolder(ctx, i), null),
    run: async (ctx, i) => {
      await mayAddFolder(ctx, i);
      const parentId = i.for ? await ensureFolder(await folderFor(i.for)) : (i.parentId ?? null);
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

    consent: async (ctx, i) => (await folderMove(ctx, i), null),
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
      // Seen whole, so one an agent can't see keeps its place.
      await elevate('system', async () => {
        const beside = (
          await db()
            .selectFrom('folders')
            .select(['id', 'name', 'root', 'position', ...new Set(Object.values(FOLDER_COLUMN))])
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

    consent: async (ctx, i) => (await toDelete(ctx, i.id), null),
    run: async (ctx, i) => {
      const folder = await toDelete(ctx, i.id);
      const up = folder.parentId ? await getFolder(folder.parentId) : null;
      // Whole: an agent may not see all that is in it.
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
/** Every ID but an insurance card, which has a form and actions of its own. */
type FormId = Exclude<IdType, 'health_insurance'>;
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
} satisfies Record<FormId, z.ZodObject>;
const idType = z.enum(Object.keys(ID_FIELDS) as [FormId, ...FormId[]]);
const idFields = {
  number: text(40).nullable(),
  fields: z.record(z.string(), z.unknown()),
  issuedOn: date.nullable(),
  expiresOn: date.nullable(),
  remindMonthsBefore: z.number().int().min(0).max(24).nullable(),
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
/** The ID, held until this is done, so two never make a task for it at once. Not FOR UPDATE: finishing a
 * task made for it holds its key, for the next turn. */
const holdId = async (iid: string) =>
  (await db()
    .selectFrom('identityDocuments')
    .selectAll()
    .where('id', '=', iid)
    .where('deletedAt', 'is', null)
    .forNoKeyUpdate()
    .executeTakeFirst()) ??
  (() => {
    throw notFound('ID');
  })();
const fieldsContext = (iid: string) => `identity_documents.fields:${iid}`;
const sealFields = (type: string, iid: string, fields: unknown): string => {
  const parsed = ID_FIELDS[type as FormId].safeParse(fields);
  if (!parsed.success)
    throw invalid(
      `Check ${parsed.error.issues[0]!.path.join('.') || 'the details'}: ${parsed.error.issues[0]!.message}`,
    );
  return seal(JSON.stringify(parsed.data), fieldsContext(iid));
};
const sealNumber = (type: string, iid: string, number: string | null | undefined) => {
  const clean = number?.trim();
  // Four characters of a very short number would be most of it.
  return clean
    ? { numberSealed: seal(clean, numberContext(type, iid)), numberLast4: lastFour(clean) }
    : { numberSealed: null, numberLast4: null };
};
/** What anyone may read of IDs. For an agent: type, holder and expiry, and for Social Security only that it exists. */
export async function listIds(ctx: Ctx, memberId?: string) {
  const now = await today();
  const rows = await db()
    .selectFrom('identityDocuments as i')
    .innerJoin('members as m', 'm.id', 'i.memberId')
    .leftJoin('insurancePlans as p', 'p.id', 'i.planId')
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
      'p.insurer',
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
    ({ numberLast4, numberSealed, fieldsSealed, issuedOn, renewalTaskId, remindMonthsBefore, insurer, ...r }) => {
      const label = insurer ? `${insurer} ${ID_TYPES.health_insurance.toLowerCase()}` : ID_TYPES[r.type as IdType];
      if (ctx.agent)
        return r.type === 'social_security'
          ? { type: r.type, label, memberId: r.memberId, holder: r.holder }
          : { ...r, label };
      // Two 'Other' IDs are told apart by the name they were given.
      const named =
        r.type === 'other' && fieldsSealed
          ? (JSON.parse(openSealed(fieldsSealed, fieldsContext(r.id)).toString()) as { label?: string }).label
          : undefined;
      return {
        ...r,
        label: named || label,
        hasNumber: !!numberSealed,
        issuedOn,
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
 * invitations. Never an agent (the database holds to all of this, too:
 * `guard_profile_email`). Someone else changing it is logged and told.
 */
async function changeEmail(ctx: Ctx, m: { id: string }, email: string | null): Promise<void> {
  if ((!ctx.agent && m.id === ctx.memberId) || !(await isNewEmail(m.id, email))) return;
  if (ctx.agent) throw forbidden(NOT_BY_AGENT);
  if (ctx.access.settings !== 'all') throw forbidden('Each person changes their own email address, or the Owner does.');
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
    area: 'family',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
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
        ids: await listIds(ctx, m.id),
        tasks: await allTasksOf(ctx, 'person', m.id),
        folder: folder ?? null,
      };
    },
  }),
  'family.update_profile': action({
    summary: 'Change a person’s profile',
    area: 'family',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(profileFields).partial().shape }),

    // Before anyone is asked to approve what would then be refused.
    consent: async (_ctx, i) => {
      if (i.email !== undefined && (await isNewEmail(i.id, i.email))) throw forbidden(NOT_BY_AGENT);
      return null;
    },
    run: async (ctx, { id: mid, name: newName, tint, ...i }) => {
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
      const open =
        d.renewalTaskId &&
        // An agent may not see tasks. Only that there is one comes back.
        (await elevate('system', () =>
          db()
            .selectFrom('tasks')
            .select('id')
            .where('id', '=', d.renewalTaskId)
            .where('deletedAt', 'is', null)
            .where('completedAt', 'is', null)
            .executeTakeFirst(),
        ));
      if (open) throw conflict('There is already a task to renew this.');
      return { id: await renewalTask(d, i.assigneeId ?? ctx.memberId) };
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
        ? (JSON.parse(openSealed(fieldsSealed, fieldsContext(d.id)).toString()) as Record<string, unknown>)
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
      await getMember(i.memberId);
      const iid = randomUUID();
      await db()
        .insertInto('identityDocuments')
        .values({
          id: iid,
          memberId: i.memberId,
          type: i.type,
          ...sealNumber(i.type, iid, i.number),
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
        })
        .execute();
      await auditId('id.added', ctx, iid, { type: i.type });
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
      if (d.type === 'health_insurance') throw invalid('Change an insurance card on the card.');
      if (d.type === 'social_security' && i.expiresOn) throw invalid('A Social Security card doesn’t expire.');
      const set = {
        ...given(i),
        ...(number === undefined ? {} : sealNumber(d.type, iid, number)),
        ...(fields === undefined ? {} : { fieldsSealed: sealFields(d.type, iid, fields) }),
      };
      if (Object.keys(set).length) await db().updateTable('identityDocuments').set(set).where('id', '=', iid).execute();
      await auditId('id.changed', ctx, iid);
    },
  }),
  'ids.delete': action({
    summary: 'Delete an ID and its scans',
    area: 'family',
    effect: 'delete',
    mcp: 'app_only',
    input: byId,
    run: async (ctx, i) => {
      if ((await getId(i.id)).type === 'health_insurance') await deleteCard(ctx, i.id);
      else await deleteId(ctx, i.id);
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
      await auditId('id.revealed', ctx, d.id, { type: d.type });
      return {
        value: openSealed(d.numberSealed, numberContext(d.type, d.id)).toString(),
      };
    },
  }),
};

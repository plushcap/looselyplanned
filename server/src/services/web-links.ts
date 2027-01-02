import { ASSET_KINDS, type Area } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { id, like, text } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { conflict, forbidden, notFound } from '../core/errors.ts';
import { db, elevate } from '../db/db.ts';
import { DOCUMENT_LINK_COLUMN as COLUMN } from './folders.ts';
import { assertVisible, homeOf, shownOn, type Chip } from './links.ts';
import { url } from './parts.ts';

/**
 * Videos and pages. Each is kept once, and can be on many things. It shows to whoever sees one of them, and to nobody
 * once it is on none. What a person sees it on is not all it is on: what goes for all of them is settled in `elevate`.
 */
const TYPES = ['project', 'purchase', 'trip', 'task', ...ASSET_KINDS, 'routine'] as const;
type Type = (typeof TYPES)[number];
/** What a link can be on. */
export const linkPlace = z.strictObject({ type: z.enum(TYPES), id });
type Place = z.output<typeof linkPlace>;
export const linkFields = { title: text(200).trim().describe('What it is, such as How to change the filter.'), url };
type Page = { title: string; url: string };
/** With a new item, which has none yet. */
export const webLinks = z
  .array(z.strictObject({ title: linkFields.title.default(''), url }))
  .max(30)
  .describe('Videos and pages about it, such as on YouTube.');
/** The most on one thing. */
const MOST = 100;

const AREA: Record<string, Area> = {
  project: 'projects',
  purchase: 'purchases',
  trip: 'trips',
  task: 'tasks',
  auto: 'autos',
  house: 'stuff',
  stuff: 'stuff',
};
const TABLE = {
  project: 'projects',
  purchase: 'purchases',
  trip: 'trips',
  task: 'tasks',
  auto: 'assets',
  house: 'assets',
  stuff: 'assets',
  routine: 'routines',
} as const;
/** It has to be there, and this person's to change. It stays so until the transaction ends. */
export async function mayLink(ctx: Ctx, to: Place): Promise<void> {
  // Routine maintenance is changed by whoever may change what it is for.
  requireAccess(ctx, AREA[to.type === 'routine' ? (await homeOf(to))!.type : to.type]!, 'change');
  await assertVisible(to);
  // To hold it takes what it takes to change it, so its policies answer too.
  const { rows } = await sql`select id from ${sql.table(TABLE[to.type])} where id = ${to.id} for no key update`.execute(
    db(),
  );
  if (!rows.length) throw forbidden();
}

/** What each of these links is on, of what this person sees: through any of what joins them to it, or only some. */
const placesOf = (linkIds: string[], joins?: string[]): Promise<Map<string, Chip[]>> =>
  shownOn(
    sql`(select link_id as what, project_id, purchase_id, trip_id, asset_id, task_id, routine_id
      from web_link_items where link_id = any(${linkIds}::uuid[]) ${joins ? sql`and id = any(${joins}::uuid[])` : sql``})`,
    linkIds,
    TYPES,
  );
export interface WebLink extends Page {
  id: string;
  on: Chip[];
}
/** The links on each of these, in the order they were put there. */
export async function linksOfEach(type: Type, ids: string[]): Promise<Map<string, WebLink[]>> {
  const map = new Map<string, WebLink[]>();
  if (!ids.length) return map;
  const rows = await db()
      .selectFrom('webLinkItems as i')
      .innerJoin('webLinks as l', 'l.id', 'i.linkId')
      .select(['l.id', 'l.title', 'l.url', `i.${COLUMN[type]} as of`])
      .where(`i.${COLUMN[type]}`, 'in', ids)
      .orderBy('i.id')
      .execute(),
    on = await placesOf([...new Set(rows.map((r) => r.id))]);
  for (const { of, ...l } of rows) map.set(of!, [...(map.get(of!) ?? []), { ...l, on: on.get(l.id) ?? [] }]);
  return map;
}
export const linksOn = async (type: Type, itemId: string): Promise<WebLink[]> =>
  (await linksOfEach(type, [itemId])).get(itemId) ?? [];

/** Saved links, newest first, each on something that isn't deleted. */
export async function savedLinks(i: {
  search?: string | undefined;
  notOn?: Place | undefined;
  limit: number;
  offset: number;
}): Promise<WebLink[]> {
  const words = (i.search ?? '').trim().split(/\s+/).filter(Boolean).map(like);
  const { rows } = await sql<Page & { id: string }>`select l.id, l.title, l.url from web_links l
    where exists (select 1 from web_link_items i left join routines r on r.id = i.routine_id where i.link_id = l.id and (
      exists (select 1 from projects x where x.id = i.project_id and x.deleted_at is null)
      or exists (select 1 from trips x where x.id = i.trip_id and x.deleted_at is null)
      or exists (select 1 from purchases x where x.id = i.purchase_id and x.deleted_at is null)
      or exists (select 1 from tasks x where x.id = i.task_id and x.deleted_at is null)
      or exists (select 1 from assets x where x.id in (i.asset_id, r.asset_id) and x.deleted_at is null)))
    and (l.title || ' ' || l.url) ilike all(${words}::text[])
    ${i.notOn ? sql`and not exists (select 1 from web_link_items i join web_links o on o.id = i.link_id where o.url = l.url and o.title = l.title and i.${sql.ref(COLUMN[i.notOn.type])} = ${i.notOn.id})` : sql``}
    order by l.id desc limit ${i.limit} offset ${i.offset}`.execute(db());
  const on = await placesOf(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, on: on.get(r.id) ?? [] }));
}

/** A link they see, which is one on something they see. */
export async function getLink(linkId: string): Promise<Page> {
  const l = await db().selectFrom('webLinks').select(['title', 'url']).where('id', '=', linkId).executeTakeFirst();
  if (!l) throw notFound('link');
  return l;
}
/** What they see it on. */
export async function linkIsOn(linkId: string, joins?: string[]): Promise<Chip[]> {
  return (await placesOf([linkId], joins)).get(linkId) ?? [];
}
/** Nobody puts it on anything else, changes it or takes it off until the transaction ends. */
const holdLink = (linkId: string): Promise<unknown> =>
  elevate('system', () => db().selectFrom('webLinks').select('id').where('id', '=', linkId).forUpdate().execute());
/** Refuses what has as many links as it can, or this page with this title already, other than as `linkId`. */
export async function mayAdd(to: Place, page: Page, linkId?: string): Promise<void> {
  const rows = await db()
    .selectFrom('webLinkItems as i')
    .innerJoin('webLinks as l', 'l.id', 'i.linkId')
    .select(['l.id', 'l.title', 'l.url'])
    .where(`i.${COLUMN[to.type]}`, '=', to.id)
    .execute();
  // There already, it has nothing to add.
  if (rows.some((l) => l.id === linkId)) return;
  if (rows.some((l) => l.url === page.url && l.title === page.title)) throw conflict('That link is already here.');
  if (rows.length >= MOST) throw conflict(`That has ${MOST} links already. Take one off first.`);
}
/** Refuses a link they don't see, or that can't go there. It stays as it is until the transaction ends. */
export async function mayPutOn(linkId: string, to: Place): Promise<void> {
  await holdLink(linkId);
  await mayAdd(to, await getLink(linkId), linkId);
}
/** Put a link they see on something. */
export async function putOn(linkId: string, to: Place): Promise<void> {
  await mayPutOn(linkId, to);
  await db()
    .insertInto('webLinkItems')
    .values({ linkId, [COLUMN[to.type]]: to.id })
    .onConflict((oc) => oc.doNothing())
    .execute();
}
/** Put a page on something they may change: the one saved already, when they see the same page with the same title. */
export async function addLink(to: Place, { title, url: page }: Page): Promise<{ id: string }> {
  const saved = () => db().selectFrom('webLinks').select('id').where('url', '=', page).where('title', '=', title);
  const had = await saved().orderBy('id').executeTakeFirst();
  if (had) {
    await holdLink(had.id);
    // It may have gone, or become another page, while this waited for it.
    if (await saved().where('id', '=', had.id).executeTakeFirst()) {
      await putOn(had.id, to);
      return had;
    }
  }
  // Nobody sees a link that is on nothing yet, so the two are written together.
  return elevate('system', async () => {
    const l = await db().insertInto('webLinks').values({ title, url: page }).returning('id').executeTakeFirstOrThrow();
    await db()
      .insertInto('webLinkItems')
      .values({ linkId: l.id, [COLUMN[to.type]]: to.id })
      .execute();
    return l;
  });
}
/** Those a new item comes with. */
export async function addLinks(to: Place, pages: Page[] | undefined): Promise<void> {
  if (!pages?.length) return;
  // Those saved already are held in one order, so two people adding the same ones at once wait in turn.
  await elevate('system', () =>
    db()
      .selectFrom('webLinks')
      .select('id')
      .where('url', 'in', [...new Set(pages.map((p) => p.url))])
      .orderBy('id')
      .forUpdate()
      .execute(),
  );
  for (const p of pages) await addLink(to, p);
}

/** What joins a link to each thing it is on that this person may change, held as it is. */
export async function mineOf(linkId: string): Promise<string[]> {
  await holdLink(linkId);
  const mine = await db().selectFrom('webLinkItems').select('id').where('linkId', '=', linkId).forUpdate().execute();
  if (!mine.length) {
    // It may have gone while this waited for it.
    await getLink(linkId);
    throw forbidden('This link is only on things you can’t change.');
  }
  return mine.map((r) => r.id);
}
/**
 * Change a link wherever it is that this person may change it. On anything else it stays as it was: what they can't
 * change, or don't even see, isn't changed from here.
 */
export async function changeLink(linkId: string, set: Partial<Page>): Promise<{ id: string }> {
  const mine = await mineOf(linkId),
    was = await getLink(linkId);
  // Saved as it was, it stays the one link it is.
  if ((set.title ?? was.title) === was.title && (set.url ?? was.url) === was.url) return { id: linkId };
  return elevate('system', async () => {
    const all = await db().selectFrom('webLinkItems').select('id').where('linkId', '=', linkId).execute();
    if (all.length === mine.length) {
      await db().updateTable('webLinks').set(set).where('id', '=', linkId).execute();
      return { id: linkId };
    }
    const l = await db()
      .insertInto('webLinks')
      .values({ ...was, ...set })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db().updateTable('webLinkItems').set({ linkId: l.id }).where('id', 'in', mine).execute();
    return l;
  });
}
/** Whether it is on one thing alone, seen or not, which stays so until the transaction ends. What is deleted doesn't count. */
export async function onOneThing(linkId: string): Promise<boolean> {
  await holdLink(linkId);
  return (await elevate('system', () => linkIsOn(linkId))).length === 1;
}
/** Take a link off something. One that is then on nothing is deleted. */
export async function takeOff(linkId: string, from: Place): Promise<void> {
  await holdLink(linkId);
  const { numDeletedRows } = await db()
    .deleteFrom('webLinkItems')
    .where('linkId', '=', linkId)
    .where(COLUMN[from.type], '=', from.id)
    .executeTakeFirst();
  if (!numDeletedRows) throw notFound('link');
  await elevate('system', () =>
    db()
      .deleteFrom('webLinks as l')
      .where('l.id', '=', linkId)
      .where((eb) =>
        eb.not(eb.exists(eb.selectFrom('webLinkItems as i').select('i.id').whereRef('i.linkId', '=', 'l.id'))),
      )
      .execute(),
  );
}

import type { Area } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { id, like, text } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { conflict, forbidden, notFound } from '../core/errors.ts';
import { db, elevate } from '../db/db.ts';
import { assertVisible, homeOf, shownOn, type Chip } from './links.ts';
import { url } from './parts.ts';

/**
 * Videos and pages. Each is kept once, and can be on many things. It shows to whoever sees one of them, and to nobody
 * once it is on none. What a person sees it on is not all it is on: what goes for all of them is settled in `elevate`.
 */
const COLUMN = {
  project: 'projectId',
  purchase: 'purchaseId',
  trip: 'tripId',
  auto: 'autoId',
  routine: 'routineId',
} as const;
type Type = keyof typeof COLUMN;
const TYPES = Object.keys(COLUMN) as Type[];
/** What a link can be on. A house is a purchase. */
export const linkPlace = z.strictObject({
  type: z.enum(['project', 'purchase', 'trip', 'auto', 'routine']).describe('A house is a purchase.'),
  id,
});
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

const AREA: Record<string, Area> = { project: 'projects', purchase: 'purchases', trip: 'trips', auto: 'autos' };
const TABLE = {
  project: 'projects',
  purchase: 'purchases',
  trip: 'trips',
  auto: 'autos',
  routine: 'routines',
} as const;
/** It has to be there, and this person's to change. It stays so until the transaction ends. */
export async function mayLink(ctx: Ctx, to: Place): Promise<void> {
  // Routine maintenance is changed by whoever may change its car or its house.
  requireAccess(ctx, AREA[(await homeOf(to)).type]!, 'all');
  await assertVisible(to);
  // To hold it takes what it takes to change it, so its policies answer too.
  const { rows } = await sql`select id from ${sql.table(TABLE[to.type])} where id = ${to.id} for no key update`.execute(
    db(),
  );
  if (!rows.length) throw forbidden();
}

/** What each of these links is on, of what this person sees. */
const placesOf = (linkIds: string[]): Promise<Map<string, Chip[]>> =>
  shownOn(
    sql`(select link_id as what, project_id, purchase_id, trip_id, auto_id, routine_id
      from web_link_items where link_id = any(${linkIds}::uuid[]))`,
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
  const live = sql.join(
    TYPES.filter((t) => t !== 'routine').map(
      (t) => sql`select 1 from ${sql.table(TABLE[t])} x where x.id = i.${sql.ref(COLUMN[t])} and x.deleted_at is null`,
    ),
    sql` union all `,
  );
  const words = (i.search ?? '').trim().split(/\s+/).filter(Boolean).map(like);
  const { rows } = await sql<Page & { id: string }>`select l.id, l.title, l.url from web_links l
    where exists (select 1 from web_link_items i where i.link_id = l.id and exists (${live}
      union all select 1 from routines r left join autos a on a.id = r.auto_id left join purchases h on h.id = r.purchase_id
        where r.id = i.routine_id and coalesce(a.id, h.id) is not null and coalesce(a.deleted_at, h.deleted_at) is null))
    and (l.title || ' ' || l.url) ilike all(${words}::text[])
    ${i.notOn ? sql`and not exists (select 1 from web_link_items i where i.link_id = l.id and i.${sql.ref(COLUMN[i.notOn.type])} = ${i.notOn.id})` : sql``}
    order by l.id desc limit ${i.limit} offset ${i.offset}`.execute(db());
  const on = await placesOf(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, on: on.get(r.id) ?? [] }));
}

export async function getLink(linkId: string): Promise<WebLink> {
  const l = await db().selectFrom('webLinks').selectAll().where('id', '=', linkId).executeTakeFirst();
  if (!l) throw notFound('link');
  return { id: l.id, title: l.title, url: l.url, on: (await placesOf([l.id])).get(l.id) ?? [] };
}
/** Nobody puts it on anything else, changes it or takes it off until the transaction ends. */
const holdLink = (linkId: string): Promise<unknown> =>
  elevate('system', () => db().selectFrom('webLinks').select('id').where('id', '=', linkId).forUpdate().execute());
/** Put a link they see on something. False when it is there already. */
export async function putOn(linkId: string, to: Place): Promise<boolean> {
  await holdLink(linkId);
  await getLink(linkId);
  await assertRoom(to);
  const { numInsertedOrUpdatedRows: n } = await db()
    .insertInto('webLinkItems')
    .values({ linkId, [COLUMN[to.type]]: to.id })
    .onConflict((oc) => oc.doNothing())
    .executeTakeFirst();
  return !!n;
}
async function assertRoom(to: Place): Promise<void> {
  const { n } = await db()
    .selectFrom('webLinkItems')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where(COLUMN[to.type], '=', to.id)
    .executeTakeFirstOrThrow();
  if (Number(n) >= MOST) throw conflict(`That has ${MOST} links already. Take one off first.`);
}
/** Put a page on something they may change: the one saved already, when they see the same page with the same title. */
export async function addLink(to: Place, { title, url: page }: Page): Promise<{ id: string; added: boolean }> {
  const saved = await db()
    .selectFrom('webLinks')
    .select('id')
    .where('url', '=', page)
    .where('title', '=', title)
    .orderBy('id')
    .executeTakeFirst();
  if (saved) return { id: saved.id, added: await putOn(saved.id, to) };
  await assertRoom(to);
  // Nobody sees a link that is on nothing yet, so the two are written together.
  return elevate('system', async () => {
    const l = await db().insertInto('webLinks').values({ title, url: page }).returning('id').executeTakeFirstOrThrow();
    await db()
      .insertInto('webLinkItems')
      .values({ linkId: l.id, [COLUMN[to.type]]: to.id })
      .execute();
    return { id: l.id, added: true };
  });
}
/** Those a new item comes with. */
export async function addLinks(to: Place, pages: Page[] | undefined): Promise<void> {
  for (const p of pages ?? []) await addLink(to, p);
}

/** What joins a link to each thing it is on that this person may change, held as it is. */
export async function mineOf(linkId: string): Promise<string[]> {
  await holdLink(linkId);
  const mine = await db().selectFrom('webLinkItems').select('id').where('linkId', '=', linkId).forUpdate().execute();
  // It may have gone while this waited for it.
  if (!mine.length && (await getLink(linkId))) throw forbidden('This link is only on things you can’t change.');
  return mine.map((r) => r.id);
}
/**
 * Change a link wherever it is that this person may change it. On anything else it stays as it was: what they can't
 * change, or don't even see, isn't changed from here.
 */
export async function changeLink(linkId: string, set: Partial<Page>): Promise<{ id: string }> {
  const was = await getLink(linkId);
  const mine = await mineOf(linkId);
  return elevate('system', async () => {
    const all = await db().selectFrom('webLinkItems').select('id').where('linkId', '=', linkId).execute();
    if (all.length === mine.length) {
      if (Object.keys(set).length) await db().updateTable('webLinks').set(set).where('id', '=', linkId).execute();
      return { id: linkId };
    }
    const l = await db()
      .insertInto('webLinks')
      .values({ title: was.title, url: was.url, ...set })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db().updateTable('webLinkItems').set({ linkId: l.id }).where('id', 'in', mine).execute();
    return l;
  });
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

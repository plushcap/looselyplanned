import { createHash } from 'node:crypto';
import { withScheme } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { cents, given, id, name, text, type WholeList } from '../core/action.ts';
import { conflict, invalid } from '../core/errors.ts';
import { db } from '../db/db.ts';

/**
 * What a car, a house or other stuff keeps of its own: the parts it takes, its sizes and specs, and what a piece of routine
 * maintenance uses. Whoever calls these has held it.
 */
export interface Keeper {
  id: string;
  /** The house it is in. The parts of what is in a house are on the house's shelf, where they are bought and kept. */
  homeId: string | null;
}
/** Where its parts may be: with it, or in the house it is in. */
const shelvesOf = (o: Keeper): string[] => (o.homeId ? [o.id, o.homeId] : [o.id]);

/** A page to open, never anything a browser would run. */
export const url = z
  .string()
  .max(2000)
  .transform(withScheme)
  .pipe(z.url({ protocol: /^https?$/, error: 'Use a link that starts with http:// or https://.' }));
/** The most of one thing at a time. */
const MOST = 1000;
const count = z.number().int().min(1).max(MOST).default(1);
export const needs = z.strictObject({ kind: name(), quantity: count });
export const used = z.strictObject({ partId: id, quantity: count });
export const partFields = {
  kind: name().describe('What it is, such as Oil filter. Parts of one kind stand in for each other.'),
  name: name(160).describe('Brand and name.'),
  partNo: text(120),
  notes: text(1000),
  onHand: z.number().int().min(0).max(10_000).describe('How many are on the shelf.'),
  isUsual: z.boolean().describe('Whether it is the one of its kind reached for first.'),
  stores: z
    .array(z.strictObject({ name: name(80), url, priceCents: cents.nullable().default(null) }))
    .max(20)
    .describe('Where to buy it. The whole list, in order.'),
};
export const specFields = {
  version: z.string().max(50).describe('The specsVersion of what these were changed from.'),
  cards: z
    .array(
      z.strictObject({
        id: id.optional(),
        name: name(80),
        lines: z.array(z.strictObject({ id: id.optional(), name: name(80), value: text(300).default('') })).max(100),
      }),
    )
    .max(50),
};
export const lower = (s: string): string => s.trim().toLowerCase();

// ── Parts ────────────────────────────────────────────────────────────────────────────
/** A kind of part by its name, one of its own before the house's. Added to the shelf if it is new. */
async function kindNamed(o: Keeper, kind: string): Promise<{ id: string; assetId: string }> {
  const find = () =>
    db()
      .selectFrom('partKinds')
      .select(['id', 'assetId'])
      .where('assetId', 'in', shelvesOf(o))
      .where(sql`lower(name)`, '=', lower(kind))
      .orderBy(sql`asset_id = ${o.id}`, 'desc')
      .executeTakeFirst();
  const there = await find();
  if (there) return there;
  await db()
    .insertInto('partKinds')
    .values({ assetId: o.homeId ?? o.id, name: kind })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return (await find())!;
}
/** Whether routine maintenance takes any parts or supplies. */
export const usesParts = async (routineId: string): Promise<boolean> =>
  !!(await db().selectFrom('routineParts').select('id').where('routineId', '=', routineId).limit(1).executeTakeFirst());
/** The kinds of part a routine uses, and where each goes. */
export async function setNeeds(
  o: Keeper,
  routineId: string,
  list: { kind: string; quantity: number; place?: string }[] | undefined,
): Promise<void> {
  if (!list) return;
  await db().deleteFrom('routineParts').where('routineId', '=', routineId).execute();
  const rows = new Map<string, { kindId: string; place: string; quantity: number }>();
  for (const p of list) {
    const kindId = (await kindNamed(o, p.kind)).id,
      place = p.place?.trim() ?? '';
    const key = `${kindId} ${place}`,
      quantity = Math.min(MOST, p.quantity + (rows.get(key)?.quantity ?? 0));
    rows.set(key, { kindId, place, quantity });
  }
  if (rows.size)
    await db()
      .insertInto('routineParts')
      .values([...rows.values()].map((r) => ({ routineId, ...r })))
      .execute();
}
/** What routines need of each kind of part, and how many there are of it. */
export const needsOf = async (routineIds: string[]) =>
  (
    await db()
      .selectFrom('routineParts as l')
      .innerJoin('partKinds as k', 'k.id', 'l.kindId')
      .select((eb) => [
        'l.routineId',
        'l.kindId',
        'k.name as kind',
        'l.place',
        'l.quantity',
        eb
          .selectFrom('parts as p')
          .select((e) => e.fn.sum('p.onHand').as('n'))
          .whereRef('p.kindId', '=', 'k.id')
          .as('onHand'),
      ])
      .where('l.routineId', 'in', routineIds)
      .orderBy('l.id')
      .execute()
  ).map((n) => ({ ...n, onHand: Number(n.onHand ?? 0) }));

/** One need of a routine by what tells it from its others, for `dropsAny`. */
export const needKey = (n: { kind: string; place?: string }): string => `${lower(n.kind)} ${n.place?.trim() ?? ''}`;
export const needKeys = async (routineId: string): Promise<string[]> =>
  (
    await db()
      .selectFrom('routineParts as l')
      .innerJoin('partKinds as k', 'k.id', 'l.kindId')
      .select(['k.name as kind', 'l.place'])
      .where('l.routineId', '=', routineId)
      .execute()
  ).map(needKey);

async function setStores(
  assetId: string,
  partId: string,
  stores: { name: string; url: string; priceCents: number | null }[] | undefined,
): Promise<void> {
  if (!stores) return;
  await db().deleteFrom('partStores').where('partId', '=', partId).execute();
  if (stores.length)
    await db()
      .insertInto('partStores')
      .values(stores.map((s, position) => ({ assetId, partId, ...s, position })))
      .execute();
}
export const storeUrls = async (partId: string): Promise<string[]> =>
  (await db().selectFrom('partStores').select('url').where('partId', '=', partId).execute()).map((s) => s.url);
/** One usual of each kind: naming another takes it from the last. */
const clearUsual = (kindId: string, but: string | null) =>
  db()
    .updateTable('parts')
    .set({ isUsual: false })
    .where('kindId', '=', kindId)
    .where('isUsual', '=', true)
    .$if(!!but, (q) => q.where('id', '!=', but!))
    .execute();
type Fields = { [K in keyof typeof partFields]?: z.output<(typeof partFields)[K]> | undefined } & {
  /** The thing in the house that a part on its shelf is for. */
  applianceId?: string | null | undefined;
};
export async function createPart(
  o: Keeper,
  { kind, stores, ...i }: Fields & { kind: string; name: string },
): Promise<{ id: string }> {
  const { id: kindId, assetId } = await kindNamed(o, kind);
  const others = await db().selectFrom('parts').select('id').where('kindId', '=', kindId).limit(1).executeTakeFirst();
  // The first of its kind is the usual one until another is.
  const isUsual = i.isUsual ?? !others;
  if (isUsual) await clearUsual(kindId, null);
  const row = await db()
    .insertInto('parts')
    .values({
      ...given(i),
      assetId,
      kindId,
      name: i.name,
      isUsual,
      // One on the house's shelf says which of its things it is for.
      ...(assetId === o.id ? {} : { applianceId: o.id }),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await setStores(assetId, row.id, stores);
  return row;
}
/** It stays on the shelf it is on. */
export async function updatePart(partId: string, { kind, stores, ...i }: Fields): Promise<void> {
  const was = await db()
    .selectFrom('parts')
    .select(['assetId', 'kindId', 'isUsual'])
    .where('id', '=', partId)
    .executeTakeFirstOrThrow();
  const kindId = kind === undefined ? was.kindId : (await kindNamed({ id: was.assetId, homeId: null }, kind)).id,
    isUsual = i.isUsual ?? (kindId === was.kindId && was.isUsual);
  if (isUsual) await clearUsual(kindId, partId);
  await db()
    .updateTable('parts')
    .set({ ...given(i), kindId, isUsual })
    .where('id', '=', partId)
    .execute();
  await setStores(was.assetId, partId, stores);
}
/** Something leaves a house, and takes what the house's shelf had for it: its parts, and the kinds its maintenance needs. */
export async function takeParts(assetId: string, homeId: string): Promise<void> {
  const mine = sql`select id from routines where asset_id = ${assetId}`;
  const { rows: kinds } = await sql<{
    id: string;
    name: string;
  }>`select k.id, k.name from part_kinds k where k.asset_id = ${homeId} and (
      exists (select 1 from parts p where p.kind_id = k.id and p.appliance_id = ${assetId})
      or exists (select 1 from routine_parts n where n.kind_id = k.id and n.routine_id in (${mine}))) order by k.id`.execute(
    db(),
  );
  for (const k of kinds) {
    const { id: own } = await kindNamed({ id: assetId, homeId: null }, k.name);
    await sql`update parts set asset_id = ${assetId}, kind_id = ${own}, appliance_id = null,
        is_usual = is_usual and not exists (select 1 from parts u where u.kind_id = ${own} and u.is_usual)
      where kind_id = ${k.id} and appliance_id = ${assetId}`.execute(db());
    await sql`update routine_parts n set kind_id = ${own} where n.kind_id = ${k.id} and n.routine_id in (${mine})
      and not exists (select 1 from routine_parts x where x.routine_id = n.routine_id and x.kind_id = ${own} and x.place = n.place)`.execute(
      db(),
    );
    await sql`delete from part_kinds k where k.id = ${k.id} and not exists (select 1 from parts where kind_id = k.id)
      and not exists (select 1 from routine_parts where kind_id = k.id)`.execute(db());
  }
}
/** The parts of these kinds someone would buy: the usual first, with where to get each. */
export async function partsOf(kindIds: string[]) {
  if (!kindIds.length) return [];
  const parts = await db()
      .selectFrom('parts')
      .select(['id', 'assetId', 'kindId', 'name', 'partNo', 'notes', 'onHand', 'isUsual', 'applianceId'])
      .where('kindId', 'in', kindIds)
      .orderBy('isUsual', 'desc')
      .orderBy('id')
      .execute(),
    stores = await db()
      .selectFrom('partStores as s')
      .innerJoin('parts as p', 'p.id', 's.partId')
      .select(['s.id', 's.partId', 's.name', 's.url', 's.priceCents'])
      .where('p.kindId', 'in', kindIds)
      .orderBy('s.position')
      .execute();
  return parts.map((p) => ({
    ...p,
    stores: stores.filter((s) => s.partId === p.id).map(({ partId: _p, ...s }) => s),
  }));
}
/**
 * Every kind of part, by name, with those that are of it: a house's with those of what is in it, and for a thing in a
 * house, what the house has for it too.
 */
export async function kindsOf(o: Keeper & { kind: string }) {
  const { rows: kinds } = await sql<{ id: string; assetId: string; name: string }>`
      select k.id, k.asset_id as "assetId", k.name from part_kinds k where k.asset_id = ${o.id}
      ${
        o.kind === 'house'
          ? sql`or k.asset_id in (select id from assets where home_id = ${o.id} and deleted_at is null)`
          : sql`or (k.asset_id = ${o.homeId}::uuid and (
              exists (select 1 from parts p where p.kind_id = k.id and p.appliance_id = ${o.id})
              or exists (select 1 from routine_parts n join routines r on r.id = n.routine_id where n.kind_id = k.id and r.asset_id = ${o.id})))`
      } order by lower(k.name), k.id`.execute(db()),
    parts = await partsOf(kinds.map((k) => k.id));
  return kinds.map((k) => ({
    ...k,
    parts: parts
      .filter((p) => p.kindId === k.id && (o.kind === 'house' || !p.applianceId || p.applianceId === o.id))
      .map(({ kindId: _k, assetId: _a, ...p }) => p),
  }));
}
/**
 * What some work used of each part, against what it `were` written to have used, and the shelf with it: only what differs
 * is taken off it or put back. The answer is what to write.
 */
export async function settleShelf(
  o: Keeper,
  were: { id: string; partId: string | null; place?: string; quantity: number; taken: number }[],
  list: { partId: string; place?: string; quantity: number }[],
) {
  const key = (p: { partId: string | null; place?: string }) => `${p.partId} ${p.place ?? ''}`,
    wanted = new Map<string, (typeof list)[number]>(),
    gone: string[] = [],
    changed: { id: string; quantity: number; taken: number }[] = [],
    added: { partId: string; place: string; name: string; quantity: number; taken: number }[] = [];
  // One sent twice for a place is as many as both.
  for (const p of list)
    wanted.set(key(p), { ...p, quantity: Math.min(MOST, p.quantity + (wanted.get(key(p))?.quantity ?? 0)) });
  const ids = [...new Set([...list, ...were].flatMap((p) => p.partId ?? []))];
  if (!ids.length) return { gone, changed, added };
  const parts = await db()
    .selectFrom('parts')
    .select(['id', 'assetId', 'name', 'partNo', 'onHand'])
    .where('id', 'in', ids)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  const shelves = shelvesOf(o);
  // One it used before stays, wherever the thing has been moved since.
  if (
    list.some(
      (x) =>
        !parts.some((p) => p.id === x.partId && (shelves.includes(p.assetId) || were.some((w) => w.partId === p.id))),
    )
  )
    throw invalid("One of those parts isn't here any more.");
  const shelf = new Map(parts.map((p) => [p.id, p.onHand]));
  const settle = (partId: string, was: { quantity: number; taken: number } | undefined, quantity: number): number => {
    const had = was?.taken ?? 0,
      more = quantity - (was?.quantity ?? 0),
      there = shelf.get(partId)!,
      taken = more > 0 ? had + Math.min(more, there) : Math.min(had, quantity);
    shelf.set(partId, there + had - taken);
    return taken;
  };
  // What goes back first: it may be what another takes.
  const more = (w: (typeof were)[number]): number => (wanted.get(key(w))?.quantity ?? 0) - w.quantity;
  for (const w of were.toSorted((a, b) => more(a) - more(b))) {
    // One since deleted stays by its name.
    if (!w.partId) continue;
    const quantity = wanted.get(key(w))?.quantity ?? 0;
    // One that is as it was is left alone: what is on the shelf now may have come since.
    if (quantity === w.quantity) continue;
    const taken = settle(w.partId, w, quantity);
    if (quantity) changed.push({ id: w.id, quantity, taken });
    else gone.push(w.id);
  }
  for (const [k, p] of wanted) {
    if (were.some((w) => key(w) === k)) continue;
    const { name: called, partNo } = parts.find((x) => x.id === p.partId)!;
    added.push({
      partId: p.partId,
      place: p.place ?? '',
      name: `${called} ${partNo}`.trim(),
      quantity: p.quantity,
      taken: settle(p.partId, undefined, p.quantity),
    });
  }
  for (const p of parts) {
    const onHand = Math.min(10_000, shelf.get(p.id)!);
    if (onHand !== p.onHand) await db().updateTable('parts').set({ onHand }).where('id', '=', p.id).execute();
  }
  return { gone, changed, added };
}

// ── Sizes and specs ──────────────────────────────────────────────────────────────────
interface CardRow {
  id: string;
  name: string;
}
interface LineRow {
  id: string;
  cardId: string;
  name: string;
  value: string;
}
/** The sizes and specs as they are, so two who change them at once are told. */
const versionOf = (cards: CardRow[], lines: LineRow[]): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        cards.map((c) => [c.id, c.name, lines.filter((l) => l.cardId === c.id).map((l) => [l.id, l.name, l.value])]),
      ),
    )
    .digest('base64url')
    .slice(0, 16);
const specRows = async (assetId: string) => ({
  cards: await db().selectFrom('specCards').selectAll().where('assetId', '=', assetId).orderBy('position').execute(),
  lines: await db().selectFrom('specLines').selectAll().where('assetId', '=', assetId).orderBy('position').execute(),
});
export async function specsOf(assetId: string) {
  const { cards, lines } = await specRows(assetId);
  return {
    specsVersion: versionOf(cards, lines),
    specs: cards.map((c) => ({
      id: c.id,
      name: c.name,
      lines: lines.filter((l) => l.cardId === c.id).map((l) => ({ id: l.id, name: l.name, value: l.value })),
    })),
  };
}
type Cards = z.output<typeof specFields.cards>;
/** What a save of these cards would have to name to keep, for `dropsAny`. */
export const specsKept = (assetId: string, cards: Cards): WholeList[] => {
  const there = (table: 'specLines' | 'specCards') => async () =>
    (await db().selectFrom(table).select('id').where('assetId', '=', assetId).execute()).map((x) => x.id);
  return [
    ['sizes', cards.flatMap((c) => c.lines.map((l) => l.id ?? '')), there('specLines')],
    ['cards of sizes', cards.map((c) => c.id ?? ''), there('specCards')],
  ];
};
/** Save every card and line, in order. Any that is left out is deleted. */
export async function saveSpecs(assetId: string, i: { version: string; cards: Cards }): Promise<void> {
  const sent = {
      cards: i.cards.map((c) => c.id).filter((x) => x !== undefined),
      lines: i.cards.flatMap((c) => c.lines.map((l) => l.id)).filter((x) => x !== undefined),
    },
    { cards, lines } = await specRows(assetId);
  if (i.version !== versionOf(cards, lines))
    throw conflict('Someone changed these since you opened them. Open them again.');
  for (const [ids, there] of [
    [sent.cards, cards],
    [sent.lines, lines],
  ] as const) {
    if (new Set(ids).size < ids.length) throw invalid('A card or line was sent twice.');
    if (ids.some((x) => !there.some((t) => t.id === x))) throw invalid("One of those cards or lines isn't here.");
  }
  const gone = (there: { id: string }[], ids: string[]) => there.map((t) => t.id).filter((x) => !ids.includes(x));
  // Only what differs is written. Lines move to their cards before the cards they left are deleted, which would
  // take them along.
  for (const [position, c] of i.cards.entries()) {
    const was = cards.find((x) => x.id === c.id);
    let cardId = was?.id;
    if (!cardId)
      cardId = (
        await db()
          .insertInto('specCards')
          .values({ assetId, name: c.name, position })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    else if (was!.name !== c.name || was!.position !== position)
      await db().updateTable('specCards').set({ name: c.name, position }).where('id', '=', cardId).execute();
    const now = c.lines.map((l, at) => ({ id: l.id, cardId, name: l.name, value: l.value, position: at }));
    for (const { id: lineId, ...l } of now) {
      const old = lines.find((x) => x.id === lineId);
      if (old && (Object.keys(l) as (keyof typeof l)[]).some((k) => old[k] !== l[k]))
        await db().updateTable('specLines').set(l).where('id', '=', old.id).execute();
    }
    const made = now.filter((l) => !l.id).map(({ id: _i, ...l }) => ({ ...l, assetId }));
    if (made.length) await db().insertInto('specLines').values(made).execute();
  }
  await sql`delete from spec_lines where id = any(${gone(lines, sent.lines)}::uuid[])`.execute(db());
  await sql`delete from spec_cards where id = any(${gone(cards, sent.cards)}::uuid[])`.execute(db());
}

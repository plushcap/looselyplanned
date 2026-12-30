import { createHash } from 'node:crypto';
import { addDays, addMonths, milesByMonth } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, cents, date, given, id, name, text } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { afterCommit, db, elevate, onRollback, today } from '../db/db.ts';
import {
  allowTasksAgain,
  carsWithJobs,
  checkMiles,
  dropTasks,
  finishTasks,
  holdCar,
  photoVersion,
  readingsOf,
  saveReading,
  type Car,
} from '../services/autos.ts';
import { discard, storePhoto } from '../services/files.ts';
import { ensureFolder, findFolder, renameFolder, settleFiles } from '../services/folders.ts';
import { ENTITY, isConnected } from '../services/home-assistant.ts';
import { assertMembers, assertVisible } from '../services/links.ts';
import { allTasksOf } from './plans.ts';

const miles = z.number().int().min(0).max(2_000_000).describe('Whole miles.');
/** A page to open, never anything a browser would run. */
const url = z
  .string()
  .trim()
  .max(2000)
  .pipe(z.url({ protocol: /^https?$/, error: 'Use a link that starts with http:// or https://.' }));

const carFields = {
  name: name(60).describe('What the household calls it, such as RAV4.'),
  description: text(200).describe('Its year, make and model.'),
  purchaseId: id.nullable().describe('The purchase it was bought as.'),
  remind: z.boolean().describe('Whether a job that comes due adds a task.'),
  remindMemberId: id.nullable().describe('Whose tasks they are. null for whoever added the car.'),
  remindMiles: z.number().int().min(0).max(10_000).describe('Add the task this many miles before it is due.'),
  remindDays: z.number().int().min(0).max(365).describe('Or this many days before.'),
};
const jobFields = {
  name: name().describe('Such as Change the oil and filter.'),
  everyMiles: z.number().int().min(1).max(1_000_000).nullable().describe('Due each time it has gone this many miles.'),
  everyMonths: z
    .number()
    .int()
    .min(1)
    .max(600)
    .nullable()
    .describe('Due after this many months. With everyMiles, whichever comes first.'),
  onceMiles: z
    .number()
    .int()
    .min(1)
    .max(2_000_000)
    .nullable()
    .describe('Due once, at this mileage, in place of the other two.'),
  sinceMiles: miles.describe('Until it is first logged, count from this mileage: when it was last done, if known.'),
  sinceOn: date.describe('And from this day.'),
  steps: text().describe('How to do it, a step on each line.'),
  notes: text(),
  links: z
    .array(z.strictObject({ title: text(200).default(''), url }))
    .max(30)
    .describe('Videos and pages about it, such as on YouTube. The whole list, in order.'),
  parts: z
    .array(z.strictObject({ kind: name(), quantity: z.number().int().min(1).max(1000).default(1) }))
    .max(50)
    .describe('The kinds of part it takes, by name, such as Oil filter. The whole list. A new kind is added.'),
  specs: z.array(id).max(100).describe('Lines of the sizes and specs to have ready, by id. The whole list.'),
};
const partFields = {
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
const workFields = {
  doneOn: date,
  miles,
  jobIds: z.array(id).max(50).describe('The jobs that were done. Each starts over from here.'),
  other: text(500).describe('Anything else that was done.'),
  atShop: z.boolean().describe('Whether a shop did it.'),
  shop: text(120).describe('The shop’s name, when it isn’t a contact.'),
  contactId: id.nullable().describe('The shop, from Contacts.'),
  memberId: id.nullable().describe('Who here did it, when no shop did.'),
  costCents: cents.nullable(),
  notes: text(),
  parts: z
    .array(z.strictObject({ partId: id, quantity: z.number().int().min(1).max(1000).default(1) }))
    .max(50)
    .describe('The parts used. They come off the shelf.'),
};
const some = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape).partial().shape;

const getCar = async (carId: string) => {
  const car = await db()
    .selectFrom('autos')
    .selectAll()
    .where('id', '=', carId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!car) throw notFound('car');
  return car;
};
/** A job, part, reading or work of a car that is still here. */
async function getOf<T extends 'autoJobs' | 'autoParts' | 'autoPartKinds' | 'autoReadings' | 'autoServices'>(
  table: T,
  rowId: string,
  what: string,
): Promise<{ id: string; autoId: string }> {
  const row = (await db()
    .selectFrom(table as 'autoJobs')
    .select(['id', 'autoId'])
    .where('id', '=', rowId)
    .executeTakeFirst()) as { id: string; autoId: string } | undefined;
  if (!row) throw notFound(what);
  await getCar(row.autoId);
  return row;
}
/** The same, with its car held, and still here after waiting for whoever held it. */
async function holdOf(...[table, rowId, what]: Parameters<typeof getOf>): Promise<{ id: string; autoId: string }> {
  await holdCar((await getOf(table, rowId, what)).autoId);
  return getOf(table, rowId, what);
}
const holdIt = async (carId: string) => {
  await holdCar(carId);
  return getCar(carId);
};
/** An agent that leaves something out of a whole list deletes it, and asks its person as for any delete. */
const dropsAny = async (
  ctx: Ctx,
  lists: [sent: readonly string[] | undefined, there: () => Promise<readonly string[]>][],
): Promise<'person' | null> => {
  if (!ctx.settings.agentsAskBeforeDelete) return null;
  for (const [sent, there] of lists) {
    if (!sent) continue;
    // Each one sent stands for one that is there: two may be alike.
    const left = [...sent];
    for (const x of await there()) {
      const at = left.indexOf(x);
      if (at < 0) return 'person';
      left.splice(at, 1);
    }
  }
  return null;
};
const lower = (s: string): string => s.trim().toLowerCase();

// ── What hangs off a car ─────────────────────────────────────────────────────────────
async function checkPurchase(purchaseId: string | null | undefined): Promise<void> {
  if (purchaseId) await assertVisible({ type: 'purchase', id: purchaseId });
}
/** A kind of part by its name, added if it is new. */
async function kindNamed(autoId: string, kind: string): Promise<string> {
  const find = () =>
    db()
      .selectFrom('autoPartKinds')
      .select('id')
      .where('autoId', '=', autoId)
      .where(sql`lower(name)`, '=', lower(kind))
      .executeTakeFirst();
  const there = await find();
  if (there) return there.id;
  await db()
    .insertInto('autoPartKinds')
    .values({ autoId, name: kind })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return (await find())!.id;
}
async function setJobLists(
  autoId: string,
  jobId: string,
  i: {
    links?: { title: string; url: string }[] | undefined;
    parts?: { kind: string; quantity: number }[] | undefined;
    specs?: string[] | undefined;
  },
): Promise<void> {
  if (i.links) {
    await db().deleteFrom('autoJobLinks').where('jobId', '=', jobId).execute();
    if (i.links.length)
      await db()
        .insertInto('autoJobLinks')
        .values(i.links.map((l, position) => ({ autoId, jobId, title: l.title.trim(), url: l.url, position })))
        .execute();
  }
  if (i.parts) {
    await db().deleteFrom('autoJobParts').where('jobId', '=', jobId).execute();
    const rows = new Map<string, number>();
    for (const p of i.parts) rows.set(await kindNamed(autoId, p.kind), p.quantity);
    if (rows.size)
      await db()
        .insertInto('autoJobParts')
        .values([...rows].map(([kindId, quantity]) => ({ autoId, jobId, kindId, quantity })))
        .execute();
  }
  if (i.specs) {
    await db().deleteFrom('autoJobSpecs').where('jobId', '=', jobId).execute();
    if (i.specs.length)
      await db()
        .insertInto('autoJobSpecs')
        .values([...new Set(i.specs)].map((lineId) => ({ autoId, jobId, lineId })))
        .execute();
  }
}
/** A job is due at a mileage once, or again and again by miles, by months or by both. */
function checkRule(r: { [K in 'everyMiles' | 'everyMonths' | 'onceMiles']?: number | null | undefined }): void {
  if (r.onceMiles && (r.everyMiles || r.everyMonths))
    throw invalid('A job is due once, at a mileage, or again and again. Choose one.');
  if (!r.onceMiles && !r.everyMiles && !r.everyMonths) throw invalid('Say how many miles or months it is due after.');
}
/** What a job counts from when nobody says: the car's mileage today. */
async function milesToCountFrom(autoId: string, everyMiles: number | null | undefined): Promise<number> {
  const now = (await carsWithJobs([autoId]))[0]?.mileage?.miles;
  // Counting from nothing would make it overdue by all the car has gone.
  if (now === undefined && everyMiles)
    throw invalid('Say what the odometer says first, or the mileage this was last done at.');
  return now ?? 0;
}
async function setStores(
  autoId: string,
  partId: string,
  stores: { name: string; url: string; priceCents: number | null }[],
): Promise<void> {
  await db().deleteFrom('autoPartStores').where('partId', '=', partId).execute();
  if (stores.length)
    await db()
      .insertInto('autoPartStores')
      .values(stores.map((s, position) => ({ autoId, partId, ...s, position })))
      .execute();
}
/** One usual of each kind: naming another takes it from the last. */
const clearUsual = (kindId: string, but: string | null) =>
  db()
    .updateTable('autoParts')
    .set({ isUsual: false })
    .where('kindId', '=', kindId)
    .where('isUsual', '=', true)
    .$if(!!but, (q) => q.where('id', '!=', but!))
    .execute();

interface Who {
  atShop: boolean;
  shop: string;
  contactId: string | null;
  memberId: string | null;
}
/**
 * Who did the work, as it is kept: a shop with its name, or a person here. Whoever it `was` may stay, though they have
 * left the household or Contacts since.
 */
async function whoDid(i: Who, was?: Who): Promise<Who> {
  if (!i.atShop) {
    if (i.contactId || i.shop.trim()) throw invalid('Say that a shop did it, or leave the shop out.');
    if (i.memberId !== was?.memberId) await assertMembers([i.memberId]);
    return { atShop: false, shop: '', contactId: null, memberId: i.memberId };
  }
  if (!i.contactId) return { atShop: true, shop: i.shop.trim(), contactId: null, memberId: null };
  if (i.contactId === was?.contactId) return { atShop: true, shop: was.shop, contactId: i.contactId, memberId: null };
  const c = await db()
    .selectFrom('contacts')
    .select(['displayName', 'visibility'])
    .where('id', '=', i.contactId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!c) throw invalid("That contact isn't here any more.");
  // Everyone who sees the car sees who worked on it.
  if (c.visibility !== 'everyone') throw invalid('Choose a contact the household shares, or type the shop’s name.');
  return { atShop: true, shop: c.displayName.slice(0, 120), contactId: i.contactId, memberId: null };
}
async function setWorkJobs(autoId: string, serviceId: string, jobIds: string[]): Promise<void> {
  const ids = [...new Set(jobIds)];
  // One that is no longer a job stays in the history by its name.
  await db().deleteFrom('autoServiceJobs').where('serviceId', '=', serviceId).where('jobId', 'is not', null).execute();
  if (!ids.length) return;
  const jobs = await db()
    .selectFrom('autoJobs')
    .select(['id', 'name'])
    .where('autoId', '=', autoId)
    .where('id', 'in', ids)
    .orderBy('id')
    .execute();
  if (jobs.length < ids.length) throw invalid("One of those jobs isn't here any more.");
  await db()
    .insertInto('autoServiceJobs')
    .values(jobs.map((j) => ({ autoId, serviceId, jobId: j.id, name: j.name })))
    .execute();
}
/** Put back what work took off the shelf. */
const giveBack = (serviceId: string) =>
  sql`update auto_parts p set on_hand = least(10000, p.on_hand + w.taken) from auto_service_parts w
    where w.service_id = ${serviceId} and w.part_id = p.id and w.taken > 0`.execute(db());
async function setWorkParts(
  autoId: string,
  serviceId: string,
  used: { partId: string; quantity: number }[],
): Promise<void> {
  const wanted = new Map(used.map((p) => [p.partId, p.quantity]));
  const were = await db()
    .selectFrom('autoServiceParts')
    .select(['id', 'partId', 'quantity', 'taken'])
    .where('serviceId', '=', serviceId)
    .where('partId', 'is not', null)
    .execute();
  const ids = [...new Set([...wanted.keys(), ...were.map((w) => w.partId!)])];
  if (!ids.length) return;
  const parts = await db()
    .selectFrom('autoParts')
    .select(['id', 'name', 'partNo', 'onHand'])
    .where('autoId', '=', autoId)
    .where('id', 'in', ids)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  if ([...wanted.keys()].some((x) => !parts.some((p) => p.id === x)))
    throw invalid("One of those parts isn't here any more.");
  for (const p of parts) {
    const was = were.find((w) => w.partId === p.id),
      quantity = wanted.get(p.id) ?? 0,
      more = quantity - (was?.quantity ?? 0);
    // One that is as it was is left alone: what is on the shelf now may have come since.
    if (!more) continue;
    const had = was?.taken ?? 0,
      taken = more > 0 ? had + Math.min(more, p.onHand) : Math.min(had, quantity);
    if (taken !== had)
      await db()
        .updateTable('autoParts')
        .set({ onHand: Math.min(10_000, p.onHand + had - taken) })
        .where('id', '=', p.id)
        .execute();
    if (!quantity) await db().deleteFrom('autoServiceParts').where('id', '=', was!.id).execute();
    else if (was)
      await db().updateTable('autoServiceParts').set({ quantity, taken }).where('id', '=', was.id).execute();
    else
      await db()
        .insertInto('autoServiceParts')
        .values({ autoId, serviceId, partId: p.id, name: `${p.name} ${p.partNo}`.trim(), quantity, taken })
        .execute();
  }
}
const jobsOfWork = async (serviceId: string): Promise<string[]> =>
  (
    await db()
      .selectFrom('autoServiceJobs')
      .select('jobId')
      .where('serviceId', '=', serviceId)
      .where('jobId', 'is not', null)
      .execute()
  ).map((j) => j.jobId!);
const partsOfWork = async (serviceId: string): Promise<string[]> =>
  (
    await db()
      .selectFrom('autoServiceParts')
      .select('partId')
      .where('serviceId', '=', serviceId)
      .where('partId', 'is not', null)
      .execute()
  ).map((p) => p.partId!);
const notAhead = async (on: string): Promise<void> => {
  if (on > (await today())) throw invalid('Choose a day that has come.');
};
/**
 * After work is logged: tick the tasks for its jobs, and say when each is next due. Work from long ago, written down to
 * fill in the history, ticks nothing that is still to do.
 */
async function afterWork(ctx: Ctx, autoId: string, serviceId: string, jobIds: string[]) {
  const recent = addDays(await today(), -30),
    jobs = (await carsWithJobs([autoId]))[0]!.jobs.filter((j) => jobIds.includes(j.id)),
    settled = jobs.filter(
      (j) => j.last?.serviceId === serviceId && (j.state === 'ok' || j.state === 'done' || j.last.doneOn >= recent),
    );
  return {
    tasksDone: await finishTasks(
      ctx,
      settled.map((j) => j.id),
    ),
    next: jobs.map((j) => ({ id: j.id, name: j.name, dueMiles: j.dueMiles, dueOn: j.dueOn })),
  };
}

/** A car as it is shown anywhere: what it is, its mileage, and where that comes from. */
const shown = ({ jobs: _j, householdId: _h, deletedAt: _d, updatedAt: _u, createdBy: _b, photoKey, ...c }: Car) => ({
  ...c,
  photo: photoVersion(photoKey),
});
/** The parts of a kind someone would buy: the usual first, with where to get each. */
async function partsOf(autoIds: string[]) {
  if (!autoIds.length) return [];
  const parts = await db()
    .selectFrom('autoParts')
    .select(['id', 'autoId', 'kindId', 'name', 'partNo', 'notes', 'onHand', 'isUsual'])
    .where('autoId', 'in', autoIds)
    .orderBy('isUsual', 'desc')
    .orderBy('id')
    .execute();
  const stores = await db()
    .selectFrom('autoPartStores')
    .select(['id', 'partId', 'name', 'url', 'priceCents'])
    .where('autoId', 'in', autoIds)
    .orderBy('position')
    .execute();
  return parts.map((p) => ({
    ...p,
    stores: stores.filter((s) => s.partId === p.id).map(({ partId: _p, ...s }) => s),
  }));
}

/** The sizes and specs as they are, so two who change them at once are told. */
const versionOf = (
  cards: { id: string; name: string }[],
  lines: { id: string; cardId: string; name: string; value: string }[],
): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        cards.map((c) => [c.id, c.name, lines.filter((l) => l.cardId === c.id).map((l) => [l.id, l.name, l.value])]),
      ),
    )
    .digest('base64url')
    .slice(0, 16);
const specIds = async (table: 'autoSpecCards' | 'autoSpecLines', autoId: string): Promise<string[]> =>
  (await db().selectFrom(table).select('id').where('autoId', '=', autoId).execute()).map((x) => x.id);

export const autos = {
  'autos.list': action({
    summary:
      'The cars: mileage, the jobs that are late, soon or later, what to buy for them, and what was spent this year',
    area: 'autos',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      const cars = await carsWithJobs(),
        now = await today(),
        ids = cars.map((c) => c.id),
        parts = await partsOf(ids);
      const spent = ids.length
        ? await db()
            .selectFrom('autoServices')
            .select((eb) => ['autoId', eb.fn.sum<number>('costCents').as('cents'), eb.fn.countAll<number>().as('n')])
            .where('autoId', 'in', ids)
            .where('doneOn', '>=', `${now.slice(0, 4)}-01-01`)
            .groupBy('autoId')
            .execute()
        : [];
      const papers =
        ctx.access.documents === 'none' || !ids.length
          ? []
          : await db()
              .selectFrom('documents as d')
              .innerJoin('folders as f', 'f.id', 'd.folderId')
              .select(['d.id', 'd.name', 'd.expiresOn', 'd.folderId', 'f.autoId'])
              .where('f.autoId', 'in', ids)
              .where('d.deletedAt', 'is', null)
              .where('d.expiresOn', 'is not', null)
              .orderBy('d.expiresOn')
              .limit(50)
              .execute();
      return {
        cars: cars.map((c) => ({
          ...shown(c),
          jobs: c.jobs.map(({ steps: _s, notes: _n, needs, ...j }) => ({
            ...j,
            // Only what there isn't enough of, and where to get it.
            toBuy: needs
              .filter((n) => n.onHand < n.quantity)
              .map((n) => ({ ...n, part: parts.find((p) => p.kindId === n.kindId) ?? null })),
          })),
          spentCents: Number(spent.find((s) => s.autoId === c.id)?.cents ?? 0),
          timesThisYear: Number(spent.find((s) => s.autoId === c.id)?.n ?? 0),
          papers: papers.filter((p) => p.autoId === c.id).map(({ autoId: _a, ...p }) => p),
        })),
      };
    },
  }),
  'autos.get': action({
    summary: 'One car: its jobs with how to do them, parts, sizes and specs, history, mileage and tasks',
    area: 'autos',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const car = (await carsWithJobs([i.id]))[0];
      if (!car) throw notFound('car');
      const now = await today();
      const [links, jobSpecs, kinds, parts, cards, lines, work, workJobs, workParts, { rows: readings }] =
        await Promise.all([
          db()
            .selectFrom('autoJobLinks')
            .select(['id', 'jobId', 'title', 'url'])
            .where('autoId', '=', car.id)
            .orderBy('position')
            .execute(),
          db().selectFrom('autoJobSpecs').select(['jobId', 'lineId']).where('autoId', '=', car.id).execute(),
          db()
            .selectFrom('autoPartKinds')
            .select(['id', 'name'])
            .where('autoId', '=', car.id)
            .orderBy(sql`lower(name)`)
            .execute(),
          partsOf([car.id]),
          db()
            .selectFrom('autoSpecCards')
            .select(['id', 'name'])
            .where('autoId', '=', car.id)
            .orderBy('position')
            .execute(),
          db()
            .selectFrom('autoSpecLines')
            .select(['id', 'cardId', 'name', 'value'])
            .where('autoId', '=', car.id)
            .orderBy('position')
            .execute(),
          db()
            .selectFrom('autoServices as s')
            .leftJoin('contacts as c', (j) => j.onRef('c.id', '=', 's.contactId').on('c.deletedAt', 'is', null))
            .leftJoin('members as m', 'm.id', 's.memberId')
            .select([
              's.id',
              's.doneOn',
              's.miles',
              's.atShop',
              'c.id as contactId',
              's.memberId',
              'm.name as memberName',
              's.costCents',
              's.other',
              's.notes',
              sql<string>`coalesce(c.display_name, s.shop)`.as('shop'),
            ])
            .where('s.autoId', '=', car.id)
            .orderBy('s.doneOn', 'desc')
            .orderBy('s.id', 'desc')
            .limit(500)
            .execute(),
          db()
            .selectFrom('autoServiceJobs')
            .select(['serviceId', 'jobId', 'name'])
            .where('autoId', '=', car.id)
            .orderBy('id')
            .execute(),
          db()
            .selectFrom('autoServiceParts')
            .select(['serviceId', 'partId', 'name', 'quantity'])
            .where('autoId', '=', car.id)
            .orderBy('id')
            .execute(),
          // Fourteen months of them, and the one before, which says what was driven until the first.
          sql<{ id: string; readOn: string; miles: number; source: string }>`
            with r as (${readingsOf([car.id])}) select id, read_on, miles, source from r
              where read_on >= coalesce((select max(read_on) from r where read_on < ${addMonths(now, -14)}), ${addMonths(now, -14)})
              order by read_on desc, miles desc`.execute(db()),
        ]);
      // By id: only then can each index serve it under row-level security.
      const files = await db()
        .selectFrom('documentLinks as l')
        .innerJoin('documents as d', 'd.id', 'l.documentId')
        .select((eb) => ['l.autoJobId', 'l.autoServiceId', eb.fn.countAll<number>().as('n')])
        .where('d.deletedAt', 'is', null)
        .where(
          sql<boolean>`(l.auto_job_id = any(${car.jobs.map((x) => x.id)}::uuid[]) or l.auto_service_id = any(${work.map((x) => x.id)}::uuid[]))`,
        )
        .groupBy(['l.autoJobId', 'l.autoServiceId'])
        .execute();
      const purchase = car.purchaseId
        ? await db()
            .selectFrom('purchases')
            .select(['id', 'item as name'])
            .where('id', '=', car.purchaseId)
            .where('deletedAt', 'is', null)
            .executeTakeFirst()
        : undefined;
      return {
        ...shown(car),
        purchase: purchase ?? null,
        jobs: car.jobs.map((j) => ({
          ...j,
          links: links.filter((l) => l.jobId === j.id).map(({ jobId: _j, ...l }) => l),
          specs: jobSpecs.filter((s) => s.jobId === j.id).map((s) => s.lineId),
          files: Number(files.find((f) => f.autoJobId === j.id)?.n ?? 0),
        })),
        kinds: kinds.map((k) => ({
          ...k,
          parts: parts.filter((p) => p.kindId === k.id).map(({ autoId: _a, kindId: _k, ...p }) => p),
        })),
        specsVersion: versionOf(cards, lines),
        specs: cards.map((c) => ({
          ...c,
          lines: lines.filter((l) => l.cardId === c.id).map(({ cardId: _c, ...l }) => l),
        })),
        history: work.map((s) => ({
          ...s,
          jobs: workJobs.filter((w) => w.serviceId === s.id).map((w) => ({ id: w.jobId, name: w.name })),
          parts: workParts
            .filter((w) => w.serviceId === s.id)
            .map((w) => ({ id: w.partId, name: w.name, quantity: w.quantity })),
          files: Number(files.find((f) => f.autoServiceId === s.id)?.n ?? 0),
        })),
        readings: readings.slice(0, 60),
        months: milesByMonth(readings, 12, now),
        tasks: await allTasksOf(ctx, 'auto', car.id),
        folder: ctx.access.documents === 'none' ? null : ((await findFolder({ type: 'auto', id: car.id })) ?? null),
        homeAssistant: await elevate('system', isConnected),
      };
    },
  }),
  'autos.create': action({
    summary: 'Add a car',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      ...some(carFields),
      name: carFields.name,
      miles: miles.optional().describe('What its odometer says today.'),
    }),
    run: async (ctx, { miles: read, ...i }) => {
      await checkPurchase(i.purchaseId);
      await assertMembers([i.remindMemberId]);
      const row = await db()
        .insertInto('autos')
        .values({ remindMemberId: ctx.memberId, ...given(i), name: i.name })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (read !== undefined) await saveReading(row.id, await today(), read, 'hand');
      // So receipts have somewhere to go before the first one is added here.
      if (ctx.access.documents !== 'none') await ensureFolder({ type: 'auto', id: row.id });
      return row;
    },
  }),
  'autos.update': action({
    summary: 'Change a car, where its mileage comes from, or when its jobs add tasks',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      ...some(carFields),
      mileageSource: z.enum(['hand', 'home_assistant']).optional().describe('Only a person can change this.'),
      haEntity: z
        .string()
        .regex(ENTITY, 'Choose a sensor, such as sensor.car_odometer.')
        .nullable()
        .optional()
        .describe('Only a person can change this.'),
    }),
    run: async (ctx, { id: carId, mileageSource, haEntity, ...i }) => {
      const car = await holdIt(carId);
      // What an entity says is read with the household's own token, so which one is never an agent's to choose.
      if (ctx.agent && (mileageSource !== undefined || haEntity !== undefined))
        throw forbidden('A person chooses where a car’s mileage comes from, in the app.');
      // One that has gone since stays as it was, or nothing else of the car could be changed.
      if (i.purchaseId !== car.purchaseId) await checkPurchase(i.purchaseId);
      if (i.remindMemberId !== car.remindMemberId) await assertMembers([i.remindMemberId]);
      const source = mileageSource ?? car.mileageSource,
        entity = source === 'hand' ? null : haEntity === undefined ? car.haEntity : haEntity;
      if (source === 'home_assistant' && !entity) throw invalid('Choose its odometer in Home Assistant.');
      if (source === 'home_assistant' && !(await elevate('system', isConnected)))
        throw invalid('Home Assistant isn’t set up yet. The Owner sets it up in Settings.');
      const moved = source !== car.mileageSource || entity !== car.haEntity;
      const set = {
        ...given(i),
        ...(moved ? { mileageSource: source, haEntity: entity, haCheckedAt: null, haProblem: null } : {}),
      };
      if (Object.keys(set).length) await db().updateTable('autos').set(set).where('id', '=', carId).execute();
      if (i.name) await renameFolder({ type: 'auto', id: carId });
    },
  }),
  'autos.delete': action({
    summary: 'Delete a car, with its jobs, parts, specs and history',
    area: 'autos',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files: z.enum(['keep', 'delete']).default('keep') }),
    run: async (_ctx, i) => {
      await holdIt(i.id);
      const jobs = await db().selectFrom('autoJobs').select('id').where('autoId', '=', i.id).execute();
      await dropTasks(jobs.map((j) => j.id));
      await settleFiles({ type: 'auto', id: i.id }, i.files);
      await db().updateTable('autos').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'autos.set_photo': action({
    summary: 'Set a car’s photo, or take it away',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      imageBase64: z.base64().max(14_000_000).nullable().describe('A JPEG, PNG or WebP. null removes the photo.'),
    }),
    run: async (_ctx, i) => {
      const car = await getCar(i.id);
      const photoKey = i.imageBase64 ? await storePhoto(Buffer.from(i.imageBase64, 'base64'), 'car') : null;
      if (photoKey) onRollback(() => discard(photoKey));
      await db().updateTable('autos').set({ photoKey }).where('id', '=', car.id).execute();
      const old = car.photoKey;
      if (old) afterCommit(() => discard(old));
    },
  }),
  'autos.set_mileage': action({
    summary: 'Write down what a car’s odometer says',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, miles, on: date.optional().describe('Today, unless it was read on another day.') }),
    run: async (_ctx, i) => {
      await holdIt(i.id);
      const on = i.on ?? (await today());
      await notAhead(on);
      await checkMiles(i.id, on, i.miles);
      await saveReading(i.id, on, i.miles, 'hand');
    },
  }),
  'autos.delete_reading': action({
    summary: 'Delete a mileage that was wrong',
    area: 'autos',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await holdOf('autoReadings', i.id, 'mileage');
      await db().deleteFrom('autoReadings').where('id', '=', i.id).execute();
    },
  }),

  // ── Jobs ──
  'autos.create_job': action({
    summary: 'Add a maintenance job to a car: due every so many miles or months, or once at a mileage',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ autoId: id, ...some(jobFields), name: jobFields.name }),
    run: async (_ctx, { autoId, links, parts, specs, ...i }) => {
      await holdIt(autoId);
      checkRule(i);
      const row = await db()
        .insertInto('autoJobs')
        .values({
          ...given(i),
          autoId,
          name: i.name,
          sinceMiles: i.sinceMiles ?? (await milesToCountFrom(autoId, i.everyMiles)),
          sinceOn: i.sinceOn ?? (await today()),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setJobLists(autoId, row.id, { links, parts, specs });
      return row;
    },
  }),
  'autos.update_job': action({
    summary: 'Change a maintenance job. A list that is sent replaces the whole of the one there',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...some(jobFields) }),
    consent: (ctx, i) =>
      dropsAny(ctx, [
        [
          i.links?.map((l) => l.url),
          async () =>
            (await db().selectFrom('autoJobLinks').select('url').where('jobId', '=', i.id).execute()).map((l) => l.url),
        ],
        [
          i.parts?.map((p) => lower(p.kind)),
          async () =>
            (
              await db()
                .selectFrom('autoJobParts as l')
                .innerJoin('autoPartKinds as k', 'k.id', 'l.kindId')
                .select('k.name')
                .where('l.jobId', '=', i.id)
                .execute()
            ).map((k) => lower(k.name)),
        ],
        [
          i.specs,
          async () =>
            (await db().selectFrom('autoJobSpecs').select('lineId').where('jobId', '=', i.id).execute()).map(
              (s) => s.lineId,
            ),
        ],
      ]),
    run: async (_ctx, { id: jobId, links, parts, specs, ...i }) => {
      const { autoId } = await holdOf('autoJobs', jobId, 'job');
      const was = await db().selectFrom('autoJobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow();
      const set = given(i);
      checkRule({ ...was, ...set });
      // Work from when it used to come round isn't the once that is asked for now.
      if (set.onceMiles && !was.onceMiles) set.sinceOn = await today();
      if (Object.keys(set).length) await db().updateTable('autoJobs').set(set).where('id', '=', jobId).execute();
      await setJobLists(autoId, jobId, { links, parts, specs });
    },
  }),
  'autos.delete_job': action({
    summary: 'Delete a maintenance job. What was done stays in the history, and its files in the car’s folder',
    area: 'autos',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await holdOf('autoJobs', i.id, 'job');
      await dropTasks([i.id]);
      await db().deleteFrom('autoJobs').where('id', '=', i.id).execute();
    },
  }),

  // ── Work that was done ──
  'autos.log_work': action({
    summary:
      'Log maintenance that was done, by someone here or by a shop. Its jobs start over, its parts come off the shelf, and the tasks for it are ticked',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ autoId: id, ...some(workFields), miles: workFields.miles }),
    run: async (ctx, { autoId, jobIds = [], parts = [], ...i }) => {
      await holdIt(autoId);
      const doneOn = i.doneOn ?? (await today());
      await notAhead(doneOn);
      if (!jobIds.length && !i.other?.trim()) throw invalid('Choose what was done, or type it.');
      const atShop = i.atShop ?? !!(i.contactId || i.shop?.trim());
      const who = await whoDid({
        atShop,
        shop: i.shop ?? '',
        contactId: i.contactId ?? null,
        memberId: i.memberId === undefined ? (atShop ? null : ctx.memberId) : i.memberId,
      });
      await checkMiles(autoId, doneOn, i.miles);
      const { id: serviceId } = await db()
        .insertInto('autoServices')
        .values({
          autoId,
          doneOn,
          miles: i.miles,
          ...who,
          costCents: i.costCents ?? null,
          other: i.other?.trim() ?? '',
          notes: i.notes ?? '',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await setWorkJobs(autoId, serviceId, jobIds);
      await setWorkParts(autoId, serviceId, parts);
      return { id: serviceId, ...(await afterWork(ctx, autoId, serviceId, jobIds)) };
    },
  }),
  'autos.update_work': action({
    summary: 'Correct maintenance that was logged. A list that is sent replaces the whole of the one there',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...some(workFields) }),
    consent: (ctx, i) =>
      dropsAny(ctx, [
        [i.jobIds, () => jobsOfWork(i.id)],
        [i.parts?.map((p) => p.partId), () => partsOfWork(i.id)],
      ]),
    run: async (ctx, { id: serviceId, jobIds, parts, ...i }) => {
      const { autoId } = await holdOf('autoServices', serviceId, 'work');
      const was = await db()
        .selectFrom('autoServices')
        .select(['doneOn', 'miles', 'atShop', 'shop', 'contactId', 'memberId', 'other'])
        .where('id', '=', serviceId)
        .executeTakeFirstOrThrow();
      const now = { ...was, ...given(i) },
        hadJobs = await jobsOfWork(serviceId);
      await notAhead(now.doneOn);
      const whoChanged = [i.atShop, i.shop, i.contactId, i.memberId].some((x) => x !== undefined);
      const who = whoChanged
        ? await whoDid(
            now.atShop
              ? // A shop that is only named takes the place of the contact it was.
                { ...now, memberId: null, contactId: i.shop && i.contactId === undefined ? null : now.contactId }
              : { ...now, shop: i.shop ?? '', contactId: i.contactId ?? null },
            was,
          )
        : {};
      const set = { ...given(i), ...who };
      const moved = now.doneOn !== was.doneOn || now.miles !== was.miles,
        jobsNow = jobIds ?? hadJobs;
      if (moved) await checkMiles(autoId, now.doneOn, now.miles, serviceId);
      if (Object.keys(set).length)
        await db().updateTable('autoServices').set(set).where('id', '=', serviceId).execute();
      if (jobIds) await setWorkJobs(autoId, serviceId, jobIds);
      // One it no longer settles, or not as late as it did, may be due again.
      await allowTasksAgain(moved ? hadJobs : hadJobs.filter((j) => !jobsNow.includes(j)));
      const settle = moved ? jobsNow : jobsNow.filter((j) => !hadJobs.includes(j));
      if (settle.length) await afterWork(ctx, autoId, serviceId, settle);
      if (parts) await setWorkParts(autoId, serviceId, parts);
      const named = await db()
        .selectFrom('autoServiceJobs')
        .select('id')
        .where('serviceId', '=', serviceId)
        .limit(1)
        .executeTakeFirst();
      if (!named && !now.other.trim()) throw invalid('Choose what was done, or type it.');
    },
  }),
  'autos.delete_work': action({
    summary:
      'Delete maintenance that was logged. Its jobs count from the time before, and its parts go back on the shelf',
    area: 'autos',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await holdOf('autoServices', i.id, 'work');
      const jobs = await jobsOfWork(i.id);
      await giveBack(i.id);
      await db().deleteFrom('autoServices').where('id', '=', i.id).execute();
      await allowTasksAgain(jobs);
    },
  }),

  // ── Parts ──
  'autos.create_part': action({
    summary: 'Add a part that fits a car, with where to buy it',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ autoId: id, ...some(partFields), kind: partFields.kind, name: partFields.name }),
    run: async (_ctx, { autoId, kind, stores, ...i }) => {
      await holdIt(autoId);
      const kindId = await kindNamed(autoId, kind);
      const others = await db()
        .selectFrom('autoParts')
        .select('id')
        .where('kindId', '=', kindId)
        .limit(1)
        .executeTakeFirst();
      // The first of its kind is the usual one until another is.
      const isUsual = i.isUsual ?? !others;
      if (isUsual) await clearUsual(kindId, null);
      const row = await db()
        .insertInto('autoParts')
        .values({ ...given(i), autoId, kindId, name: i.name, isUsual })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (stores) await setStores(autoId, row.id, stores);
      return row;
    },
  }),
  'autos.update_part': action({
    summary:
      'Change a part, how many are on the shelf, or where to buy it. Stores that are sent replace the whole list',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...some(partFields) }),
    consent: (ctx, i) =>
      dropsAny(ctx, [
        [
          i.stores?.map((s) => s.url),
          async () =>
            (await db().selectFrom('autoPartStores').select('url').where('partId', '=', i.id).execute()).map(
              (s) => s.url,
            ),
        ],
      ]),
    run: async (_ctx, { id: partId, kind, stores, ...i }) => {
      const { autoId } = await holdOf('autoParts', partId, 'part');
      const was = await db()
        .selectFrom('autoParts')
        .select(['kindId', 'isUsual'])
        .where('id', '=', partId)
        .executeTakeFirstOrThrow();
      const kindId = kind === undefined ? was.kindId : await kindNamed(autoId, kind),
        isUsual = i.isUsual ?? (kindId === was.kindId && was.isUsual);
      if (isUsual) await clearUsual(kindId, partId);
      await db()
        .updateTable('autoParts')
        .set({ ...given(i), kindId, isUsual })
        .where('id', '=', partId)
        .execute();
      if (stores) await setStores(autoId, partId, stores);
    },
  }),
  'autos.delete_part': action({
    summary: 'Delete a part',
    area: 'autos',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await holdOf('autoParts', i.id, 'part');
      await db().deleteFrom('autoParts').where('id', '=', i.id).execute();
    },
  }),
  'autos.rename_part_kind': action({
    summary: 'Rename a kind of part',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, name: name() }),
    run: async (_ctx, i) => {
      await holdOf('autoPartKinds', i.id, 'kind of part');
      await db().updateTable('autoPartKinds').set({ name: i.name }).where('id', '=', i.id).execute();
    },
  }),
  'autos.delete_part_kind': action({
    summary: 'Delete a kind of part, with every part of that kind. Jobs stop asking for it',
    area: 'autos',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      await holdOf('autoPartKinds', i.id, 'kind of part');
      await db().deleteFrom('autoPartKinds').where('id', '=', i.id).execute();
    },
  }),

  // ── Sizes and specs ──
  'autos.save_specs': action({
    summary:
      'Save a car’s sizes and specs: every card and line, in order. Send the ids of those that stay: any left out is deleted',
    area: 'autos',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      autoId: id,
      version: z.string().max(50).describe('The specsVersion of the car these were changed from.'),
      cards: z
        .array(
          z.strictObject({
            id: id.optional(),
            name: name(80),
            lines: z
              .array(z.strictObject({ id: id.optional(), name: name(80), value: text(300).default('') }))
              .max(100),
          }),
        )
        .max(50),
    }),
    consent: (ctx, i) =>
      dropsAny(ctx, [
        [i.cards.flatMap((c) => c.lines.map((l) => l.id ?? '')), () => specIds('autoSpecLines', i.autoId)],
        [i.cards.map((c) => c.id ?? ''), () => specIds('autoSpecCards', i.autoId)],
      ]),
    run: async (_ctx, i) => {
      await holdIt(i.autoId);
      const sent = {
        cards: i.cards.map((c) => c.id).filter((x) => x !== undefined),
        lines: i.cards.flatMap((c) => c.lines.map((l) => l.id)).filter((x) => x !== undefined),
      };
      const cards = await db()
          .selectFrom('autoSpecCards')
          .selectAll()
          .where('autoId', '=', i.autoId)
          .orderBy('position')
          .execute(),
        lines = await db()
          .selectFrom('autoSpecLines')
          .selectAll()
          .where('autoId', '=', i.autoId)
          .orderBy('position')
          .execute();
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
              .insertInto('autoSpecCards')
              .values({ autoId: i.autoId, name: c.name, position })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id;
        else if (was!.name !== c.name || was!.position !== position)
          await db().updateTable('autoSpecCards').set({ name: c.name, position }).where('id', '=', cardId).execute();
        const now = c.lines.map((l, at) => ({ id: l.id, cardId, name: l.name, value: l.value, position: at }));
        for (const { id: lineId, ...l } of now) {
          const old = lines.find((x) => x.id === lineId);
          if (old && (Object.keys(l) as (keyof typeof l)[]).some((k) => old[k] !== l[k]))
            await db().updateTable('autoSpecLines').set(l).where('id', '=', old.id).execute();
        }
        const made = now.filter((l) => !l.id).map(({ id: _i, ...l }) => ({ ...l, autoId: i.autoId }));
        if (made.length) await db().insertInto('autoSpecLines').values(made).execute();
      }
      await sql`delete from auto_spec_lines where id = any(${gone(lines, sent.lines)}::uuid[])`.execute(db());
      await sql`delete from auto_spec_cards where id = any(${gone(cards, sent.cards)}::uuid[])`.execute(db());
    },
  }),
};

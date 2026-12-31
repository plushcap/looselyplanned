import {
  JOURNAL_KINDS,
  JOURNAL_MEASURES,
  JOURNAL_SUGGEST,
  OFFSET,
  isOffset,
  addDays,
  compareDays,
  daysBetween,
  moreFrom,
  sessionsOf,
  stepOf,
  usual,
  type JournalKind,
  type JournalMeasure,
  type WorkoutSource,
} from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, given, id, name, text } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { STARTER_TOPICS } from '../services/journal-topics.ts';
import { measuredDays } from './health-daily.ts';
import { headOf } from './health-workouts.ts';
import { keys, num, person, personOf } from './health.ts';

// A person's journal: topics they make their own, each with numbers and tags, and what a day had of them. Only they and
// their assistant write in it. What is marked just_me never reaches the assistant: the policies leave it out, so nothing
// here has to remember to. An assistant's changes are kept with its note, and can be taken back.

const MEASURES = keys(JOURNAL_MEASURES as Record<JournalMeasure, never>);
/** How far back a usual value looks. */
const USUAL_DAYS = 30;

const values = z
  .array(z.strictObject({ itemId: id, value: z.number().finite().nullable().describe('null takes it off the day') }))
  .max(100);
const own = () => true;

interface Item {
  id: string;
  topicId: string;
  kind: JournalKind;
  name: string;
  hint: string;
  steps: number[] | null;
  openEnded: boolean;
  suggest: keyof typeof JOURNAL_SUGGEST;
  justMe: boolean;
  putAwayAt: Date | null;
  offeredAt: Date;
}
async function itemsOf(memberId: string): Promise<Item[]> {
  const rows = await db()
    .selectFrom('journalItems')
    .select([
      'id',
      'topicId',
      'kind',
      'name',
      'hint',
      'steps',
      'openEnded',
      'suggest',
      'justMe',
      'putAwayAt',
      'offeredAt',
    ])
    .where('memberId', '=', memberId)
    .orderBy('id')
    .execute();
  return rows.map((r) => ({ ...r, steps: r.steps?.map(Number) ?? null }) as Item);
}
const journalOf = (memberId: string) =>
  db().selectFrom('journals').select(['visibility']).where('memberId', '=', memberId).executeTakeFirst();
/**
 * The caller's own journal, started. Everything that writes begins here, and one at a time: a person and their assistant
 * may both be at one day, and each reads it before changing it.
 */
async function mine(ctx: Ctx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`journal:${ctx.memberId}`}, 0))`.execute(db());
  if (await journalOf(ctx.memberId)) return;
  throw conflict(
    ctx.agent ? `${ctx.memberName} has to start the journal in the app first.` : 'Start your journal first.',
    'JOURNAL_NOT_STARTED',
  );
}
async function pastDay(on: string | undefined): Promise<string> {
  const now = await today();
  if (on && on > now) throw invalid('That day hasn’t come yet.');
  return on ?? now;
}
const topicsOf = (memberId: string) =>
  db().selectFrom('journalTopics').select(['id', 'name']).where('memberId', '=', memberId).orderBy('id').execute();

/** The value an item takes: nothing for a tag, one of the steps, or hours either way. */
function fit(item: Item, value: number | null): number | null {
  if (item.kind === 'tag') {
    if (value !== null) throw invalid(`${item.name} is a tag: it is on a day or not.`);
    return null;
  }
  if (value === null) throw invalid(`Give a value for ${item.name}.`);
  if (item.kind === 'offset') {
    if (!isOffset(value))
      throw invalid(`${item.name} is hours from ${OFFSET.min} to ${OFFSET.max}, by the quarter hour, such as 5.5.`);
    return value;
  }
  const step = stepOf(value, item.steps!, item.openEnded);
  if (step === null) throw invalid(`${item.name} is one of ${item.steps!.join(', ')}.`);
  return step;
}

/** What one item was before a change and after it. Undefined: not on the day. A tag that is on is null. */
interface Change {
  itemId: string;
  before?: number | null | undefined;
  after?: number | null | undefined;
}
interface DayInput {
  add?: string[] | undefined;
  remove?: string[] | undefined;
  values?: { itemId: string; value: number | null }[] | undefined;
}
/** Put on a day, and take off it, what was sent. Answers what really changed. */
async function changeDay(ctx: Ctx, on: string, i: DayInput): Promise<Change[]> {
  const wanted = new Map<string, number | null | undefined>();
  const items = new Map((await itemsOf(ctx.memberId)).map((x) => [x.id, x]));
  const want = (itemId: string, value: (item: Item) => number | null | undefined) => {
    const item = items.get(itemId);
    if (!item) throw notFound('tag or number');
    if (wanted.has(itemId)) throw invalid(`${item.name} is there twice.`);
    wanted.set(itemId, value(item));
  };
  for (const x of i.add ?? []) want(x, (item) => fit(item, null));
  for (const x of i.remove ?? []) want(x, () => undefined);
  for (const v of i.values ?? []) want(v.itemId, (item) => (v.value === null ? undefined : fit(item, v.value)));
  if (!wanted.size) return [];
  const there = new Map(
    (
      await db()
        .selectFrom('journalEntries')
        .select(['itemId', 'value'])
        .where('memberId', '=', ctx.memberId)
        .where('entryDate', '=', on)
        .where('itemId', 'in', [...wanted.keys()])
        .forUpdate()
        .execute()
    ).map((e) => [e.itemId, num(e.value)] as const),
  );
  const changes = [...wanted]
    .map(([itemId, after]): Change => ({ itemId, before: there.get(itemId), after }))
    .filter((c) => c.before !== c.after);
  const gone = changes.filter((c) => c.after === undefined).map((c) => c.itemId),
    set = changes.filter((c) => c.after !== undefined);
  if (gone.length)
    await db().deleteFrom('journalEntries').where('entryDate', '=', on).where('itemId', 'in', gone).execute();
  if (set.length)
    await db()
      .insertInto('journalEntries')
      .values(set.map((c) => ({ memberId: ctx.memberId, itemId: c.itemId, entryDate: on, value: c.after! })))
      .onConflict((oc) =>
        oc.columns(['itemId', 'entryDate']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })),
      )
      .execute();
  // What is on the day isn't turned down any more.
  const put = [...wanted].filter(([, v]) => v !== undefined).map(([x]) => x);
  if (put.length)
    await db().deleteFrom('journalDeclined').where('entryDate', '=', on).where('itemId', 'in', put).execute();
  return changes;
}
/** Not to be offered on this day again. */
const turnDown = async (memberId: string, on: string, itemIds: string[]): Promise<void> => {
  if (itemIds.length)
    await db()
      .insertInto('journalDeclined')
      .values(itemIds.map((itemId) => ({ memberId, itemId, entryDate: on })))
      .onConflict((oc) => oc.columns(['itemId', 'entryDate']).doNothing())
      .execute();
};
/** Leave out what the day already has an answer for: that wins over an offer. */
async function unanswered(memberId: string, on: string, i: DayInput): Promise<DayInput> {
  const rows = await db()
    .selectFrom('journalEntries')
    .select('itemId')
    .where('memberId', '=', memberId)
    .where('entryDate', '=', on)
    .execute();
  const there = new Set(rows.map((e) => e.itemId));
  return {
    add: i.add?.filter((x) => !there.has(x)),
    values: i.values?.filter((v) => !there.has(v.itemId)),
    remove: i.remove,
  };
}
/** What the assistant changed, note by note, oldest first: on one day, or on all. */
const changesOf = async (ctx: Ctx, on?: string) =>
  (
    await db()
      .selectFrom('journalNotes')
      .select(['id', 'entryDate', 'changes'])
      .where('memberId', '=', ctx.memberId)
      .where('changes', 'is not', null)
      .$if(on !== undefined, (q) => q.where('entryDate', '=', on!))
      .orderBy('id')
      .execute()
  ).map((n) => ({ ...n, changes: n.changes as unknown as Change[] }));
/** Its notes are the assistant's to write and nobody else's, so keeping them true to the day is the system's work. */
const saveChanges = async (notes: { id: string; changes: Change[] }[]): Promise<void> => {
  if (notes.length)
    await elevate('system', async () => {
      for (const n of notes)
        await db()
          .updateTable('journalNotes')
          .set({ changes: JSON.stringify(n.changes) })
          .where('id', '=', n.id)
          .execute();
    });
};
const review = (memberId: string, on: string, seenAt: string | undefined) =>
  db()
    .insertInto('journalReviews')
    .values({
      memberId,
      entryDate: on,
      ...(seenAt ? { createdAt: sql<Date>`least(${seenAt}::timestamptz, now())` } : {}),
    })
    .onConflict((oc) => oc.columns(['memberId', 'entryDate']).doNothing())
    .execute();

async function measures(memberId: string, only: readonly JournalMeasure[], between: { from: string; to: string }) {
  const markers = await db()
    .selectFrom('healthBiomarkers')
    .select(['id', 'key', 'domain', 'defaultAggregation', 'canonicalUnit as unit'])
    .where('key', 'in', only)
    .where('deletedAt', 'is', null)
    .execute();
  // The journal says how long a night was in hours and minutes, whatever unit the household keeps it in.
  const found = await measuredDays(
    memberId,
    markers.map((m) => (m.key === 'sleep-duration' ? { ...m, as: 'min' } : m)),
    between,
  );
  return new Map(
    markers.map((m, n) => [m.key as JournalMeasure, new Map(found[n]!.days.map((d) => [d.on, d.value]))] as const),
  );
}

/**
 * What a person's trackers recorded, as far as the reader may see it, a session once however many of them did, with when
 * the first of them brought it in: another one adding its part later is no news.
 */
async function workoutsOf(memberId: string, between: { from: string; to: string }) {
  const rows = await db()
    .selectFrom('healthWorkouts')
    .select(['source', 'title', 'sport', 'measuredOn', 'startedAt', 'endedAt', 'createdAt'])
    .where('memberId', '=', memberId)
    // A day either side, for a session two trackers put on different days.
    .where('measuredOn', '>=', addDays(between.from, -1))
    .where('measuredOn', '<=', addDays(between.to, 1))
    .execute();
  return sessionsOf(rows.map((r) => ({ ...r, source: r.source as WorkoutSource })))
    .map((records) => ({
      ...headOf(records),
      at: new Date(Math.min(...records.map((r) => r.createdAt.getTime()))),
    }))
    .filter((w) => w.on >= between.from && w.on <= between.to);
}

/** What a day not looked over yet is offered, for the numbers that are offered anything and aren't on it. */
async function suggestions(on: string, items: Item[], there: ReadonlySet<string>) {
  const ask = items.filter((x) => x.kind !== 'tag' && x.suggest !== 'none' && !x.putAwayAt && !there.has(x.id));
  const before = ask.length
    ? await db()
        .selectFrom('journalEntries')
        .select(['itemId', 'entryDate', 'value'])
        .where(
          'itemId',
          'in',
          ask.map((x) => x.id),
        )
        .where('entryDate', '<', on)
        .where('entryDate', '>=', addDays(on, -USUAL_DAYS))
        .orderBy('entryDate')
        .execute()
    : [];
  const by = Map.groupBy(before, (e) => e.itemId);
  return new Map(
    ask.map((x) => {
      const past = by.get(x.id) ?? [],
        last = past.at(-1);
      return [
        x.id,
        x.suggest === 'usual'
          ? usual(past.map((e) => num(e.value)!))
          : last?.entryDate === addDays(on, -1)
            ? num(last.value)
            : null,
      ] as const;
    }),
  );
}

/** Each looked-over day an item says something about, and whether it had it. */
function sides(
  item: Item,
  reviews: readonly { on: string; at: Date }[],
  entries: ReadonlyMap<string, number | null>,
  /**
   * Days a workout came in for after they were looked over: until the person says, they don't say there was none. Someone
   * who may not see the workouts isn't told of these, and has the days as they stand.
   */
  unsettled: ReadonlySet<string>,
  declined: ReadonlySet<string>,
): { days: { on: string; had: boolean }[]; from: number | null } {
  if (item.kind === 'tag')
    // A day says no only to a tag that was there to be chosen when it was looked over.
    return {
      days: reviews
        .filter(
          (r) =>
            entries.has(r.on) ||
            (r.at >= item.offeredAt &&
              (!item.putAwayAt || r.at < item.putAwayAt) &&
              !(item.suggest === 'workout' && unsettled.has(r.on) && !declined.has(item.id + r.on))),
        )
        .map(({ on }) => ({ on, had: entries.has(on) })),
      from: null,
    };
  const known = reviews.filter((r) => entries.has(r.on)).map(({ on }) => ({ on, value: entries.get(on)! }));
  if (item.kind === 'offset') return { days: known.map((d) => ({ on: d.on, had: d.value !== 0 })), from: null };
  const from = moreFrom(
    item.steps!,
    known.map((d) => d.value),
  );
  return { days: known.map((d) => ({ on: d.on, had: d.value >= from })), from };
}
/** The items, the looked-over days and what they had, for comparing. */
async function compared(ctx: Ctx, memberId: string, days: number) {
  const now = await today(),
    start = addDays(now, -days);
  const [items, reviews, entries, workouts, declined] = await Promise.all([
    itemsOf(memberId),
    db()
      .selectFrom('journalReviews')
      .select(['entryDate as on', 'createdAt as at'])
      .where('memberId', '=', memberId)
      .where('entryDate', '>=', start)
      .orderBy('entryDate')
      .execute(),
    db()
      .selectFrom('journalEntries')
      .select(['itemId', 'entryDate', 'value'])
      .where('memberId', '=', memberId)
      .where('entryDate', '>=', start)
      .orderBy('entryDate')
      .execute(),
    workoutsOf(memberId, { from: start, to: now }),
    db()
      .selectFrom('journalDeclined')
      .select(['itemId', 'entryDate'])
      .where('memberId', '=', memberId)
      .where('entryDate', '>=', start)
      .execute(),
  ]);
  const looked = new Map(reviews.map((r) => [r.on, r.at]));
  const by = Map.groupBy(entries, (e) => e.itemId);
  return {
    now,
    start,
    reviews,
    items,
    declined: new Set(declined.map((d) => d.itemId + d.entryDate)),
    // The person's alone, as in get_day: another reader may see only the later record of a workout.
    unsettled: new Set(
      memberId === ctx.memberId ? workouts.filter((w) => w.at > (looked.get(w.on) ?? w.at)).map((w) => w.on) : [],
    ),
    entriesOf: (itemId: string) => new Map((by.get(itemId) ?? []).map((e) => [e.entryDate, num(e.value)])),
  };
}
/** A day goes with what was measured the morning after it, which holds that night too. */
const compareWith = (days: { on: string; had: boolean }[], measured: ReadonlyMap<string, number> | undefined) => {
  const known = days.flatMap((d) => {
    const value = measured?.get(addDays(d.on, 1));
    return value === undefined ? [] : [{ had: d.had, value }];
  });
  const of = (had: boolean) => known.filter((d) => d.had === had).map((d) => d.value);
  return compareDays(of(true), of(false));
};

/** A name the person already uses. An assistant is told only of those it can see: the rest are not its to know. */
async function freeName(ctx: Ctx, called: string, except?: string): Promise<void> {
  const taken = await db()
    .selectFrom('journalItems')
    .select('putAwayAt')
    .where('memberId', '=', ctx.memberId)
    .where(sql<boolean>`lower(name) = lower(${called})`)
    .$if(except !== undefined, (q) => q.where('id', '<>', except!))
    .executeTakeFirst();
  if (taken)
    throw conflict(
      taken.putAwayAt ? `You put away “${called}”. Bring it back instead.` : `You already have “${called}”.`,
    );
}
async function ownItem(ctx: Ctx, itemId: string): Promise<Item> {
  const item = (await itemsOf(ctx.memberId)).find((x) => x.id === itemId);
  if (!item) throw notFound('tag or number');
  return item;
}
const itemFields = {
  name: name(60).optional(),
  hint: z.string().trim().max(40).optional().describe('What a number means: “cups”, “calm to very high”'),
  steps: z
    .array(z.number().finite().min(-1e6).max(1e6))
    .length(5)
    .refine((s) => s.every((v, n) => n === 0 || v > s[n - 1]!), 'Each step has to be more than the one before.')
    .optional()
    .describe('The five values a number can have, lowest first'),
  openEnded: z.boolean().optional().describe('Whether the last step stands for everything above it too, as in 4+'),
  suggest: z
    .enum(keys(JOURNAL_SUGGEST))
    .optional()
    .describe('What a day not looked over yet is offered. It counts only once the person says the day is right'),
};

export const journal = {
  'journal.get_day': action({
    summary:
      'One day of a person’s journal: their topics with the tags and numbers in each, what the day has, notes, and what was measured the night before. A suggested value is only an offer until the person says the day is right: never report it as what happened. Recorded is what a tracker recorded that day',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, date: date.optional().describe('Today if left out') }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId),
        now = await today(),
        on = await pastDay(i.date),
        started = await journalOf(memberId),
        { rows } = await sql<{ at: Date }>`select now() as at`.execute(db()),
        seenAt = rows[0]!.at.toISOString();
      const base = { memberId, date: on, today: now, started: !!started, visibility: started?.visibility ?? null };
      const week = Array.from({ length: 7 }, (_, n) => addDays(on, Math.min(3, daysBetween(on, now)) - 6 + n));
      const [topics, items, entries, notes, reviews, night, workouts, declined, agent] = await Promise.all([
        topicsOf(memberId),
        itemsOf(memberId),
        db()
          .selectFrom('journalEntries')
          .select(['itemId', 'entryDate', 'value'])
          .where('memberId', '=', memberId)
          .where('entryDate', '>=', week[0]!)
          .where('entryDate', '<=', week[6]!)
          .execute(),
        db()
          .selectFrom('journalNotes')
          .select(['id', 'body', 'agentName', 'changes', 'createdAt'])
          .where('memberId', '=', memberId)
          .where('entryDate', '=', on)
          .orderBy('id')
          .execute(),
        db()
          .selectFrom('journalReviews')
          .select(['entryDate', 'createdAt'])
          .where('memberId', '=', memberId)
          .where('entryDate', '>=', week[0]!)
          .where('entryDate', '<=', week[6]!)
          .execute(),
        measures(memberId, ['recovery-score', 'sleep-duration'], { from: on, to: on }),
        workoutsOf(memberId, { from: on, to: on }),
        db()
          .selectFrom('journalDeclined')
          .select('itemId')
          .where('memberId', '=', memberId)
          .where('entryDate', '=', on)
          .execute(),
        db()
          .selectFrom('agents')
          .select('name')
          .where('memberId', '=', memberId)
          .where('enabled', '=', true)
          .executeTakeFirst(),
      ]);
      const has = new Map(entries.filter((e) => e.entryDate === on).map((e) => [e.itemId, num(e.value)])),
        reviewed = new Set(reviews.map((r) => r.entryDate)),
        logged = new Set(entries.map((e) => e.entryDate)),
        names = new Map(items.map((x) => [x.id, x]));
      const no = new Set(declined.map((d) => d.itemId));
      const offered = reviewed.has(on) ? new Map() : await suggestions(on, items, new Set([...has.keys(), ...no]));
      const lookedAt = reviews.find((r) => r.entryDate === on)?.createdAt;
      // Still offered on a day looked over before the workout came in, which nothing changes but the person. Another reader
      // may see only the later record of one the person already knew of, so it is no news to them.
      const news = workouts.some((w) => !lookedAt || (memberId === ctx.memberId && w.at > lookedAt));
      return {
        ...base,
        // Sent back when the person calls the day right, so it is right as of what they saw.
        seenAt,
        assistant: agent?.name ?? null,
        reviewed: reviewed.has(on),
        topics: topics.map((t) => ({
          ...t,
          items: items
            .filter((x) => x.topicId === t.id && (!x.putAwayAt || has.has(x.id)))
            .map(({ offeredAt: _o, putAwayAt, topicId: _t, ...x }) => ({
              ...x,
              putAway: !!putAwayAt,
              on: has.has(x.id),
              value: has.get(x.id) ?? null,
              /** A tag that is offered. For a number, what is suggested says so. */
              offered: x.suggest === 'workout' && news && !putAwayAt && !has.has(x.id) && !no.has(x.id),
              recorded:
                x.suggest === 'workout'
                  ? workouts.map((w) => ({
                      sport: w.name,
                      minutes: Math.round((w.endedAt.getTime() - w.startedAt.getTime()) / 60_000),
                    }))
                  : [],
              suggested: (offered.get(x.id) as number | null | undefined) ?? null,
            })),
        })),
        notes: notes
          .map(({ changes, ...n }) => ({
            ...n,
            // Named as they are now. One the reader can't see is left out.
            changes: ((changes ?? []) as unknown as Change[]).flatMap((c) => {
              const item = names.get(c.itemId);
              return item
                ? [{ itemId: c.itemId, name: item.name, value: c.after ?? null, removed: c.after === undefined }]
                : [];
            }),
          }))
          // One with nothing left to show would only tell that there was something.
          .filter((n) => n.body || n.changes.length),
        week: week.map((d) => ({ date: d, logged: logged.has(d), reviewed: reviewed.has(d) })),
        lastNight: {
          recovery: night.get('recovery-score')?.get(on) ?? null,
          sleepMinutes: night.get('sleep-duration')?.get(on) ?? null,
        },
      };
    },
  }),
  'journal.list_items': action({
    summary:
      'Every topic of a person’s journal with its tags and numbers, those put away too, and how many days have each',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const [topics, items, counts] = await Promise.all([
        topicsOf(memberId),
        itemsOf(memberId),
        db()
          .selectFrom('journalEntries')
          .select((eb) => ['itemId', eb.fn.countAll<number>().as('days'), eb.fn.max('entryDate').as('lastOn')])
          .where('memberId', '=', memberId)
          .groupBy('itemId')
          .execute(),
      ]);
      const used = new Map(counts.map((c) => [c.itemId, c]));
      return topics.map((t) => ({
        ...t,
        items: items
          .filter((x) => x.topicId === t.id)
          .map(({ offeredAt: _o, putAwayAt, ...x }) => ({
            ...x,
            putAway: !!putAwayAt,
            days: Number(used.get(x.id)?.days ?? 0),
            lastOn: used.get(x.id)?.lastOn ?? null,
          })),
      }));
    },
  }),
  'journal.start': action({
    summary: 'Start your journal, with topics to make your own',
    area: 'health',
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({}),
    run: async (ctx) => {
      const made = await db()
        .insertInto('journals')
        .values({ memberId: ctx.memberId })
        .onConflict((oc) => oc.columns(['householdId', 'memberId']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!made) return;
      for (const t of STARTER_TOPICS) {
        const topic = await db()
          .insertInto('journalTopics')
          .values({ memberId: ctx.memberId, name: t.name })
          .returning('id')
          .executeTakeFirstOrThrow();
        const base = { memberId: ctx.memberId, topicId: topic.id };
        await db()
          .insertInto('journalItems')
          .values([
            ...t.numbers.map((n) => ({
              ...base,
              kind: n.steps === 'offset' ? 'offset' : 'number',
              name: n.name,
              hint: n.hint,
              steps: n.steps === 'offset' ? null : [...n.steps],
              openEnded: n.openEnded ?? false,
              suggest: n.suggest ?? 'none',
            })),
            ...(t.workout ? [{ ...base, kind: 'tag', name: t.workout, suggest: 'workout' }] : []),
            ...t.tags.map((x) => ({ ...base, kind: 'tag', name: x })),
            ...(t.justMe ?? []).map((x) => ({ ...base, kind: 'tag', name: x, justMe: true })),
          ])
          .execute();
      }
    },
  }),
  'journal.set_visibility': action({
    summary:
      'Choose who sees your journal: only you, or the adults of the household too. What is marked Just me stays yours',
    area: 'health',
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({ visibility: z.enum(['only_me', 'person_and_adults']) }),
    run: async (ctx, i) => {
      await mine(ctx);
      await db().updateTable('journals').set(i).where('memberId', '=', ctx.memberId).execute();
    },
  }),
  'journal.log': action({
    summary:
      'Add to a day of your person’s journal: tags to put on or take off, numbers, and a note. Get the ids from journal.get_day. Log only what the person told you, never a suggested value or a guess. The person sees what you changed and can undo it',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      date: date.optional().describe('Today if left out'),
      add: z.array(id).max(100).optional().describe('Tags the day had'),
      remove: z.array(id).max(100).optional().describe('Tags and numbers to take off the day'),
      values: values.optional(),
      note: text().optional().describe('A short note for the day, in plain words'),
      onlyEmpty: z.boolean().optional().describe('Leave what the day already has as it is'),
    }),
    ownOnly: own,
    run: async (ctx, { date: d, note, onlyEmpty, ...i }) => {
      await mine(ctx);
      const on = await pastDay(d),
        changes = await changeDay(ctx, on, onlyEmpty ? await unanswered(ctx.memberId, on, i) : i),
        body = note?.trim() ?? '';
      // An assistant turns down only what it took off, which the person sees and can undo.
      await turnDown(
        ctx.memberId,
        on,
        ctx.agent
          ? changes.filter((c) => c.after === undefined).map((c) => c.itemId)
          : [...(i.remove ?? []), ...(i.values ?? []).filter((v) => v.value === null).map((v) => v.itemId)],
      );
      if (body || (ctx.agent && changes.length))
        await db()
          .insertInto('journalNotes')
          .values({
            memberId: ctx.memberId,
            entryDate: on,
            body,
            agentName: ctx.agent?.name ?? null,
            changes: ctx.agent && changes.length ? JSON.stringify(changes) : null,
          })
          .execute();
      // A day the person called right isn't, once someone else has changed it.
      if (ctx.agent && changes.length)
        await db()
          .deleteFrom('journalReviews')
          .where('memberId', '=', ctx.memberId)
          .where('entryDate', '=', on)
          .execute();
      return { date: on, changed: changes.length, noted: !!body };
    },
  }),
  'journal.confirm_day': action({
    summary: 'Say a day is right, with the suggested values you were shown. From then on it counts in Trends',
    area: 'health',
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({
      date,
      values: values.default([]),
      add: z.array(id).max(100).default([]),
      seenAt: z.iso.datetime().optional(),
    }),
    run: async (ctx, i) => {
      await mine(ctx);
      const on = await pastDay(i.date);
      await changeDay(ctx, on, await unanswered(ctx.memberId, on, { values: i.values, add: i.add }));
      await review(ctx.memberId, on, i.seenAt);
    },
  }),
  'journal.save_note': action({
    summary: 'Write a note on a day of the journal, or change one of your own',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      date: date.optional().describe('For a new note. Today if left out'),
      body: text().trim().min(1, 'Write something first.'),
    }),
    ownOnly: own,
    run: async (ctx, i) => {
      await mine(ctx);
      const saved = i.id
        ? await db()
            .updateTable('journalNotes')
            .set({ body: i.body })
            .where('id', '=', i.id)
            .returning('id')
            .executeTakeFirst()
        : await db()
            .insertInto('journalNotes')
            .values({
              memberId: ctx.memberId,
              entryDate: await pastDay(i.date),
              body: i.body,
              agentName: ctx.agent?.name ?? null,
            })
            .returning('id')
            .executeTakeFirst();
      if (!saved) throw notFound('note');
      return saved;
    },
  }),
  'journal.delete_note': action({
    summary: 'Delete a note from the journal. What the day has stays as it is',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: own,
    run: async (ctx, i) => {
      await mine(ctx);
      const gone = await db().deleteFrom('journalNotes').where('id', '=', i.id).returning('changes').executeTakeFirst();
      if (!gone) throw notFound('note');
      // It is how the person sees what changed, and takes it back.
      if (ctx.agent && gone.changes)
        throw forbidden('That note says what you changed. Only the person can take it away.');
    },
  }),
  'journal.undo_note': action({
    summary: 'Take back what your assistant changed with a note, and the note with it',
    area: 'health',
    effect: 'write',
    mcp: 'app_only',
    input: byId,
    run: async (ctx, i) => {
      await mine(ctx);
      const note = await db()
        .deleteFrom('journalNotes')
        .where('id', '=', i.id)
        .where('agentName', 'is not', null)
        .returning(['id', 'entryDate', 'changes'])
        .executeTakeFirst();
      if (!note) throw notFound('note');
      const later = (await changesOf(ctx, note.entryDate)).filter((n) => n.id > note.id),
        touched = new Set<string>();
      const [items, entries] = await Promise.all([
        itemsOf(ctx.memberId),
        db()
          .selectFrom('journalEntries')
          .select(['itemId', 'value'])
          .where('memberId', '=', ctx.memberId)
          .where('entryDate', '=', note.entryDate)
          .execute(),
      ]);
      const now = new Map(entries.map((e) => [e.itemId, num(e.value)])),
        known = new Map(items.map((x) => [x.id, x]));
      const back = ((note.changes ?? []) as unknown as Change[]).filter((c) => {
        const item = known.get(c.itemId);
        // The assistant changed it again since: that change now goes back to where this one started.
        const next = later.find((n) => n.changes.some((x) => x.itemId === c.itemId));
        if (next) {
          const again = next.changes.find((x) => x.itemId === c.itemId)!;
          if (again.before === c.after) {
            again.before = c.before;
            touched.add(next.id);
          }
          return false;
        }
        // What the person has changed since is theirs, and stays. So does what no longer fits its number's steps.
        return (
          item &&
          now.get(c.itemId) === c.after &&
          (typeof c.before !== 'number' || !item.steps || item.steps.includes(c.before))
        );
      });
      await saveChanges(later.filter((n) => touched.has(n.id)));
      await changeDay(ctx, note.entryDate, {
        remove: back.filter((c) => c.before === undefined).map((c) => c.itemId),
        add: back.filter((c) => c.before === null).map((c) => c.itemId),
        values: back.flatMap((c) => (typeof c.before === 'number' ? [{ itemId: c.itemId, value: c.before }] : [])),
      });
    },
  }),
  'journal.save_topic': action({
    summary: 'Add a topic to the journal, or rename one',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), name: name(60) }),
    ownOnly: own,
    run: async (ctx, i) => {
      await mine(ctx);
      const saved = i.id
        ? await db()
            .updateTable('journalTopics')
            .set({ name: i.name })
            .where('id', '=', i.id)
            .returning('id')
            .executeTakeFirst()
        : await db()
            .insertInto('journalTopics')
            .values({ memberId: ctx.memberId, name: i.name })
            .returning('id')
            .executeTakeFirst();
      if (!saved) throw notFound('topic');
      return saved;
    },
  }),
  // Not for an assistant: being refused would tell it that a topic it sees as empty holds something it may not know of.
  'journal.delete_topic': action({
    summary: 'Delete a topic that has no tags or numbers left',
    area: 'health',
    effect: 'delete',
    mcp: 'app_only',
    input: byId,
    run: async (ctx, i) => {
      await mine(ctx);
      // Held, so nothing is added to it between the look and the delete.
      const topic = await db()
        .selectFrom('journalTopics')
        .select('id')
        .where('id', '=', i.id)
        .where('memberId', '=', ctx.memberId)
        .forUpdate()
        .executeTakeFirst();
      if (!topic) throw notFound('topic');
      if ((await itemsOf(ctx.memberId)).some((x) => x.topicId === topic.id))
        throw conflict('Move or delete what is in this topic first, what you put away too.');
      await db().deleteFrom('journalTopics').where('id', '=', topic.id).execute();
    },
  }),
  'journal.save_item': action({
    summary:
      'Add a tag or a number to a topic of the journal, or change one: rename it, move it, or put it away so it is no longer offered. Its days are kept',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      topicId: id.optional(),
      kind: z
        .enum(keys(JOURNAL_KINDS))
        .optional()
        .describe('Only for a new one: offset is hours before or after, such as -3 or 5.5'),
      ...itemFields,
      justMe: z.boolean().optional().describe('Only a person can lock or unlock it, in the app'),
      putAway: z.boolean().optional(),
    }),
    ownOnly: own,
    run: async (ctx, { id: itemId, kind, putAway, ...v }) => {
      if (ctx.agent && v.justMe !== undefined) throw forbidden('Only a person can lock or unlock a tag, in the app.');
      await mine(ctx);
      const old = itemId ? await ownItem(ctx, itemId) : null;
      const type = old?.kind ?? kind;
      if (!type || (!old && (!v.name || !v.topicId))) throw invalid('Give a topic, a kind and a name.');
      if (old && kind && kind !== old.kind)
        throw invalid('A tag can’t become a number, nor a number a tag. Add a new one.');
      if (
        type === 'tag' &&
        (v.hint || v.steps || v.openEnded || (v.suggest && !['none', 'workout'].includes(v.suggest)))
      )
        throw invalid('A tag has no steps or hint, and only a workout can suggest it.');
      if (type !== 'tag' && v.suggest === 'workout') throw invalid('A workout can suggest a tag, not a number.');
      if (type === 'offset' && (v.steps || v.openEnded)) throw invalid('Hours either way have no steps.');
      if (type === 'number' && !old && !v.steps) throw invalid('Give the five steps.');
      if (old && v.steps && JSON.stringify(v.steps) !== JSON.stringify(old.steps)) {
        const used = await db()
          .selectFrom('journalEntries')
          .select('id')
          .where('itemId', '=', old.id)
          .limit(1)
          .executeTakeFirst();
        if (used) throw conflict(`Days already have ${old.name}, so its steps stay. Put it away and add a new one.`);
      }
      if (v.topicId && !(await topicsOf(ctx.memberId)).some((t) => t.id === v.topicId)) throw notFound('topic');
      if (v.name || v.justMe !== undefined) await freeName(ctx, v.name ?? old!.name, old?.id);
      const set = given({
        ...v,
        putAwayAt: putAway === undefined ? undefined : putAway ? (old?.putAwayAt ?? sql<Date>`now()`) : null,
      });
      if (!old)
        return db()
          .insertInto('journalItems')
          .values({ ...set, memberId: ctx.memberId, kind: type, name: v.name!, topicId: v.topicId! })
          .returning('id')
          .executeTakeFirstOrThrow();
      // Back after days were looked over without it: those said nothing about it, so it starts anew.
      const missed =
        old.putAwayAt && putAway === false
          ? await db()
              .selectFrom('journalReviews')
              .select('id')
              .where('memberId', '=', ctx.memberId)
              .where('createdAt', '>=', old.putAwayAt)
              .limit(1)
              .executeTakeFirst()
          : undefined;
      if (missed) Object.assign(set, { offeredAt: sql<Date>`now()` });
      if (Object.keys(set).length) await db().updateTable('journalItems').set(set).where('id', '=', old.id).execute();
      return { id: old.id };
    },
  }),
  'journal.merge_items': action({
    summary: 'Merge one tag or number into another that means the same. Its days move over, and it is gone',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id: id.describe('The one that goes'), intoId: id.describe('The one that stays') }),
    ownOnly: own,
    run: async (ctx, i) => {
      if (i.id === i.intoId) throw invalid('Choose another one to merge into.');
      await mine(ctx);
      const [from, into] = [await ownItem(ctx, i.id), await ownItem(ctx, i.intoId)];
      if (from.kind !== into.kind || JSON.stringify(from.steps) !== JSON.stringify(into.steps))
        throw invalid('Only two tags, or two numbers with the same steps, can be merged.');
      // Its days would show to whoever sees the other.
      if (from.justMe !== into.justMe) throw invalid('One of them is Just me. Lock or unlock one of the two first.');
      const moved = await db()
        .updateTable('journalEntries')
        .set({ itemId: into.id })
        .where('itemId', '=', from.id)
        .where('entryDate', 'not in', (eb) =>
          eb.selectFrom('journalEntries as e').select('e.entryDate').where('e.itemId', '=', into.id),
        )
        .returning('entryDate')
        .execute();
      // The assistant's changes follow, so they can still be taken back. Where the day has the other one of its own, or a
      // note names both, that one's story is the one to keep.
      const days = new Set(moved.map((e) => e.entryDate)),
        notes = (await changesOf(ctx)).filter((n) => n.changes.some((c) => c.itemId === from.id));
      for (const n of notes) {
        const follows = days.has(n.entryDate) && !n.changes.some((c) => c.itemId === into.id);
        n.changes = n.changes.flatMap((c) => (c.itemId !== from.id ? [c] : follows ? [{ ...c, itemId: into.id }] : []));
      }
      await saveChanges(notes);
      if (from.offeredAt < into.offeredAt)
        await db().updateTable('journalItems').set({ offeredAt: from.offeredAt }).where('id', '=', into.id).execute();
      await db().deleteFrom('journalItems').where('id', '=', from.id).execute();
      return { id: into.id };
    },
  }),
  'journal.delete_item': action({
    summary: 'Delete a tag or a number from the journal, and take it off every day. Putting it away keeps its days',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: own,
    run: async (ctx, i) => {
      await mine(ctx);
      const item = await ownItem(ctx, i.id);
      await db().deleteFrom('journalItems').where('id', '=', item.id).execute();
    },
  }),
  'journal.trends': action({
    summary:
      'How days with each tag, or more of a number, compare with days without it: sleep that night, or recovery the next morning. Only days the person looked over count. This shows what goes together, never a cause; where clear is false the difference could be chance',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      measure: z.enum(MEASURES).default('recovery-score'),
      days: z.number().int().min(14).max(3650).default(90).describe('How many days back. 90 if left out.'),
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId),
        c = await compared(ctx, memberId, i.days),
        measured = (await measures(memberId, [i.measure], { from: c.start, to: c.now })).get(i.measure),
        topics = new Map((await topicsOf(memberId)).map((t) => [t.id, t.name]));
      return {
        memberId,
        measure: i.measure,
        days: i.days,
        reviewedDays: c.reviews.length,
        // Looked over, and measured the morning after.
        comparedDays: c.reviews.filter((r) => measured?.has(addDays(r.on, 1))).length,
        items: c.items
          .map((x) => {
            const s = sides(x, c.reviews, c.entriesOf(x.id), c.unsettled, c.declined);
            return {
              id: x.id,
              name: x.name,
              topic: topics.get(x.topicId)!,
              kind: x.kind,
              hint: x.hint,
              justMe: x.justMe,
              orMore: s.from,
              ...compareWith(s.days, measured),
            };
          })
          .filter((x) => x.withDays > 0),
      };
    },
  }),
  'journal.get_item': action({
    summary:
      'One tag or number of the journal: how days with it compare on recovery, sleep, heart rate variability and resting heart rate, what is often on the same day, and its latest days',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      id,
      days: z.number().int().min(14).max(3650).default(90).describe('How many days back. 90 if left out.'),
    }),
    run: async (ctx, i) => {
      const row = await db().selectFrom('journalItems').select('memberId').where('id', '=', i.id).executeTakeFirst();
      if (!row) throw notFound('tag or number');
      const c = await compared(ctx, row.memberId, i.days),
        measured = await measures(row.memberId, MEASURES, { from: c.start, to: c.now }),
        item = c.items.find((x) => x.id === i.id)!,
        entries = c.entriesOf(item.id),
        s = sides(item, c.reviews, entries, c.unsettled, c.declined),
        had = new Set(s.days.filter((d) => d.had).map((d) => d.on)),
        recovery = measured.get('recovery-score');
      return {
        id: item.id,
        memberId: row.memberId,
        name: item.name,
        topicId: item.topicId,
        kind: item.kind,
        hint: item.hint,
        steps: item.steps,
        openEnded: item.openEnded,
        suggest: item.suggest,
        justMe: item.justMe,
        putAway: !!item.putAwayAt,
        orMore: s.from,
        from: c.start,
        to: c.now,
        measures: MEASURES.map((key) => ({ key, ...compareWith(s.days, measured.get(key)) })),
        // Each morning's recovery, and whether the day before had it. Null: that day says nothing either way.
        chart: [...(recovery ?? [])].map(([on, value]) => ({
          on,
          value,
          had: s.days.find((d) => d.on === addDays(on, -1))?.had ?? null,
        })),
        together: c.items
          .filter((x) => x.id !== item.id && x.kind === 'tag')
          .map((x) => {
            const days = [...c.entriesOf(x.id).keys()].filter((d) => had.has(d)).length;
            return { id: x.id, name: x.name, justMe: x.justMe, days };
          })
          .filter((x) => x.days > 1)
          .sort((a, b) => b.days - a.days)
          .slice(0, 6),
        latest: [...entries]
          .reverse()
          .slice(0, 10)
          .map(([on, value]) => ({ on, value, recovery: recovery?.get(addDays(on, 1)) ?? null })),
      };
    },
  }),
};

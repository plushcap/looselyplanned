import { addDays } from '@lp/shared';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, today, withScope } from '../db/db.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { registry } from './registry.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
let owner: Ctx, adult: Ctx, teen: Ctx, juno: Ctx, now: string;
type Item = { id: string; name: string; on: boolean; value: number | null; suggested: number | null; justMe: boolean };
/** A run of 42 minutes, as a tracker brings it in. */
const recordRun = (who: Ctx, on: string) =>
  withScope({ kind: 'system', householdId: who.householdId }, () =>
    db()
      .insertInto('healthWorkouts')
      .values({
        memberId: who.memberId,
        source: 'whoop',
        externalId: `w:${on}`,
        sport: 'running',
        measuredOn: on,
        startedAt: new Date(`${on}T07:00:00Z`),
        endedAt: new Date(`${on}T07:42:00Z`),
      })
      .execute(),
  );
const items = async (ctx: Ctx, input: object = {}): Promise<Item[]> =>
  (await run(ctx, 'journal.get_day', input)).topics.flatMap((t: { items: Item[] }) => t.items);
const idOf = async (ctx: Ctx, name: string): Promise<string> => {
  const found = (await run(ctx, 'journal.list_items'))
    .flatMap((t: { items: Item[] }) => t.items)
    .find((x: Item) => x.name === name);
  return found.id;
};

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Ada');
  teen = await addMember(owner, 'Theo');
  juno = await agentFor(owner);
  now = await as(owner, today);
});

describe('starting', () => {
  it('is the person’s to do, and gives them topics of their own once', async () => {
    expect(await run(owner, 'journal.get_day')).toMatchObject({ started: false, topics: [] });
    await expect(run(juno, 'journal.start')).rejects.toMatchObject({ status: 403 });
    await expect(run(juno, 'journal.log', { note: 'Slept well' })).rejects.toMatchObject({
      code: 'JOURNAL_NOT_STARTED',
    });
    await run(owner, 'journal.start');
    await run(owner, 'journal.start');
    const day = await run(owner, 'journal.get_day');
    expect(day).toMatchObject({ started: true, reviewed: false, date: now });
    expect(day.topics).toHaveLength(8);
    expect(day.week).toHaveLength(7);
    expect(day.week.at(-1).date).toBe(now);
  });
});

describe('what an assistant sees', () => {
  it('never has a tag marked Just me, by any way in', async () => {
    const sex = await idOf(owner, 'Had sex');
    await run(owner, 'journal.log', { add: [sex] });
    expect((await items(owner)).find((x) => x.id === sex)).toMatchObject({ on: true, justMe: true });
    for (const [a, i] of [
      ['journal.get_day', {}],
      ['journal.list_items', {}],
      ['journal.trends', {}],
      ['journal.get_item', { id: await idOf(owner, 'Happy') }],
    ] as const)
      expect(JSON.stringify(await run(juno, a, i)), a).not.toMatch(new RegExp(`Had sex|Fight with|${sex}`));
    expect((await run(juno, 'journal.get_day')).week.at(-1).logged).toBe(false);
    for (const [a, i] of [
      ['journal.get_item', { id: sex }],
      ['journal.log', { add: [sex] }],
      ['journal.log', { remove: [sex] }],
      ['journal.save_item', { id: sex, name: 'Mine' }],
    ] as const)
      await expect(run(juno, a, i), a).rejects.toMatchObject({ status: 404 });
    // Nor does the database answer, whatever the code asks.
    const rows = await withScope(
      {
        kind: 'member',
        householdId: owner.householdId,
        memberId: owner.memberId,
        agentScopes: juno.agent!.scopes,
      },
      async () => ({
        items: await db().selectFrom('journalItems').select('id').where('justMe', '=', true).execute(),
        entries: await db().selectFrom('journalEntries').select('id').where('itemId', '=', sex).execute(),
      }),
    );
    expect(rows).toEqual({ items: [], entries: [] });
  });
  it('isn’t given away by a name being taken', async () => {
    const topicId = (await run(owner, 'journal.get_day')).topics[4].id;
    await run(juno, 'journal.save_item', { topicId, kind: 'tag', name: 'Had sex' });
    const twins = (await items(owner)).filter((x) => x.name === 'Had sex');
    expect(twins).toHaveLength(2);
    // The person is told, when they would have two of one name.
    await expect(
      run(owner, 'journal.save_item', { id: twins.find((x) => x.justMe)!.id, justMe: false }),
    ).rejects.toMatchObject({ status: 409 });
    await run(owner, 'journal.delete_item', { id: twins.find((x) => !x.justMe)!.id });
    await expect(run(juno, 'journal.delete_topic', { id: topicId })).rejects.toMatchObject({ status: 403 });
  });
  it('can’t lock or unlock, say a day is right, or share', async () => {
    const id = await idOf(owner, 'Happy');
    for (const [a, i] of [
      ['journal.save_item', { id, justMe: true }],
      ['journal.confirm_day', { date: now }],
      ['journal.set_open', { open: true }],
    ] as const)
      await expect(run(juno, a, i), a).rejects.toMatchObject({ status: 403 });
    await expect(
      withScope(
        { kind: 'member', householdId: owner.householdId, memberId: owner.memberId, agentScopes: juno.agent!.scopes },
        () => db().insertInto('journalReviews').values({ memberId: owner.memberId, entryDate: now }).execute(),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('needs the client to have health, to write in it or read it', async () => {
    const reader = await agentFor(owner, ['health:read']);
    expect((await run(reader, 'journal.get_day')).started).toBe(true);
    await expect(run(reader, 'journal.log', { note: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(run(await agentFor(owner, ['tasks:write']), 'journal.get_day')).rejects.toMatchObject({ status: 403 });
  });
});

describe('what others see', () => {
  it('is nothing until its person opens it, and never what is Just me', async () => {
    const memberId = owner.memberId;
    for (const who of [adult, teen])
      expect(await run(who, 'journal.get_day', { memberId })).toMatchObject({ started: false, topics: [], notes: [] });
    await run(owner, 'journal.set_open', { open: true });
    const seen = await run(adult, 'journal.get_day', { memberId });
    expect(seen.started).toBe(true);
    expect(JSON.stringify(seen)).not.toMatch(/Had sex|Fight with/);
    const happy = await idOf(owner, 'Happy');
    await run(owner, 'journal.log', { add: [happy] });
    // They read it. It is still only its person's to write in.
    await run(adult, 'journal.start');
    await expect(run(adult, 'journal.log', { add: [happy] })).rejects.toMatchObject({ status: 404 });
    await expect(run(adult, 'journal.save_item', { id: happy, name: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(
      as(adult, () => db().insertInto('journalEntries').values({ memberId, itemId: happy, entryDate: now }).execute()),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await run(teen, 'journal.get_day', { memberId })).started).toBe(true);
    // Open is open to people. An agent has its own person's journal alone, in the database too.
    const theirs = await agentFor(adult);
    expect((await run(theirs, 'journal.get_day', { memberId })).started).toBe(false);
    const rows = (c: Ctx) =>
      withScope(
        { kind: 'member', householdId: c.householdId, memberId: c.memberId, agentScopes: c.agent?.scopes },
        () => db().selectFrom('journalEntries').select('id').where('memberId', '=', memberId).execute(),
      );
    expect([(await rows(theirs)).length, (await rows(adult)).length > 0]).toEqual([0, true]);
    await run(owner, 'journal.set_open', { open: false });
    expect((await run(adult, 'journal.get_day', { memberId })).started).toBe(false);
    expect(await rows(adult)).toEqual([]);
    await expect(run(adult, 'journal.get_item', { id: happy })).rejects.toMatchObject({ status: 404 });
  });
});

describe('a day', () => {
  it('takes tags, steps and hours either way, and refuses what doesn’t fit', async () => {
    const on = addDays(now, -3),
      [coffee, zone, late] = [
        await idOf(owner, 'Coffees'),
        await idOf(owner, 'Time zone'),
        await idOf(owner, 'Late coffee'),
      ];
    await run(owner, 'journal.log', {
      date: on,
      add: [late],
      values: [
        { itemId: coffee, value: 6 },
        { itemId: zone, value: -3 },
      ],
    });
    const day = await items(owner, { date: on });
    expect(day.find((x) => x.id === coffee)!.value).toBe(4);
    expect(day.find((x) => x.id === zone)!.value).toBe(-3);
    expect(day.find((x) => x.id === late)!.on).toBe(true);
    for (const bad of [
      { values: [{ itemId: coffee, value: 1.5 }] },
      { values: [{ itemId: zone, value: 20 }] },
      { values: [{ itemId: zone, value: 5.1 }] },
      { values: [{ itemId: late, value: 1 }] },
      { add: [coffee] },
      { add: [late], remove: [late] },
      { date: addDays(now, 1), add: [late] },
    ])
      await expect(run(owner, 'journal.log', bad), JSON.stringify(bad)).rejects.toMatchObject({ status: 400 });
    // Some time zones are on the half hour.
    await run(owner, 'journal.log', { date: on, values: [{ itemId: zone, value: 10.5 }] });
    expect((await items(owner, { date: on })).find((x) => x.id === zone)!.value).toBe(10.5);
    await run(owner, 'journal.log', { date: on, values: [{ itemId: zone, value: -3 }] });
    await run(owner, 'journal.log', { date: on, remove: [late], values: [{ itemId: coffee, value: null }] });
    expect((await items(owner, { date: on })).filter((x) => x.on).map((x) => x.name)).toEqual(['Time zone']);
  });
  it('offers what is usual, which counts only once the day is called right', async () => {
    const coffee = await idOf(owner, 'Coffees'),
      zone = await idOf(owner, 'Time zone'),
      mood = await idOf(owner, 'Mood');
    for (const [back, value] of [
      [6, 2],
      [5, 3],
      [4, 2],
    ] as const)
      await run(owner, 'journal.log', { date: addDays(now, -back), values: [{ itemId: coffee, value }] });
    const on = addDays(now, -2);
    let day = await items(owner, { date: on });
    expect(day.find((x) => x.id === coffee)).toMatchObject({ on: false, value: null, suggested: 2 });
    // The day before was three hours behind.
    expect(day.find((x) => x.id === zone)).toMatchObject({ value: null, suggested: -3 });
    expect(day.find((x) => x.id === mood)!.suggested).toBeNull();
    // One that arrived meanwhile wins over the offer.
    await run(owner, 'journal.log', { date: on, values: [{ itemId: coffee, value: 1 }] });
    await run(owner, 'journal.confirm_day', {
      date: on,
      values: [
        { itemId: coffee, value: 2 },
        { itemId: zone, value: -3 },
      ],
    });
    day = await items(owner, { date: on });
    expect(day.find((x) => x.id === coffee)).toMatchObject({ value: 1, suggested: null });
    expect(day.find((x) => x.id === zone)).toMatchObject({ value: -3, suggested: null });
    expect((await run(owner, 'journal.get_day', { date: on })).reviewed).toBe(true);
    // Filling in what is usual leaves an answer that came in meanwhile, and one turned down stays away.
    const next = addDays(now, -1);
    await run(juno, 'journal.log', { date: next, values: [{ itemId: coffee, value: 3 }] });
    await run(owner, 'journal.log', { date: next, onlyEmpty: true, values: [{ itemId: coffee, value: 2 }] });
    expect((await items(owner, { date: next })).find((x) => x.id === coffee)!.value).toBe(3);
    await run(owner, 'journal.log', { date: next, values: [{ itemId: coffee, value: null }] });
    expect((await items(owner, { date: next })).find((x) => x.id === coffee)!.suggested).toBeNull();
    // Changing it afterwards is the person's own doing, and leaves it right.
    await run(owner, 'journal.log', { date: on, values: [{ itemId: coffee, value: 3 }] });
    expect((await run(owner, 'journal.get_day', { date: on })).reviewed).toBe(true);
  });
  it('offers a tag for a workout a tracker recorded, and leaves a day already looked over to the person', async () => {
    const who = await addMember(owner, 'Rio');
    await run(who, 'journal.start');
    const tag = await idOf(who, 'Worked out'),
      [on, late, after] = [addDays(now, -2), addDays(now, -4), addDays(now, -5)];
    const record = (d: string) => recordRun(who, d);
    const seen = async (d: string) => (await items(who, { date: d })).find((x) => x.id === tag)!;
    expect(await seen(on)).toMatchObject({ on: false, offered: false, recorded: [] });
    await record(on);
    expect(await seen(on)).toMatchObject({
      on: false,
      offered: true,
      recorded: [{ sport: 'Running', minutes: 42 }],
    });
    await run(who, 'journal.confirm_day', { date: on, add: [tag] });
    expect(await seen(on)).toMatchObject({ on: true, offered: false });
    // Called right without it, a day has none, and isn't asked again.
    await record(after);
    await run(who, 'journal.confirm_day', { date: after });
    expect(await seen(after)).toMatchObject({ on: false, offered: false });
    // One that comes in later changes nothing by itself.
    await run(who, 'journal.confirm_day', { date: late });
    await record(late);
    expect(await seen(late)).toMatchObject({ on: false, offered: true });
    expect((await run(who, 'journal.get_day', { date: late })).reviewed).toBe(true);
    await run(who, 'journal.set_open', { open: true });
    const theirs = await items(owner, { memberId: who.memberId, date: on });
    expect(theirs.find((x) => x.id === tag)).toMatchObject({ on: true, offered: false });
    // Turned down, on that day or any, it stays so. Taking it back on is a change of mind.
    await run(who, 'journal.log', { date: late, add: [tag] });
    await run(who, 'journal.log', { date: late, remove: [tag] });
    expect(await seen(late)).toMatchObject({ on: false, offered: false });
    // One that came in after the page was drawn wasn't seen when the day was called right.
    const drawn = addDays(now, -6),
      { seenAt } = await run(who, 'journal.get_day', { date: drawn });
    await record(drawn);
    await run(who, 'journal.confirm_day', { date: drawn, seenAt });
    expect(await seen(drawn)).toMatchObject({ on: false, offered: true });
    // A number can't be suggested by one, nor a tag by what is usual.
    const coffee = await idOf(who, 'Coffees');
    for (const bad of [
      { id: coffee, suggest: 'workout' },
      { id: tag, suggest: 'usual' },
    ])
      await expect(run(who, 'journal.save_item', bad)).rejects.toMatchObject({ status: 400 });
  });

  it('shows what the assistant changed, asks to be looked over again, and takes it back', async () => {
    const on = addDays(now, -2),
      coffee = await idOf(owner, 'Coffees'),
      nap = await idOf(owner, 'Nap'),
      ate = await idOf(owner, 'Ate out');
    await run(juno, 'journal.log', { date: on, note: 'Only a note' });
    expect((await run(owner, 'journal.get_day', { date: on })).reviewed).toBe(true);
    await run(juno, 'journal.log', {
      date: on,
      add: [nap, ate],
      values: [{ itemId: coffee, value: 0 }],
      note: 'A nap after lunch out',
    });
    const day = await run(owner, 'journal.get_day', { date: on }),
      note = day.notes.at(-1);
    expect(day.reviewed).toBe(false);
    expect(note).toMatchObject({ agentName: 'Agent Olive', body: 'A nap after lunch out' });
    expect(note.changes.map((c: { name: string }) => c.name).sort()).toEqual(['Ate out', 'Coffees', 'Nap']);
    await expect(run(juno, 'journal.undo_note', { id: note.id })).rejects.toMatchObject({ status: 403 });
    // The person put something right in between: that stays.
    await run(owner, 'journal.log', { date: on, remove: [ate] });
    await run(owner, 'journal.undo_note', { id: note.id });
    const after = await run(owner, 'journal.get_day', { date: on }),
      all = after.topics.flatMap((t: { items: Item[] }) => t.items);
    expect(all.find((x: Item) => x.id === coffee).value).toBe(3);
    expect(all.filter((x: Item) => x.id === nap || x.id === ate).some((x: Item) => x.on)).toBe(false);
    expect(after.notes.map((n: { body: string }) => n.body)).toEqual(['Only a note']);
  });
  it('keeps the person’s words from the assistant’s hands', async () => {
    const { id } = await run(owner, 'journal.save_note', { body: 'Long day' });
    await expect(run(juno, 'journal.save_note', { id, body: 'Changed' })).rejects.toMatchObject({ status: 404 });
    const theirs = await run(juno, 'journal.save_note', { body: 'From Juno' });
    await expect(run(owner, 'journal.save_note', { id: theirs.id, body: 'x' })).rejects.toMatchObject({ status: 404 });
    await run(juno, 'journal.save_note', { id: theirs.id, body: 'From Juno, again' });
    await run(owner, 'journal.delete_note', { id: theirs.id });
    expect((await run(owner, 'journal.get_day')).notes.map((n: { body: string }) => n.body)).toEqual(['Long day']);
  });
});

describe('topics, tags and numbers', () => {
  it('are renamed, put away, merged and deleted with their days', async () => {
    const topicId = (await run(owner, 'journal.save_topic', { name: 'Garden' })).id;
    await expect(run(owner, 'journal.save_topic', { name: 'garden' })).rejects.toMatchObject({ status: 409 });
    const make = async (name: string, more = {}) =>
      (await run(owner, 'journal.save_item', { topicId, kind: 'tag', name, ...more })).id;
    const [weeded, weeding, locked] = [
      await make('Weeded'),
      await make('Weeding'),
      await make('Secret tag', { justMe: true }),
    ];
    await expect(make('weeded')).rejects.toMatchObject({ status: 409 });
    const [a, b] = [addDays(now, -10), addDays(now, -11)];
    await run(owner, 'journal.log', { date: a, add: [weeded, weeding] });
    await run(owner, 'journal.log', { date: b, add: [weeding] });
    await expect(run(owner, 'journal.merge_items', { id: locked, intoId: weeded })).rejects.toMatchObject({
      status: 400,
    });
    await run(owner, 'journal.merge_items', { id: weeding, intoId: weeded });
    const listed = async () =>
      (await run(owner, 'journal.list_items')).find((t: { id: string }) => t.id === topicId).items;
    expect((await listed()).find((x: Item) => x.id === weeded)).toMatchObject({ days: 2, lastOn: a });
    await run(owner, 'journal.save_item', { id: weeded, name: 'Weeds', putAway: true });
    expect((await items(owner)).some((x) => x.id === weeded)).toBe(false);
    expect((await items(owner, { date: a })).find((x) => x.id === weeded)).toMatchObject({ name: 'Weeds', on: true });
    await expect(run(owner, 'journal.delete_topic', { id: topicId })).rejects.toMatchObject({ status: 409 });
    for (const id of [weeded, locked]) await run(owner, 'journal.delete_item', { id });
    await run(owner, 'journal.delete_topic', { id: topicId });
  });
  it('keeps a number’s steps once days have it, and refuses steps out of order', async () => {
    const id = await idOf(owner, 'Coffees'),
      topicId = (await run(owner, 'journal.get_day')).topics[0].id;
    await expect(run(owner, 'journal.save_item', { id, steps: [0, 2, 4, 6, 8] })).rejects.toMatchObject({
      status: 409,
    });
    for (const more of [{ steps: [1, 3, 2, 4, 5] }, {}])
      await expect(
        run(owner, 'journal.save_item', { topicId, kind: 'number', name: 'Water', ...more }),
      ).rejects.toMatchObject({ status: 400 });
    await run(owner, 'journal.save_item', { topicId, kind: 'number', name: 'Water', steps: [0, 2, 4, 6, 8] });
  });
});

describe('at the same time, and in any order', () => {
  const day = (back: number) => addDays(now, -back);
  const made = async (names: string[]) => {
    const topicId = (await run(owner, 'journal.get_day')).topics[0].id;
    return Promise.all(
      names.map(async (name) => (await run(owner, 'journal.save_item', { topicId, kind: 'tag', name })).id as string),
    );
  };
  const onDay = async (date: string) => new Map((await items(owner, { date })).map((x) => [x.id, x]));
  it('waits for a change under way before looking at the day', async () => {
    const [coffee, [a, b]] = [await idOf(owner, 'Coffees'), await made(['Race a', 'Race b'])];
    // An assistant's change is in and not yet saved, while the person does something else.
    const during = async (input: object, then: () => Promise<unknown>) => {
      let other: Promise<unknown> = Promise.resolve();
      await withScope(
        { kind: 'member', householdId: owner.householdId, memberId: owner.memberId, agentScopes: juno.agent!.scopes },
        async () => {
          await registry['journal.log']!.run(juno, input as never, undefined);
          other = then();
          await new Promise((r) => setTimeout(r, 150));
        },
      );
      await other;
    };
    await during({ date: day(20), values: [{ itemId: coffee, value: 0 }] }, () =>
      run(owner, 'journal.confirm_day', { date: day(20), values: [{ itemId: coffee, value: 4 }] }),
    );
    expect((await onDay(day(20))).get(coffee)!.value).toBe(0);
    await during({ date: day(21), add: [a!] }, () => run(owner, 'journal.merge_items', { id: a, intoId: b }));
    expect((await onDay(day(21))).get(b!)!.on).toBe(true);
    // The assistant's change follows the merge, and can still be taken back.
    const { notes } = await run(owner, 'journal.get_day', { date: day(21) });
    expect(notes[0].changes).toMatchObject([{ itemId: b, name: 'Race b' }]);
    await run(owner, 'journal.undo_note', { id: notes[0].id });
    expect((await onDay(day(21))).get(b!)!.on).toBe(false);
  });
  it('takes two of the assistant’s changes back in either order', async () => {
    const [coffee, nap] = [await idOf(owner, 'Coffees'), await idOf(owner, 'Nap')];
    for (const [date, order] of [
      [day(22), [0, 1]],
      [day(23), [1, 0]],
    ] as const) {
      await run(owner, 'journal.log', { date, values: [{ itemId: coffee, value: 1 }] });
      await run(juno, 'journal.log', { date, add: [nap], values: [{ itemId: coffee, value: 2 }] });
      await run(juno, 'journal.log', { date, remove: [nap], values: [{ itemId: coffee, value: 3 }] });
      const { notes } = await run(owner, 'journal.get_day', { date });
      for (const n of order) await run(owner, 'journal.undo_note', { id: notes[n].id });
      const after = await onDay(date);
      expect([after.get(coffee)!.value, after.get(nap)!.on], date).toEqual([1, false]);
    }
  });
  it('keeps the way back: no blank notes, none deleted by the assistant, none stuck', async () => {
    const [x] = await made(['Locked later']),
      water = (await items(owner)).find((i) => i.name === 'Water')!.id;
    await run(juno, 'journal.log', { date: day(24), add: [x] });
    const { notes } = await run(juno, 'journal.get_day', { date: day(24) });
    const free = await agentFor(owner);
    free.settings = { ...free.settings, agentsAskBeforeDelete: false };
    await expect(run(free, 'journal.delete_note', { id: notes[0].id })).rejects.toMatchObject({ status: 403 });
    await run(owner, 'journal.save_item', { id: x, justMe: true });
    expect((await run(juno, 'journal.get_day', { date: day(24) })).notes).toEqual([]);
    await run(owner, 'journal.log', { date: day(25), values: [{ itemId: water, value: 4 }] });
    await run(juno, 'journal.log', { date: day(25), remove: [water] });
    await run(owner, 'journal.save_item', { id: water, steps: [0, 10, 20, 30, 40] });
    const stuck = (await run(owner, 'journal.get_day', { date: day(25) })).notes[0].id;
    await run(owner, 'journal.undo_note', { id: stuck });
    expect((await run(owner, 'journal.get_day', { date: day(25) })).notes).toEqual([]);
  });
});

describe('trends', () => {
  it('take a day for a no only when the tag could have been chosen on it', async () => {
    const who = await addMember(owner, 'Uma');
    await run(who, 'journal.start');
    const dates = [1, 2, 3].map((n) => addDays(now, -n)),
      topicId = (await run(who, 'journal.get_day')).topics[0].id,
      nap = await idOf(who, 'Nap');
    const marker = await as(owner, () =>
      db()
        .insertInto('healthBiomarkers')
        .values({
          key: 'recovery-score',
          name: 'Recovery',
          domain: 'fitness',
          category: 'recovery',
          canonicalUnit: '%',
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .insertInto('healthReadings')
        .values(
          [0, 1, 2, 3, 4].map((n) => ({
            memberId: who.memberId,
            biomarkerId: marker.id,
            measuredOn: addDays(now, -n),
            value: 50,
            unit: '%',
            source: 'whoop',
            externalId: `t:${n}`,
          })),
        )
        .execute(),
    );
    const of = async (id: string) => {
      const x = await run(who, 'journal.get_item', { id });
      return x.chart.map((c: { had: boolean | null }) => c.had).filter((h: boolean | null) => h !== null).length;
    };
    for (const date of dates) await run(who, 'journal.confirm_day', { date });
    const late = (await run(who, 'journal.save_item', { topicId, kind: 'tag', name: 'New one' })).id;
    await run(who, 'journal.log', { date: addDays(now, -30), add: [late] });
    expect([await of(nap), await of(late)]).toEqual([3, 0]);
    // A workout that came in after a day was looked over: until the person says, that day isn’t one without.
    const workout = await idOf(who, 'Worked out');
    expect(await of(workout)).toBe(3);
    await recordRun(who, dates[1]!);
    expect(await of(workout)).toBe(2);
    await run(who, 'journal.log', { date: dates[1], remove: [workout] });
    expect(await of(workout)).toBe(3);
    // Put away and back by mistake changes nothing. Days looked over without it do.
    await run(who, 'journal.save_item', { id: nap, putAway: true });
    await run(who, 'journal.save_item', { id: nap, putAway: false });
    expect(await of(nap)).toBe(3);
    await run(who, 'journal.save_item', { id: nap, putAway: true });
    await run(who, 'journal.confirm_day', { date: addDays(now, -4) });
    expect(await of(nap)).toBe(3);
    await run(who, 'journal.save_item', { id: nap, putAway: false });
    expect(await of(nap)).toBe(0);
  });
  it('compare a day with the morning after, and count only days called right', async () => {
    const drinks = await idOf(owner, 'Late meal'),
      alcohol = await idOf(owner, 'Alcohol'),
      first = addDays(now, -40);
    await as(owner, async () => {
      const marker = await db()
        .insertInto('healthBiomarkers')
        .values({
          key: 'recovery-score',
          name: 'Recovery',
          domain: 'fitness',
          category: 'recovery',
          canonicalUnit: '%',
        })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();
      const id =
        marker?.id ??
        (
          await db()
            .selectFrom('healthBiomarkers')
            .select('id')
            .where('key', '=', 'recovery-score')
            .executeTakeFirstOrThrow()
        ).id;
      const test = async (on: string, value: number) => {
        const t = await db()
          .insertInto('healthTests')
          .values({ memberId: owner.memberId, collectedOn: on, sourceType: 'device' })
          .returning('id')
          .executeTakeFirstOrThrow();
        await db()
          .insertInto('healthResults')
          .values({ memberId: owner.memberId, testId: t.id, biomarkerId: id, valueNumeric: value, unit: '%' })
          .execute();
      };
      // A late meal on every second day, and a morning after it that is 30 lower.
      for (let n = 0; n < 16; n++) {
        const on = addDays(first, n);
        if (n % 2 === 0)
          await db()
            .insertInto('journalEntries')
            .values({ memberId: owner.memberId, itemId: drinks, entryDate: on })
            .execute();
        await db()
          .insertInto('journalEntries')
          .values({ memberId: owner.memberId, itemId: alcohol, entryDate: on, value: n % 4 })
          .execute();
        await db().insertInto('journalReviews').values({ memberId: owner.memberId, entryDate: on }).execute();
        await test(addDays(on, 1), (n % 2 === 0 ? 40 : 70) + (n % 3));
      }
      // Not looked over: it would drag the average down if it counted.
      const loose = addDays(first, 17);
      await db()
        .insertInto('journalEntries')
        .values({ memberId: owner.memberId, itemId: drinks, entryDate: loose })
        .execute();
      await test(addDays(loose, 1), 1);
    });
    const t = await run(owner, 'journal.trends', { measure: 'recovery-score', days: 60 });
    expect(t.comparedDays).toBe(16);
    expect(t.items.find((x: Item) => x.id === drinks)).toMatchObject({
      withDays: 8,
      withoutDays: 8,
      with: 41,
      without: 71,
      difference: -30,
      clear: true,
    });
    expect(t.items.find((x: Item) => x.id === alcohol)).toMatchObject({ orMore: 2, withDays: 8 });
    // None of its days are that recent.
    expect((await run(owner, 'journal.trends', { days: 14 })).items.find((x: Item) => x.id === drinks)).toBeUndefined();
    const one = await run(juno, 'journal.get_item', { id: drinks, days: 60 });
    expect(one.measures[0]).toMatchObject({ key: 'recovery-score', difference: -30 });
    expect(one.chart.filter((c: { had: boolean | null }) => c.had)).toHaveLength(8);
    expect(one.latest[0]).toMatchObject({ on: addDays(first, 17), recovery: 1 });
  });
});

it('is gone with its person', async () => {
  const left = await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
    await sql`delete from journals where member_id = ${teen.memberId}`.execute(db());
    return db().selectFrom('journalItems').select('id').where('memberId', '=', teen.memberId).execute();
  });
  expect(left).toEqual([]);
});

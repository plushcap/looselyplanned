import { addDays, toUtc } from '@lp/shared';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { retention } from '../services/jobs.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { registry } from './registry.ts';

let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx, now: string, property: string;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const on = (n: number) => addDays(now, n);
const home = async (more: object = {}): Promise<string> =>
  (await run(owner, 'purchases.create', { item: 'Maple house', categoryId: property, location: '12 Maple', ...more }))
    .id;
const get = (id: string, who = owner) => run(who, 'house.get', { id });
const room = async (homeId: string, name = 'Kitchen', more: object = {}): Promise<string> =>
  (await run(owner, 'house.create_room', { homeId, name, ...more })).id;
const every = (n: number, unit = 'day') => ({ every: n, unit });
const FILTERS = { homeId: '', name: 'Change the filters', repeat: every(90) };
const routine = (homeId: string, more: object = {}): Promise<{ id: string; taskId: string; dueOn: string }> =>
  run(owner, 'house.create_routine', { ...FILTERS, homeId, ...more });
const routineOf = async (homeId: string, id: string) =>
  (await get(homeId)).routines.find((r: { id: string }) => r.id === id);
const supply = async (homeId: string, more: object = {}): Promise<string> =>
  (
    await run(owner, 'house.create_supply', {
      homeId,
      kind: 'Filter 16x25x1',
      name: 'Acme MERV 11',
      onHand: 3,
      ...more,
    })
  ).id;
const onHand = async (homeId: string, id: string): Promise<number> =>
  (await get(homeId)).kinds.flatMap((k: any) => k.parts).find((p: any) => p.id === id).onHand;
const file = (name: string, of: object) =>
  run(owner, 'documents.upload', { name, contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'), for: of });
const names = (r: { files: { name: string }[] }) => r.files.map((f) => f.name).toSorted();

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tam', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
  now = (await run(owner, 'home.get')).today;
  property = (await run(owner, 'purchases.list_categories')).find((c: any) => c.kind === 'property').id;
});

describe('a house', () => {
  it('is a purchase for a home, or one that has rooms, and nothing else is', async () => {
    const id = await home(),
      other = await home({ item: 'Bicycle', categoryId: null });
    const ids = async (who = owner) => (await run(who, 'house.list')).map((h: any) => h.id);
    expect(await ids()).toContain(id);
    expect(await ids()).not.toContain(other);
    await refused(get(other), 404);
    await refused(run(owner, 'house.create_room', { homeId: other, name: 'X' }), 404);
    const r = await room(id);
    // Its category is changed later: it is still a house.
    await run(owner, 'purchases.update', { id, categoryId: null });
    expect(await get(id)).toMatchObject({ name: 'Maple house', address: '12 Maple', rooms: [{ id: r }] });
  });
  it('stays one with supplies or appliances when its category goes', async () => {
    const [a, b] = [await home(), await home()];
    await supply(a);
    await run(owner, 'purchases.create', { item: 'Furnace', homeId: b });
    for (const id of [a, b]) {
      await run(owner, 'purchases.update', { id, categoryId: null });
      expect(await get(id)).toMatchObject({ id });
    }
  });
  it('is seen and changed by whoever may see and change purchases', async () => {
    const id = await home(),
      r = await room(id),
      paint = (await run(adult, 'house.create_paint', { roomId: r, place: 'Walls' })).id,
      { id: j } = await routine(id);
    for (const who of [teen, kid]) {
      const { level } = await as(owner, () =>
        db()
          .selectFrom('roleAccess')
          .select('level')
          .where('role', '=', who.role)
          .where('area', '=', 'purchases')
          .executeTakeFirstOrThrow(),
      );
      if (level === 'none') await refused(get(id, who), 403);
      else expect((await get(id, who)).rooms).toHaveLength(1);
      expect(level).not.toBe('all');
      for (const [name, input] of [
        ['house.create_room', { homeId: id, name: 'X' }],
        ['house.update_paint', { id: paint, color: 'X' }],
        ['house.create_routine', { ...FILTERS, homeId: id }],
        ['house.log_routine', { id: j }],
        ['house.create_supply', { homeId: id, kind: 'X', name: 'X' }],
      ] as const)
        await refused(run(who, name, input), 403);
      // The policies say the same, whatever the code does.
      for (const t of ['rooms', 'paints', 'routines'] as const) {
        const seen = await as(who, () => db().selectFrom(t).select('id').execute());
        expect(seen.length > 0).toBe(level !== 'none');
        expect((await as(who, () => db().deleteFrom(t).executeTakeFirst())).numDeletedRows).toBe(0n);
      }
      await expect(as(who, () => db().insertInto('rooms').values({ homeId: id, name: 'Y' }).execute())).rejects.toThrow(
        /policy/,
      );
    }
  });
  it('is nobody’s in another household', async () => {
    await room(await home());
    const member = { ...owner, householdId: '00000000-0000-7000-8000-000000000001' };
    for (const t of ['rooms', 'paints', 'routines'] as const)
      expect(await as(member, () => db().selectFrom(t).select('id').execute())).toEqual([]);
  });
});

describe('rooms and paint', () => {
  it('are kept by room, with the outside last, and one room of a name', async () => {
    const id = await home();
    await room(id, 'Outside', { isOutside: true });
    const r = await room(id, 'Pantry');
    await room(id, 'Attic');
    await refused(run(owner, 'house.create_room', { homeId: id, name: 'pantry' }), 409);
    const paint = await run(owner, 'house.create_paint', {
      roomId: r,
      place: 'Walls',
      brand: 'Acme',
      color: 'Fog',
      code: 'QX-77',
      finish: 'Eggshell',
      swatch: '#C8D4C0',
      paintedOn: on(-40),
    });
    await refused(run(owner, 'house.update_paint', { id: paint.id, swatch: 'red;' }), 400);
    await run(owner, 'house.update_paint', { id: paint.id, leftOver: 'Half a can' });
    const h = await get(id);
    expect(h.rooms.map((x: any) => x.name)).toEqual(['Attic', 'Pantry', 'Outside']);
    expect(h.rooms[1].paints).toMatchObject([{ color: 'Fog', swatch: '#c8d4c0', leftOver: 'Half a can' }]);
    expect(await run(owner, 'search.all', { search: 'qx-77' })).toMatchObject([
      { type: 'room', id: r, homeId: id, title: 'Pantry', detail: 'Maple house' },
    ]);
    await run(owner, 'house.delete_paint', { id: paint.id });
    expect((await get(id)).rooms[1].paints).toEqual([]);
  });
  it('deleted leave the appliances, tasks and files with the house', async () => {
    const id = await home(),
      r = await room(id),
      fridge = (await run(owner, 'purchases.create', { item: 'Fridge', roomId: r })).id,
      { taskId } = await routine(id, { roomIds: [r] }),
      tap = (await run(owner, 'tasks.create', { title: 'Fix the tap', links: [{ type: 'room', id: r }] })).id,
      { id: p } = await run(owner, 'projects.create', { name: 'New counters', links: [{ type: 'room', id: r }] });
    await file('Plan', { type: 'room', id: r });
    const inside = (await run(owner, 'documents.of_item', { for: { type: 'purchase', id } })).folder.id,
      { id: folderId } = await run(owner, 'documents.create_folder', { name: 'Manuals', parentId: inside }),
      { id: manual } = await file('Manual', { type: 'room', id: r });
    await run(owner, 'documents.update', { id: manual, folderId });
    const { id: quote } = await file('Quote', { type: 'project', id: p });
    await run(owner, 'documents.link', { id: quote, to: { type: 'room', id: r } });
    expect(names(await run(owner, 'documents.of_item', { for: { type: 'room', id: r } }))).toEqual([
      'Manual',
      'Plan',
      'Quote',
    ]);
    expect((await get(id)).rooms[0].files).toBe(3);
    await run(owner, 'house.delete_room', { id: r });
    expect(await run(owner, 'purchases.get', { id: fridge })).toMatchObject({ home: { id }, room: null });
    expect((await run(owner, 'tasks.get', { id: taskId })).links).toMatchObject([{ type: 'purchase', id }]);
    expect(names(await run(owner, 'documents.of_item', { for: { type: 'purchase', id } }))).toEqual([
      'Manual',
      'Plan',
      'Quote',
    ]);
    expect((await get(id)).tasks).toMatchObject([{ id: tap }]);
    expect((await get(id)).projects).toMatchObject([{ id: p, spentCents: 0 }]);
  });
});

describe('an appliance', () => {
  it('is a purchase with a place in the house, its sizes and its videos', async () => {
    const id = await home(),
      other = await home({ item: 'Cabin' }),
      r = await room(id),
      { id: a } = await run(owner, 'purchases.create', {
        item: 'Dishwasher',
        homeId: id,
        roomId: r,
        links: [{ title: 'Clean the filter', url: 'https://example.com/v' }],
      });
    await run(owner, 'purchases.save_specs', {
      purchaseId: a,
      version: (await run(owner, 'purchases.get', { id: a })).specsVersion,
      cards: [{ name: 'Water', lines: [{ name: 'Filter', value: 'WF-9021' }] }],
    });
    expect(await run(owner, 'purchases.get', { id: a })).toMatchObject({
      isHome: false,
      home: { id, name: 'Maple house' },
      room: { id: r, name: 'Kitchen' },
      links: [{ url: 'https://example.com/v' }],
      specs: [{ name: 'Water', lines: [{ value: 'WF-9021' }] }],
    });
    expect((await get(id)).appliances).toMatchObject([{ id: a, roomId: r, coverage: 'none' }]);
    expect(await run(owner, 'search.all', { search: 'wf-9021' })).toMatchObject([{ type: 'purchase', id: a }]);
    await refused(run(owner, 'purchases.update', { id: a, homeId: other, roomId: r }), 400);
    // Where it is already, it stays in its room.
    await run(owner, 'purchases.update', { id: a, homeId: id, model: 'DW80' });
    expect(await run(owner, 'purchases.get', { id: a })).toMatchObject({ model: 'DW80', room: { id: r } });
    // What is in a house is no house itself, whatever its category.
    await run(owner, 'purchases.update', { id: a, categoryId: property });
    expect(await run(owner, 'purchases.get', { id: a })).toMatchObject({ isHome: false, home: { id } });
    await run(owner, 'purchases.update', { id: a, homeId: other });
    expect(await run(owner, 'purchases.get', { id: a })).toMatchObject({ home: { id: other }, room: null });
    await refused(run(owner, 'purchases.update', { id: other, homeId: id }), 400);
    await refused(run(owner, 'purchases.update', { id: a, homeId: a }), 404);
    await run(owner, 'purchases.update', { id: a, homeId: null });
    expect((await run(owner, 'purchases.get', { id: a })).home).toBeNull();
  });
});

describe('a supply', () => {
  it('can be for an appliance in the same house, until that is deleted', async () => {
    const id = await home(),
      dishwasher = await home({ item: 'Dishwasher', categoryId: null, homeId: id }),
      loose = await home({ item: 'Bicycle', categoryId: null }),
      wheels = await supply(id, { kind: 'Rack wheels', applianceId: dishwasher });
    const isFor = async () => (await get(id)).kinds[0].parts[0].applianceId;
    expect(await isFor()).toBe(dishwasher);
    await refused(run(owner, 'house.update_supply', { id: wheels, applianceId: loose }), 400);
    await run(owner, 'house.update_supply', { id: wheels, onHand: 1 });
    expect(await isFor()).toBe(dishwasher);
    await run(owner, 'purchases.delete', { id: dishwasher });
    expect(await isFor()).toBeNull();
  });
});

describe('routine maintenance', () => {
  it('is one repeating task, due so long after it was last done, and in the way only when it is nearly due', async () => {
    const id = await home(),
      r = await room(id),
      a = (await run(owner, 'purchases.create', { item: 'Furnace', homeId: id })).id,
      j = await routine(id, {
        lastDoneOn: on(-10),
        roomIds: [r],
        applianceIds: [a],
        steps: 'Turn it off\nSlide them out',
        links: [{ url: 'https://example.com/how' }],
        supplies: [
          { kind: 'Filter 16x25x1', place: 'Hall' },
          { kind: 'filter 16X25x1', place: 'Den' },
          { kind: 'Filter 20x20x1', quantity: 2 },
        ],
      });
    expect(j.dueOn).toBe(on(80));
    expect(await routineOf(id, j.id)).toMatchObject({
      name: 'Change the filters',
      state: 'ok',
      daysLeft: 80,
      roomIds: [r],
      applianceIds: [a],
      steps: 'Turn it off\nSlide them out',
      // As said when it was added, though no time was logged.
      lastDoneOn: on(-10),
      times: [],
      links: [{ url: 'https://example.com/how' }],
      needs: [
        { kind: 'Filter 16x25x1', place: 'Hall', quantity: 1, onHand: 0 },
        { kind: 'Filter 16x25x1', place: 'Den' },
        { kind: 'Filter 20x20x1', quantity: 2 },
      ],
    });
    const task = await run(owner, 'tasks.get', { id: j.taskId });
    expect(task).toMatchObject({
      dueOn: on(80),
      startOn: on(66),
      routine: null,
      house: { homeId: id },
      currentTurn: true,
    });
    const ids = async (more = {}) =>
      (await run(owner, 'tasks.list', { view: 'everyone', limit: 200, ...more })).tasks.map((t: any) => t.id);
    expect(await ids()).not.toContain(j.taskId);
    expect(await ids({ later: true })).toContain(j.taskId);
    // Due soon, it shows, and its notice follows.
    await run(owner, 'tasks.update', { id: j.taskId, dueOn: on(3) });
    expect(await ids()).toContain(j.taskId);
    expect(await routineOf(id, j.id)).toMatchObject({ state: 'soon', daysLeft: 3 });
    await run(owner, 'tasks.update', { id: j.taskId, repeat: every(10) });
    expect(await run(owner, 'tasks.get', { id: j.taskId })).toMatchObject({ startOn: on(-2) });
    await refused(run(owner, 'tasks.update', { id: j.taskId, dueOn: null }), 400);
    await refused(run(owner, 'tasks.unlink', { id: j.taskId, to: { type: 'purchase', id } }), 400);
    expect(await run(owner, 'search.all', { search: 'slide them' })).toMatchObject([{ type: 'house', id }]);
  });
  it('says nothing was done before when nobody said so', async () => {
    const id = await home(),
      j = await routine(id);
    expect((await routineOf(id, j.id)).lastDoneOn).toBeNull();
    await run(owner, 'tasks.complete', { id: j.taskId });
    expect((await routineOf(id, j.id)).lastDoneOn).toBe(on(0));
  });
  it('done says when, by whom, with what, and what to know next time', async () => {
    const id = await home(),
      f = await supply(id),
      g = await supply(id, { kind: 'Filter 20x20x1', name: 'Acme', onHand: 1 }),
      j = await routine(id, { lastDoneOn: on(-100) });
    expect((await run(owner, 'house.list')).find((h: any) => h.id === id)).toMatchObject({ overdue: 1, soon: 0 });
    const done = await run(owner, 'house.log_routine', {
      id: j.id,
      doneOn: on(-2),
      memberId: adult.memberId,
      notes: 'The den one is tight',
      supplies: [
        { partId: f, place: 'Hall' },
        { partId: f, place: 'Den' },
        { partId: g, quantity: 2 },
      ],
    });
    expect(done).toMatchObject({ taskId: j.taskId, nextDueOn: on(88) });
    expect([await onHand(id, f), await onHand(id, g)]).toEqual([1, 0]);
    const now1 = await routineOf(id, j.id);
    expect(now1).toMatchObject({
      taskId: done.nextId,
      state: 'ok',
      times: [{ taskId: j.taskId, doneOn: on(-2), byName: 'Ash', notes: 'The den one is tight' }],
    });
    expect(now1.times[0].parts).toHaveLength(3);
    // What was learned is that time's, not the next one's.
    expect((await run(owner, 'tasks.get', { id: done.nextId })).doneNotes).toBe('');
    // Corrected: the count follows, and so does the day the next is due.
    await run(owner, 'house.update_done', {
      taskId: j.taskId,
      doneOn: on(-5),
      supplies: [{ partId: f, place: 'Hall' }],
    });
    expect([await onHand(id, f), await onHand(id, g)]).toEqual([2, 1]);
    expect(await routineOf(id, j.id)).toMatchObject({ dueOn: on(85), times: [{ doneOn: on(-5), byName: 'Ash' }] });
    await refused(run(owner, 'house.update_done', { taskId: j.taskId, doneOn: on(1) }), 400);
    await refused(run(owner, 'house.update_done', { taskId: done.nextId, notes: 'X' }), 400);
    // The times stay in their order.
    await run(owner, 'house.log_routine', { id: j.id });
    await refused(run(owner, 'house.update_done', { taskId: j.taskId, doneOn: now }), 400);
    await refused(run(owner, 'house.update_done', { taskId: done.nextId, doneOn: on(-6) }), 400);
    expect((await routineOf(id, j.id)).times.map((t: any) => t.doneOn)).toEqual([now, on(-5)]);
    // A supply deleted since keeps its name there.
    await run(owner, 'house.delete_supply', { id: f });
    expect((await routineOf(id, j.id)).times[1].parts).toMatchObject([{ partId: null, name: 'Acme MERV 11' }]);
  });
  it('keeps its order when two times were on one day, and the count when two places trade', async () => {
    const id = await home(),
      f = await supply(id),
      j = await routine(id);
    await run(owner, 'house.log_routine', { id: j.id });
    // Again the same day, but said to be before the time already there.
    await refused(run(owner, 'house.log_routine', { id: j.id, doneOn: on(-1) }), 400);
    await run(owner, 'house.update_done', {
      taskId: j.taskId,
      supplies: [
        { partId: f, place: 'Hall' },
        { partId: f, place: 'Den', quantity: 2 },
      ],
    });
    expect(await onHand(id, f)).toBe(0);
    await run(owner, 'house.update_done', {
      taskId: j.taskId,
      supplies: [
        { partId: f, place: 'Hall', quantity: 2 },
        { partId: f, place: 'Den' },
      ],
    });
    expect(await onHand(id, f)).toBe(0);
  });
  it('opened again keeps how it comes round, as it was changed since, and always shows some day', async () => {
    const id = await home(),
      j = await routine(id, { lastDoneOn: now });
    // Said to be done today, it was.
    expect((await routineOf(id, j.id)).lastDoneOn).toBe(now);
    const { nextId } = await run(owner, 'tasks.complete', { id: j.taskId });
    await run(owner, 'tasks.update', { id: nextId, repeatAnchor: 'due', repeatUntil: on(400), repeat: every(10) });
    await run(owner, 'tasks.reopen', { id: j.taskId });
    expect(await run(owner, 'tasks.get', { id: j.taskId })).toMatchObject({
      repeatAnchor: 'due',
      repeatUntil: on(400),
      dueOn: on(90),
      startOn: on(85),
    });
    await run(owner, 'tasks.update', { id: j.taskId, startOn: null });
    expect((await run(owner, 'tasks.get', { id: j.taskId })).startOn).toBe(on(85));
  });
  it('adds up what goes in no place in particular', async () => {
    const id = await home(),
      j = await routine(id, { supplies: [{ kind: 'Filter' }, { kind: 'filter' }] });
    expect((await routineOf(id, j.id)).needs).toMatchObject([{ kind: 'Filter', quantity: 2 }]);
    expect((await run(owner, 'tasks.complete', { id: j.taskId })).house.usesSupplies).toBe(true);
  });
  it('that keeps to its days isn’t moved by the day it was done', async () => {
    const id = await home(),
      j = await routine(id, { repeat: every(30), repeatAnchor: 'due', dueOn: on(2) });
    const done = await run(owner, 'house.log_routine', { id: j.id, doneOn: on(-1) });
    expect(done.nextDueOn).toBe(on(32));
    await run(owner, 'house.update_done', { taskId: j.taskId, doneOn: on(-3) });
    expect((await routineOf(id, j.id)).dueOn).toBe(on(32));
  });
  it('ticked in Tasks comes back, and opened again puts back what it used', async () => {
    const id = await home(),
      f = await supply(id),
      r = await room(id),
      j = await routine(id, { roomIds: [r] });
    const ticked = await run(owner, 'tasks.complete', { id: j.taskId });
    expect(ticked).toMatchObject({ house: { homeId: id, taskId: j.taskId }, work: null, nextDueOn: on(90) });
    expect((await routineOf(id, j.id)).roomIds).toEqual([r]);
    await run(owner, 'house.update_done', { taskId: j.taskId, supplies: [{ partId: f, quantity: 2 }] });
    expect(await onHand(id, f)).toBe(1);
    await run(owner, 'tasks.reopen', { id: j.taskId });
    expect(await onHand(id, f)).toBe(3);
    expect(await routineOf(id, j.id)).toMatchObject({ taskId: j.taskId, times: [] });
    await run(owner, 'house.log_routine', { id: j.id });
    const again = await run(owner, 'house.log_routine', { id: j.id });
    await refused(run(owner, 'tasks.reopen', { id: j.taskId }), 400);
    await run(owner, 'tasks.reopen', { id: again.taskId });
  });
  it('opened again forgets what was used and learned, one since deleted included', async () => {
    const id = await home(),
      [a, b] = [await supply(id), await supply(id, { name: 'Acme MERV 13' })],
      j = await routine(id);
    await run(owner, 'house.log_routine', { id: j.id, notes: 'Old', supplies: [{ partId: a, quantity: 2 }] });
    await run(owner, 'house.delete_supply', { id: a });
    await run(owner, 'tasks.reopen', { id: j.taskId });
    // Sent twice, it is as many as both.
    const one = { partId: b, quantity: 1 };
    await run(owner, 'house.log_routine', { id: j.id, supplies: [one, one] });
    expect((await routineOf(id, j.id)).times).toMatchObject([{ notes: '', parts: [{ partId: b, quantity: 2 }] }]);
    expect(await onHand(id, b)).toBe(1);
  });
  it('is marked done once, though two people log the same time', async () => {
    const id = await home(),
      f = await supply(id),
      { id: j, taskId } = await routine(id),
      log = (who: Ctx) => run(who, 'house.log_routine', { id: j, taskId, supplies: [{ partId: f, quantity: 1 }] });
    const both = await Promise.allSettled([log(owner), log(adult)]);
    expect(both.map((x) => x.status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect((await routineOf(id, j)).times).toHaveLength(1);
    expect(await onHand(id, f)).toBe(2);
  });
  it('corrected to today is never at a time still to come, and what is logged says when it was last done', async () => {
    const id = await home(),
      j = await routine(id, { repeat: every(1), lastDoneOn: on(-10) });
    const next = await run(owner, 'house.log_routine', { id: j.id, doneOn: on(-1) });
    await run(owner, 'house.update_done', { taskId: j.taskId, doneOn: now });
    const at = await as(owner, () =>
      db()
        .selectFrom('tasks')
        .select(sql<boolean>`completed_at <= now()`.as('past'))
        .where('id', '=', j.taskId)
        .executeTakeFirstOrThrow(),
    );
    expect(at.past).toBe(true);
    await run(owner, 'tasks.complete', { id: next.nextId });
    await run(owner, 'tasks.reopen', { id: next.nextId });
    await run(owner, 'tasks.reopen', { id: j.taskId });
  });
  it('for a weekday always shows half its wait before it is due', async () => {
    const id = await home(),
      repeat = { unit: 'week', every: 2, weekday: 1 },
      saturday = [0, 1, 2, 3, 4, 5, 6].map(on).find((d) => toUtc(d).getUTCDay() === 6)!,
      j = await routine(id, { repeat, repeatAnchor: 'due', dueOn: saturday });
    const { nextId, nextDueOn } = await run(owner, 'house.log_routine', { id: j.id });
    expect(await run(owner, 'tasks.get', { id: nextId })).toMatchObject({
      dueOn: nextDueOn,
      startOn: addDays(nextDueOn, -7),
    });
  });
  it('comes round as often as whoever may change the house says', async () => {
    const id = await home(),
      j = await routine(id, { assigneeId: kid.memberId });
    await refused(run(kid, 'tasks.update', { id: j.taskId, repeat: null }), 403);
    await run(adult, 'tasks.update', { id: j.taskId, repeat: every(30) });
    // To end it, or to open again a time that was filled in, an agent asks.
    const agent = await agentFor(owner);
    const asked = await run(agent, 'tasks.update', { id: j.taskId, repeat: null });
    expect(asked.status).toBe('pending_approval');
    // Whoever is asked sees what for.
    const waiting = await run(owner, 'approvals.list');
    expect(waiting.find((x: any) => x.id === asked.approvalId)).toMatchObject({
      reason: 'Ends this routine maintenance, now or later.',
      details: expect.arrayContaining([['Repeat', 'none']]),
    });
    // Nobody is asked for what would be refused.
    const teens = await agentFor(teen);
    await run(owner, 'tasks.update', { id: j.taskId, assigneeId: teen.memberId });
    await refused(run(teens, 'tasks.update', { id: j.taskId, repeat: null }), 403);
    expect((await run(agent, 'tasks.update', { id: j.taskId, repeatTimes: 1 })).status).toBe('pending_approval');
    await run(agent, 'tasks.update', { id: j.taskId, repeat: every(60) });
    await run(agent, 'tasks.complete', { id: j.taskId });
    await run(agent, 'tasks.reopen', { id: j.taskId });
    await run(agent, 'house.log_routine', { id: j.id, notes: 'Tight' });
    expect((await run(owner, 'tasks.get', { id: j.taskId })).house.filledIn).toBe(true);
    expect((await run(agent, 'tasks.reopen', { id: j.taskId })).status).toBe('pending_approval');
    // With each of its reasons, where there are two.
    const { taskId: next } = await routineOf(id, j.id);
    await run(owner, 'tasks.link', { id: next, to: { type: 'person', id: adult.memberId } });
    const { approvalId } = await run(agent, 'tasks.reopen', { id: j.taskId });
    expect((await run(owner, 'approvals.list')).find((x: { id: string }) => x.id === approvalId).reason).toMatch(
      /^Clears what was written down .* Deletes the next task it made/,
    );
  });
  it('refuses before anyone is asked to approve it', async () => {
    const id = await home(),
      j = await routine(id, { assigneeId: teen.memberId }),
      agent = await agentFor(owner);
    await refused(run(await agentFor(teen), 'tasks.delete', { id: j.taskId }), 403);
    await run(owner, 'house.log_routine', { id: j.id, doneOn: on(-1), notes: 'Tight' });
    await run(owner, 'house.log_routine', { id: j.id });
    await refused(run(agent, 'tasks.reopen', { id: j.taskId }), 400);
  });
  it('is one open task, though two log it at once', async () => {
    const id = await home(),
      j = await routine(id);
    await Promise.allSettled([
      run(owner, 'house.log_routine', { id: j.id }),
      run(adult, 'tasks.complete', { id: j.taskId }),
    ]);
    const open = await as(owner, () =>
      db()
        .selectFrom('tasks')
        .select('id')
        .where('routineId', '=', j.id)
        .where('completedAt', 'is', null)
        .where('deletedAt', 'is', null)
        .execute(),
    );
    expect(open).toHaveLength(1);
  });
  it('goes with its task, on its own, or with the house, and what was done stays', async () => {
    const id = await home(),
      a = await routine(id),
      b = await routine(id),
      c = await routine(id);
    await file('How to', { type: 'routine', id: a.id });
    expect((await routineOf(id, a.id)).files).toBe(1);
    const { taskId, nextId } = await run(owner, 'house.log_routine', { id: a.id });
    await run(owner, 'house.delete_routine', { id: a.id });
    await run(owner, 'tasks.delete', { id: b.taskId });
    expect((await get(id)).routines.map((r: any) => r.id)).toEqual([c.id]);
    await refused(run(owner, 'tasks.get', { id: nextId }), 404);
    expect(await run(owner, 'tasks.get', { id: taskId })).toMatchObject({ routineId: null, house: null });
    const fridge = (await run(owner, 'purchases.create', { item: 'Fridge', homeId: id })).id;
    await room(id);
    await run(owner, 'purchases.delete', { id });
    await refused(get(id), 404);
    await refused(run(owner, 'tasks.get', { id: c.taskId }), 404);
    expect((await run(owner, 'purchases.get', { id: fridge })).home).toBeNull();
    await as(owner, () => db().selectFrom('rooms').select('id').where('homeId', '=', id).execute()).then((x) =>
      expect(x).toEqual([]),
    );
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .updateTable('purchases')
        .set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) })
        .where('id', '=', id)
        .execute(),
    );
    await retention(owner.householdId);
    expect(await as(owner, () => db().selectFrom('routines').select('id').where('ownerId', '=', id).execute())).toEqual(
      [],
    );
  });
  it('is not a car’s, and a car’s is not a house’s', async () => {
    const id = await home(),
      j = await routine(id),
      f = await supply(id),
      auto = (await run(owner, 'autos.create', { name: 'Wagon', miles: 10 })).id,
      oil = (await run(owner, 'autos.create_routine', { autoId: auto, name: 'Oil', everyMiles: 100 })).id;
    await refused(run(owner, 'autos.update_routine', { id: j.id, name: 'X' }), 404);
    await refused(run(owner, 'autos.delete_part', { id: f }), 404);
    await refused(run(owner, 'house.log_routine', { id: oil }), 404);
    await refused(run(owner, 'house.update_routine', { id: oil, steps: 'X' }), 404);
  });
  it('is never in a category that hides it', async () => {
    const id = await home(),
      j = await routine(id),
      { id: hidden } = await run(owner, 'categories.create', { name: 'Mine alone', visibility: 'owner' });
    await refused(run(owner, 'tasks.update', { id: j.taskId, categoryId: hidden }), 400);
  });
});

describe('projects for a house', () => {
  it('show on the house, its room and its appliance, and what they work on isn’t spent', async () => {
    const id = await home({ priceCents: 40_000_000 }),
      r = await room(id),
      old = (await run(owner, 'purchases.create', { item: 'Disposal', priceCents: 9_900, homeId: id })).id,
      bought = (await run(owner, 'purchases.create', { item: 'New disposal', priceCents: 18_900 })).id,
      url = 'https://example.com/swap';
    const { id: p } = await run(owner, 'projects.create', {
      name: 'Replace the disposal',
      links: [
        { type: 'purchase', id },
        { type: 'room', id: r },
        { type: 'purchase', id: old, about: true },
      ],
      webLinks: [{ url }],
    });
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id: bought } });
    const project = await run(owner, 'projects.get', { id: p });
    expect(project).toMatchObject({ spentCents: 18_900, rooms: [{ id: r, homeId: id }], links: [{ url }] });
    expect((await get(id)).projects).toMatchObject([{ id: p, spentCents: 18_900, roomIds: [r], applianceIds: [old] }]);
    expect((await run(owner, 'purchases.get', { id: old })).projects).toMatchObject([{ id: p, isAbout: true }]);
    expect((await run(owner, 'projects.list')).find((x: any) => x.id === p)).toMatchObject({
      spentCents: 18_900,
      links: [{ type: 'room', id: r, homeId: id }],
    });
    // Linked again from elsewhere, a house is still what the work is on.
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id }, about: false });
    expect((await run(owner, 'projects.get', { id: p })).spentCents).toBe(18_900);
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id: old }, about: false });
    expect((await run(owner, 'projects.get', { id: p })).spentCents).toBe(28_800);
    await run(owner, 'projects.unlink', { id: p, to: { type: 'room', id: r } });
    await run(owner, 'projects.delete', { id: p });
    expect((await get(id)).projects).toEqual([]);
  });
  it('don’t count the price of what becomes a house only later', async () => {
    const id = await home({ categoryId: null, priceCents: 40_000_000 }),
      { id: p } = await run(owner, 'projects.create', { name: 'Porch', links: [{ type: 'purchase', id }] });
    const spent = async () => (await run(owner, 'projects.get', { id: p })).spentCents;
    expect(await spent()).toBe(40_000_000);
    await run(owner, 'purchases.update', { id, categoryId: property });
    expect(await spent()).toBe(0);
    expect((await get(id)).projects).toMatchObject([{ id: p, spentCents: 0 }]);
    expect((await run(owner, 'purchases.get', { id })).projects).toMatchObject([{ id: p, isAbout: true }]);
  });
  it('stay without its price once it isn’t one any more', async () => {
    const id = await home({ priceCents: 40_000_000 }),
      r = await room(id),
      link = [{ type: 'purchase', id }],
      porch = (await run(owner, 'projects.create', { name: 'Porch', links: link })).id,
      sink = (await run(owner, 'projects.create', { name: 'Sink', links: [{ type: 'room', id: r }] })).id;
    await run(owner, 'purchases.update', { id, categoryId: null });
    await run(owner, 'house.delete_room', { id: r });
    for (const p of [porch, sink]) expect((await run(owner, 'projects.get', { id: p })).spentCents).toBe(0);
  });
  it('put in each other at once is refused, never an error', async () => {
    const [a, b] = [await home(), await home()];
    const move = (id: string, homeId: string) => run(owner, 'purchases.update', { id, homeId });
    for (let n = 0; n < 8; n++)
      for (const x of await Promise.allSettled([move(a, b), move(b, a)]))
        expect(x).toMatchObject({ status: 'rejected', reason: { status: expect.toSatisfy((s) => s < 500) } });
  });
  it('and other tasks on a room are the house’s too', async () => {
    const id = await home(),
      r = await room(id),
      t = (await run(owner, 'tasks.create', { title: 'Patch the wall', links: [{ type: 'room', id: r }] })).id;
    expect((await get(id)).tasks).toMatchObject([{ id: t, links: [{ type: 'room', id: r, homeId: id }] }]);
  });
});

describe('files', () => {
  it('of a room or a routine are kept in the house’s folder, and go with it when asked', async () => {
    const id = await home({ item: 'Filed', purchasedOn: '2020-05-01' }),
      r = await room(id),
      j = await routine(id);
    const a = await file('Wiring', { type: 'room', id: r }),
      b = await file('Filters', { type: 'routine', id: j.id });
    const { folder } = await get(id);
    const inside = await run(owner, 'documents.folder', { id: folder.id });
    expect(inside.files.flatMap((f: any) => f.links).toSorted((x: any, y: any) => (x.type < y.type ? -1 : 1))).toEqual([
      { type: 'room', id: r, name: 'Filed · Kitchen', homeId: id },
      { type: 'routine', id: j.id, name: 'Filed · Change the filters', homeId: id },
    ]);
    await run(owner, 'purchases.delete', { id, files: 'delete' });
    const left = await as(owner, () =>
      db()
        .selectFrom('documents')
        .select('id')
        .where('deletedAt', 'is', null)
        .where('id', 'in', [a.id, b.id])
        .execute(),
    );
    expect(left).toEqual([]);
  });
});

describe('a person’s agent', () => {
  it('of a Teen asks the adults, what it would drop from a list included', async () => {
    const { id } = await run(owner, 'projects.create', { name: 'Shed', webLinks: [{ url: 'https://a.test/' }] }),
      asked = await run(await agentFor(teen), 'projects.update', { id, webLinks: [], status: 'done' });
    expect(asked.status).toBe('pending_approval');
    await refused(decideApproval(teen, asked.approvalId, true), 404);
    await decideApproval(adult, asked.approvalId, true);
    expect(await run(owner, 'projects.get', { id })).toMatchObject({ links: [], status: 'done' });
  });
  it('logs maintenance, asks before it drops something from a list, and needs tasks for what changes them', async () => {
    const agent = await agentFor(owner),
      id = await home(),
      f = await supply(id),
      j = await routine(id, { supplies: [{ kind: 'Filter 16x25x1' }], links: [{ url: 'https://a.test/' }] });
    const done = await run(agent, 'house.log_routine', { id: j.id, supplies: [{ partId: f }] });
    expect(await onHand(id, f)).toBe(2);
    const asked = await run(agent, 'house.update_done', { taskId: done.taskId, supplies: [] });
    expect(asked.status).toBe('pending_approval');
    expect(await onHand(id, f)).toBe(2);
    await decideApproval(owner, asked.approvalId, true);
    expect(await onHand(id, f)).toBe(3);
    for (const more of [{ links: [] }, { supplies: [] }])
      expect((await run(agent, 'house.update_routine', { id: j.id, ...more })).status).toBe('pending_approval');
    await run(agent, 'house.update_routine', { id: j.id, steps: 'Slide it in' });
    expect((await run(agent, 'house.delete_room', { id: await room(id) })).status).toBe('pending_approval');
    const some = await agentFor(owner, ['purchases:write']);
    expect((await get(id, some)).name).toBe('Maple house');
    await run(some, 'house.update_supply', { id: f, onHand: 9 });
    for (const [name, input] of [
      ['house.log_routine', { id: j.id }],
      ['house.delete_routine', { id: j.id }],
      ['house.create_routine', { ...FILTERS, homeId: id }],
      ['purchases.delete', { id }],
    ] as const)
      await refused(run(some, name, input), 403);
  });
});

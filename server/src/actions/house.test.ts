import { addDays, toUtc } from '@lp/shared';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { retention } from '../services/jobs.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { run, shorthands } from '../test/things.ts';

let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx, now: string;
const { get, routine, routineOf, finish, fix, supply, onHand, file, filesOf } = shorthands(() => owner);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const on = (n: number) => addDays(now, n);
const home = async (more: object = {}): Promise<string> =>
  (await run(owner, 'house.create', { name: 'Maple house', place: '12 Maple', ...more })).id;
const thing = async (name: string, more: object = {}): Promise<string> =>
  (await run(owner, 'stuff.create', { name, ...more })).id;
const room = async (homeId: string, name = 'Kitchen', more: object = {}): Promise<string> =>
  (await run(owner, 'house.create_room', { homeId, name, ...more })).id;
const every = (n: number, unit = 'day') => ({ every: n, unit });
const times = async (homeId: string, routineId: string) =>
  (await get(homeId)).history.filter((h: any) => h.jobs.some((j: any) => j.routineId === routineId));

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [await addMember(owner, 'Ash'), await addMember(owner, 'Tam'), await addMember(owner, 'Kit')];
  now = (await run(owner, 'home.get')).today;
});

describe('a house', () => {
  it('is added for itself, with no purchase, and changed', async () => {
    const id = await home(),
      r = await room(id),
      bicycle = await thing('Bicycle');
    await refused(get(bicycle), 404);
    await refused(run(owner, 'house.create_room', { homeId: bicycle, name: 'X' }), 404);
    await run(owner, 'house.update', { id, place: '14 Maple' });
    expect(await get(id)).toMatchObject({ name: 'Maple house', place: '14 Maple', rooms: [{ id: r }] });
    expect((await run(teen, 'house.list')).map((h: any) => h.id)).toEqual([id]);
    expect((await run(owner, 'purchases.list')).purchases).toEqual([]);
  });
  it('is nobody’s in another household', async () => {
    await room(await home());
    const member = { ...owner, householdId: '00000000-0000-7000-8000-000000000001' };
    for (const t of ['assets', 'rooms', 'paints', 'routines', 'assetHistory', 'warranties'] as const)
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
      fridge = await thing('Fridge', { roomId: r }),
      { taskId } = await routine(id, { roomIds: [r] }),
      tap = (await run(owner, 'tasks.create', { title: 'Fix the tap', links: [{ type: 'room', id: r }] })).id,
      { id: p } = await run(owner, 'projects.create', { name: 'New counters', links: [{ type: 'room', id: r }] });
    await file('Plan', { type: 'room', id: r });
    const inside = (await run(owner, 'documents.of_item', { for: { type: 'house', id } })).folder.id,
      { id: folderId } = await run(owner, 'documents.create_folder', { name: 'Manuals', parentId: inside }),
      { id: manual } = await file('Manual', { type: 'room', id: r });
    await run(owner, 'documents.update', { id: manual, folderId });
    const { id: quote } = await file('Quote', { type: 'project', id: p });
    await run(owner, 'documents.link', { id: quote, to: { type: 'room', id: r } });
    expect(await filesOf('room', r)).toEqual(['Manual', 'Plan', 'Quote']);
    expect((await get(id)).rooms[0].files).toBe(3);
    await run(owner, 'house.delete_room', { id: r });
    expect(await run(owner, 'stuff.get', { id: fridge })).toMatchObject({ home: { id }, room: null });
    expect((await run(owner, 'tasks.get', { id: taskId })).links).toMatchObject([{ type: 'house', id }]);
    expect(await filesOf('house', id)).toEqual(['Manual', 'Plan', 'Quote']);
    expect((await get(id)).tasks).toMatchObject([{ id: tap }]);
    expect((await get(id)).projects).toMatchObject([{ id: p, spentCents: 0 }]);
  });
});

describe('an appliance', () => {
  it('is stuff with a place in the house, its sizes and its videos', async () => {
    const id = await home(),
      other = await home({ name: 'Cabin' }),
      r = await room(id),
      a = await thing('Dishwasher', { roomId: r });
    await run(owner, 'links.add', { on: { type: 'stuff', id: a }, title: 'Clean it', url: 'https://example.com/v' });
    const of = () => run(owner, 'stuff.get', { id: a }),
      move = (more: object) => run(owner, 'stuff.update', { id: a, ...more });
    await run(owner, 'specs.save', {
      assetId: a,
      version: (await of()).specsVersion,
      cards: [{ name: 'Water', lines: [{ name: 'Filter', value: 'WF-9021' }] }],
    });
    expect(await of()).toMatchObject({
      home: { id, name: 'Maple house' },
      room: { id: r, name: 'Kitchen' },
      links: [{ url: 'https://example.com/v' }],
      specs: [{ name: 'Water', lines: [{ value: 'WF-9021' }] }],
    });
    expect((await get(id)).appliances).toMatchObject([{ id: a, roomId: r, coverage: 'none' }]);
    expect(await run(owner, 'search.all', { search: 'wf-9021' })).toMatchObject([{ type: 'stuff', id: a }]);
    await refused(move({ homeId: other, roomId: r }), 400);
    // Where it is already, it stays in its room.
    await move({ homeId: id, model: 'DW80' });
    expect(await of()).toMatchObject({ model: 'DW80', room: { id: r } });
    await move({ homeId: other });
    expect(await of()).toMatchObject({ home: { id: other }, room: null });
    // Only a house holds stuff.
    await refused(move({ homeId: a }), 404);
    await move({ homeId: null });
    expect((await of()).home).toBeNull();
  });
  it('shows its maintenance and its history on the house, and its parts on the house’s shelf', async () => {
    const id = await home(),
      furnace = await thing('Furnace', { homeId: id }),
      r = await routine(furnace, { parts: [{ kind: 'Belt' }] }),
      belt = await supply(furnace, { kind: 'Belt', name: 'A42', onHand: 2 });
    expect((await get(id)).routines).toMatchObject([{ id: r.id, assetId: furnace }]);
    expect((await get(id)).kinds).toMatchObject([{ name: 'Belt', parts: [{ id: belt, applianceId: furnace }] }]);
    expect((await get(furnace, 'stuff')).kinds).toMatchObject([{ name: 'Belt', parts: [{ id: belt }] }]);
    const done = await finish(r.taskId, { parts: [{ partId: belt }] });
    expect((await get(id)).history).toMatchObject([{ id: done.id, assetId: furnace, parts: [{ name: 'A42' }] }]);
    expect(await onHand(id, belt)).toBe(1);
    expect((await run(owner, 'house.list')).find((h: any) => h.id === id)).toMatchObject({ overdue: 0 });
  });
});

describe('a supply', () => {
  it('can be for an appliance in the same house, until that is deleted', async () => {
    const id = await home(),
      dishwasher = await thing('Dishwasher', { homeId: id }),
      loose = await thing('Bicycle'),
      wheels = await supply(id, { kind: 'Rack wheels', applianceId: dishwasher });
    const isFor = async () => (await get(id)).kinds[0].parts[0].applianceId;
    expect(await isFor()).toBe(dishwasher);
    await refused(run(owner, 'parts.update', { id: wheels, applianceId: loose }), 400);
    await run(owner, 'parts.update', { id: wheels, onHand: 1 });
    expect(await isFor()).toBe(dishwasher);
    await run(owner, 'stuff.delete', { id: dishwasher });
    expect(await isFor()).toBeNull();
  });
});

describe('routine maintenance', () => {
  it('is one repeating task, due so long after it was last done, and in the way only when it is nearly due', async () => {
    const id = await home(),
      r = await room(id),
      j = await routine(id, {
        sinceOn: on(-10),
        roomIds: [r],
        steps: 'Turn it off\nSlide them out',
        links: [{ url: 'https://example.com/how' }],
        parts: [
          { kind: 'Filter 16x25x1', place: 'Hall' },
          { kind: 'filter 16X25x1', place: 'Den' },
          { kind: 'Filter 20x20x1', quantity: 2 },
        ],
      });
    expect(await routineOf(id, j.id)).toMatchObject({
      name: 'Change the filters',
      dueOn: on(80),
      state: 'ok',
      daysLeft: 80,
      roomIds: [r],
      steps: 'Turn it off\nSlide them out',
      // As said when it was added, though no time was written down.
      last: { historyId: null, doneOn: on(-10) },
      links: [{ url: 'https://example.com/how' }],
      needs: [
        { kind: 'Filter 16x25x1', place: 'Hall', quantity: 1, onHand: 0 },
        { kind: 'Filter 16x25x1', place: 'Den' },
        { kind: 'Filter 20x20x1', quantity: 2 },
      ],
    });
    expect(await run(owner, 'tasks.get', { id: j.taskId })).toMatchObject({
      dueOn: on(80),
      startOn: on(66),
      maintenance: { type: 'house', assetId: id },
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
    await refused(run(owner, 'tasks.unlink', { id: j.taskId, to: { type: 'house', id } }), 400);
    expect(await run(owner, 'search.all', { search: 'slide them' })).toMatchObject([{ type: 'house', id }]);
  });
  it('says nothing was done before when nobody said so', async () => {
    const id = await home(),
      j = await routine(id);
    expect((await routineOf(id, j.id)).last).toBeNull();
    const done = await finish(j.taskId);
    expect((await routineOf(id, j.id)).last).toMatchObject({ historyId: done.id, doneOn: now });
  });
  it('done says when, by whom, with what, and what to know next time', async () => {
    const id = await home(),
      f = await supply(id),
      g = await supply(id, { kind: 'Filter 20x20x1', name: 'Acme', onHand: 1 }),
      j = await routine(id, { sinceOn: on(-100) });
    expect((await run(owner, 'house.list')).find((h: any) => h.id === id)).toMatchObject({ overdue: 1, soon: 0 });
    const done = await finish(j.taskId, {
      doneOn: on(-2),
      memberId: adult.memberId,
      notes: 'The den one is tight',
      parts: [
        { partId: f, place: 'Hall' },
        { partId: f, place: 'Den' },
        { partId: g, quantity: 2 },
      ],
    });
    expect(done.nextDueOn).toBe(on(88));
    expect([await onHand(id, f), await onHand(id, g)]).toEqual([1, 0]);
    expect(await routineOf(id, j.id)).toMatchObject({ taskId: done.nextId, state: 'ok' });
    const [time] = await times(id, j.id);
    expect(time).toMatchObject({ doneOn: on(-2), memberName: 'Ash', notes: 'The den one is tight' });
    expect(time.parts).toHaveLength(3);
    // Corrected: the count follows, and so does the day the next is due.
    await fix(done.id, { doneOn: on(-5), parts: [{ partId: f, place: 'Hall' }] });
    expect([await onHand(id, f), await onHand(id, g)]).toEqual([2, 1]);
    expect((await routineOf(id, j.id)).dueOn).toBe(on(85));
    expect(await times(id, j.id)).toMatchObject([{ doneOn: on(-5), memberName: 'Ash' }]);
    await refused(fix(done.id, { doneOn: on(1) }), 400);
    await finish(done.nextId);
    expect((await times(id, j.id)).map((t: any) => t.doneOn)).toEqual([now, on(-5)]);
    // A supply deleted since keeps its name there.
    await run(owner, 'parts.delete', { id: f });
    expect((await times(id, j.id))[1].parts).toMatchObject([{ partId: null, name: 'Acme MERV 11' }]);
  });
  it('keeps the count when two places trade', async () => {
    const id = await home(),
      f = await supply(id),
      { id: line } = await finish((await routine(id)).taskId);
    const use = (...parts: [place: string, quantity: number][]) =>
      fix(line, { parts: parts.map(([place, quantity]) => ({ partId: f, place, quantity })) });
    await use(['Hall', 1], ['Den', 2]);
    expect(await onHand(id, f)).toBe(0);
    await use(['Hall', 2], ['Den', 1]);
    expect(await onHand(id, f)).toBe(0);
  });
  it('opened again keeps how it comes round, as it was changed since, and always shows some day', async () => {
    const id = await home(),
      j = await routine(id, { sinceOn: now });
    const { nextId } = await finish(j.taskId);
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
      j = await routine(id, { parts: [{ kind: 'Filter' }, { kind: 'filter' }] });
    expect((await routineOf(id, j.id)).needs).toMatchObject([{ kind: 'Filter', quantity: 2 }]);
    expect((await finish(j.taskId)).history).toMatchObject([{ assetId: id, type: 'house', usesParts: true }]);
  });
  it('that keeps to its days isn’t moved by the day it was done', async () => {
    const id = await home(),
      j = await routine(id, { repeat: every(30), repeatAnchor: 'due', dueOn: on(2) }),
      done = await finish(j.taskId, { doneOn: on(-1) });
    expect(done.nextDueOn).toBe(on(32));
    await fix(done.id, { doneOn: on(-3) });
    expect((await routineOf(id, j.id)).dueOn).toBe(on(32));
  });
  it('opened again forgets what was used and learned, one since deleted included, and puts back the rest', async () => {
    const id = await home(),
      [a, b] = [await supply(id), await supply(id, { name: 'Acme MERV 13' })],
      r = await room(id),
      j = await routine(id, { roomIds: [r] });
    await finish(j.taskId, {
      notes: 'Old',
      parts: [{ partId: a, quantity: 2 }, { partId: b }],
    });
    expect((await routineOf(id, j.id)).roomIds).toEqual([r]);
    await run(owner, 'parts.delete', { id: a });
    await run(owner, 'tasks.reopen', { id: j.taskId });
    expect(await onHand(id, b)).toBe(3);
    expect(await times(id, j.id)).toEqual([]);
    // Sent twice, it is as many as both.
    await finish(j.taskId, { parts: [{ partId: b }, { partId: b }] });
    expect(await times(id, j.id)).toMatchObject([{ notes: '', parts: [{ partId: b, quantity: 2 }] }]);
    expect(await onHand(id, b)).toBe(1);
  });
  it('is done once, and one open task, though two people finish it at once', async () => {
    const id = await home(),
      j = await routine(id);
    await Promise.all([owner, adult].map((who) => run(who, 'tasks.complete', { id: j.taskId })));
    expect(await times(id, j.id)).toHaveLength(1);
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
  it('corrected to today is never at a time still to come', async () => {
    const id = await home(),
      j = await routine(id, { repeat: every(1), sinceOn: on(-10) }),
      done = await finish(j.taskId, { doneOn: on(-1) });
    await fix(done.id, { doneOn: now });
    const at = await as(owner, () =>
      db()
        .selectFrom('tasks')
        .select(sql<boolean>`completed_at <= now()`.as('past'))
        .where('id', '=', j.taskId)
        .executeTakeFirstOrThrow(),
    );
    expect(at.past).toBe(true);
    await finish(done.nextId);
    await run(owner, 'tasks.reopen', { id: done.nextId });
    await run(owner, 'tasks.reopen', { id: j.taskId });
  });
  it('for a weekday always shows half its wait before it is due', async () => {
    const id = await home(),
      repeat = { unit: 'week', every: 2, weekday: 1 },
      saturday = [0, 1, 2, 3, 4, 5, 6].map(on).find((d) => toUtc(d).getUTCDay() === 6)!,
      j = await routine(id, { repeat, repeatAnchor: 'due', dueOn: saturday });
    const { nextId, nextDueOn } = await finish(j.taskId);
    expect(await run(owner, 'tasks.get', { id: nextId })).toMatchObject({
      dueOn: nextDueOn,
      startOn: addDays(nextDueOn, -7),
    });
  });
  it('comes round as often as the household says', async () => {
    const id = await home(),
      j = await routine(id, { assigneeId: kid.memberId });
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
    expect((await run(agent, 'tasks.update', { id: j.taskId, repeatTimes: 1 })).status).toBe('pending_approval');
    await run(agent, 'tasks.update', { id: j.taskId, repeat: every(60) });
    await run(agent, 'tasks.complete', { id: j.taskId });
    await run(agent, 'tasks.reopen', { id: j.taskId });
    await finish(j.taskId, { notes: 'Tight' }, agent);
    expect((await run(owner, 'tasks.get', { id: j.taskId })).filledIn).toBe(true);
    expect((await run(agent, 'tasks.reopen', { id: j.taskId })).status).toBe('pending_approval');
    // With each of its reasons, where there are two.
    const { taskId: next } = await routineOf(id, j.id);
    await run(owner, 'tasks.link', { id: next, to: { type: 'person', id: adult.memberId } });
    const { approvalId } = await run(agent, 'tasks.reopen', { id: j.taskId });
    expect((await run(owner, 'approvals.list')).find((x: { id: string }) => x.id === approvalId).reason).toMatch(
      /^Deletes what was written in the history .* Deletes the next task it made/,
    );
  });
  it('refuses before anyone is asked to approve it', async () => {
    const id = await home(),
      j = await routine(id, { assigneeId: teen.memberId }),
      agent = await agentFor(owner),
      { nextId } = await finish(j.taskId, { doneOn: on(-1), notes: 'Tight' });
    await finish(nextId);
    await refused(run(agent, 'tasks.reopen', { id: j.taskId }), 400);
  });
  it('goes with its task, on its own, or with the house, and what was done stays', async () => {
    const id = await home(),
      a = await routine(id),
      b = await routine(id),
      c = await routine(id);
    await file('How to', { type: 'routine', id: a.id });
    expect((await routineOf(id, a.id)).files).toBe(1);
    const { nextId } = await finish(a.taskId);
    await run(owner, 'maintenance.delete_routine', { id: a.id });
    await run(owner, 'tasks.delete', { id: b.taskId });
    expect((await get(id)).routines.map((r: any) => r.id)).toEqual([c.id]);
    await refused(run(owner, 'tasks.get', { id: nextId }), 404);
    expect(await run(owner, 'tasks.get', { id: a.taskId })).toMatchObject({ routineId: null, maintenance: null });
    // The task that was done can go too: the history says it was.
    await run(owner, 'tasks.delete', { id: a.taskId });
    expect((await get(id)).history).toMatchObject([{ jobs: [{ name: 'Change the filters', taskId: null }] }]);
    const fridge = await thing('Fridge', { homeId: id });
    await room(id);
    await run(owner, 'house.delete', { id });
    await refused(get(id), 404);
    await refused(run(owner, 'tasks.get', { id: c.taskId }), 404);
    expect((await run(owner, 'stuff.get', { id: fridge })).home).toBeNull();
    expect(await as(owner, () => db().selectFrom('rooms').select('id').where('homeId', '=', id).execute())).toEqual([]);
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .updateTable('assets')
        .set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) })
        .where('id', '=', id)
        .execute(),
    );
    await retention(owner.householdId);
    for (const t of ['routines', 'assetHistory'] as const)
      expect(await as(owner, () => db().selectFrom(t).select('id').where('assetId', '=', id).execute())).toEqual([]);
  });
  it('asks nothing of a house that only a car has', async () => {
    const id = await home(),
      j = await routine(id);
    await refused(run(owner, 'maintenance.create_routine', { assetId: id, name: 'X', everyMiles: 100 }), 400);
    await refused(run(owner, 'maintenance.update_routine', { id: j.id, everyMiles: 100 }), 400);
    await refused(run(owner, 'maintenance.add_history', { assetId: id, doneOn: now, other: 'X', miles: 10 }), 400);
    const auto = (await run(owner, 'autos.create', { name: 'Wagon', miles: 10 })).id;
    await refused(
      run(owner, 'maintenance.create_routine', { assetId: auto, name: 'X', roomIds: [await room(id)], everyMiles: 9 }),
      400,
    );
  });
});

describe('the history of a house', () => {
  it('has a repair, on the thing and on the house, for what was bought for it', async () => {
    const id = await home(),
      washer = await thing('Washer', { homeId: id }),
      { id: t } = await run(owner, 'tasks.create', {
        title: 'New drain motor',
        links: [{ type: 'stuff', id: washer }],
      }),
      motor = (await run(owner, 'purchases.create', { item: 'Drain motor', priceCents: 42_00 })).id;
    expect((await get(id)).tasks).toMatchObject([{ id: t }]);
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: motor } });
    await run(adult, 'tasks.complete', { id: t });
    for (const [of, area] of [
      [id, 'house'],
      [washer, 'stuff'],
    ] as const)
      expect((await get(of, area)).history, area).toMatchObject([
        {
          jobs: [{ name: 'New drain motor', taskId: t }],
          memberName: 'Ash',
          purchases: [{ id: motor, priceCents: 42_00 }],
        },
      ]);
    // Bought for the washer, so it is its cost, and the house's own is not it.
    expect(await get(washer, 'stuff')).toMatchObject({
      spentCents: 42_00,
      purchases: [{ id: motor, tasks: [{ id: t }] }],
    });
    expect(await get(id)).toMatchObject({ spentCents: 0, purchases: [] });
    // Renamed, the history says what the task says.
    await run(owner, 'tasks.update', { id: t, title: 'Drain motor' });
    expect((await get(washer, 'stuff')).history[0].jobs).toMatchObject([{ name: 'Drain motor' }]);
    await run(owner, 'tasks.delete', { id: t });
    expect((await get(washer, 'stuff')).history).toMatchObject([
      { jobs: [{ name: 'Drain motor', taskId: null }], purchases: [{ id: motor }] },
    ]);
  });
  it('has the work on a room, and takes files of its own', async () => {
    const id = await home(),
      r = await room(id),
      { id: t } = await run(owner, 'tasks.create', { title: 'Patch the wall', links: [{ type: 'room', id: r }] });
    expect((await get(id)).tasks).toMatchObject([
      { id: t, links: [{ type: 'room', id: r, of: { type: 'house', id } }] },
    ]);
    const { id: line } = await finish(t);
    await file('Invoice', { type: 'history', id: line });
    expect((await get(id)).history).toMatchObject([{ id: line, files: 1, filledIn: true }]);
    await run(owner, 'tasks.reopen', { id: t });
    expect((await get(id)).history).toEqual([]);
    expect(await filesOf('house', id)).toEqual(['Invoice']);
  });
});

describe('projects for a house', () => {
  it('show on the house, its room and its appliance, with what was bought for them', async () => {
    const id = await home(),
      r = await room(id),
      old = await thing('Disposal', { homeId: id }),
      bought = (await run(owner, 'purchases.create', { item: 'New disposal', priceCents: 18_900 })).id,
      url = 'https://example.com/swap';
    const { id: p } = await run(owner, 'projects.create', {
      name: 'Replace the disposal',
      links: [
        { type: 'house', id },
        { type: 'room', id: r },
        { type: 'stuff', id: old },
      ],
      webLinks: [{ url }],
    });
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id: bought } });
    expect(await run(owner, 'projects.get', { id: p })).toMatchObject({
      spentCents: 18_900,
      rooms: [{ id: r, homeId: id }],
      assets: [
        { type: 'stuff', id: old },
        { type: 'house', id },
      ],
      links: [{ url }],
    });
    expect((await get(id)).projects).toMatchObject([{ id: p, spentCents: 18_900, roomIds: [r], applianceIds: [old] }]);
    expect((await get(old, 'stuff')).projects).toMatchObject([{ id: p }]);
    await run(owner, 'projects.unlink', { id: p, to: { type: 'room', id: r } });
    await run(owner, 'projects.delete', { id: p });
    expect((await get(id)).projects).toEqual([]);
  });
});

describe('files', () => {
  it('of a room or a routine are kept in the house’s folder, and go with it when asked', async () => {
    const id = await home({ name: 'Filed' }),
      r = await room(id),
      j = await routine(id);
    const a = await file('Wiring', { type: 'room', id: r }),
      b = await file('Filters', { type: 'routine', id: j.id });
    const { folder } = await get(id);
    const inside = await run(owner, 'documents.folder', { id: folder.id });
    expect(inside.files.flatMap((f: any) => f.links).toSorted((x: any, y: any) => (x.type < y.type ? -1 : 1))).toEqual([
      { type: 'room', id: r, name: 'Filed · Kitchen', of: { type: 'house', id } },
      { type: 'routine', id: j.id, name: 'Filed · Change the filters', of: { type: 'house', id } },
    ]);
    await run(owner, 'house.delete', { id, files: 'delete' });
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
  it('finishes maintenance, asks before it drops something from a list, and needs tasks for what changes them', async () => {
    const agent = await agentFor(owner),
      id = await home(),
      f = await supply(id),
      j = await routine(id, { parts: [{ kind: 'Filter 16x25x1' }] }),
      done = await finish(j.taskId, { parts: [{ partId: f }] }, agent);
    expect(await onHand(id, f)).toBe(2);
    const asked = await fix(done.id, { parts: [] }, agent);
    expect(asked.status).toBe('pending_approval');
    expect(await onHand(id, f)).toBe(2);
    await decideApproval(owner, asked.approvalId, true);
    expect(await onHand(id, f)).toBe(3);
    expect((await run(agent, 'maintenance.update_routine', { id: j.id, parts: [] })).status).toBe('pending_approval');
    await run(agent, 'maintenance.update_routine', { id: j.id, steps: 'Slide it in' });
    expect((await run(agent, 'house.delete_room', { id: await room(id) })).status).toBe('pending_approval');
    const some = await agentFor(owner, ['stuff:write']);
    expect((await get(id, 'house', some)).name).toBe('Maple house');
    await run(some, 'parts.update', { id: f, onHand: 9 });
    for (const [name, input] of [
      ['tasks.complete', { id: j.taskId }],
      ['maintenance.delete_routine', { id: j.id }],
      ['maintenance.create_routine', { assetId: id, name: 'X', repeat: every(9) }],
      ['house.delete', { id }],
    ] as const)
      await refused(run(some, name, input), 403);
    // Purchases and stuff are given apart.
    await refused(get(id, 'house', await agentFor(owner, ['autos:read'])), 403);
  });
});

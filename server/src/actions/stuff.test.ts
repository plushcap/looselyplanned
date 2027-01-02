import { addDays, addMonths } from '@lp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { dailyRound } from '../services/jobs.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';
import { run, shorthands } from '../test/things.ts';

// Stuff, and what houses, cars and stuff share: a history of what was done, warranties, and tasks with files of their own.
let owner: Ctx, adult: Ctx, teen: Ctx, now: string;
const { get: read, routine, finish, fix, supply, onHand, file, filesOf } = shorthands(() => owner);
const get = (id: string, who = owner) => read(id, 'stuff', who);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const on = (n: number) => addDays(now, n);
const thing = async (name: string, more: object = {}): Promise<string> =>
  (await run(owner, 'stuff.create', { name, ...more })).id;
const task = async (title: string, more: object = {}): Promise<string> =>
  (await run(owner, 'tasks.create', { title, ...more })).id;
const buy = async (item: string, priceCents: number, more: object = {}): Promise<string> =>
  (await run(owner, 'purchases.create', { item, priceCents, purchasedOn: now, ...more })).id;
const cover = (assetId: string, more: object = {}) =>
  run(owner, 'warranties.add', { assetId, name: 'Manufacturer', coveredUntil: on(400), ...more });

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen] = [await addMember(owner, 'Ash'), await addMember(owner, 'Tam')];
  now = (await run(owner, 'home.get')).today;
});

describe('stuff', () => {
  it('is listed by category and place, without what is gone unless it is asked for', async () => {
    const tools = (await run(owner, 'purchases.list_categories')).find((c: any) => c.name === 'Tools').id,
      house = (await run(owner, 'house.create', { name: 'Maple house' })).id,
      garage = (await run(owner, 'house.create_room', { homeId: house, name: 'Garage' })).id,
      mower = await thing('Mower', { categoryId: tools, roomId: garage, make: 'Acme', serial: 'SN-4471' }),
      tent = await thing('Tent', { place: 'Storage unit', status: 'stored' }),
      old = await thing('Old mower', { categoryId: tools, status: 'gone' });
    const ids = async (more: object = {}) => (await run(teen, 'stuff.list', more)).map((s: any) => s.id);
    expect(await run(teen, 'stuff.list')).toMatchObject([
      { id: mower, home: { id: house }, room: { id: garage }, category: 'Tools', coverage: 'none', routines: [] },
      { id: tent, home: null, place: 'Storage unit', category: null, status: 'stored' },
    ]);
    expect(await ids({ status: 'gone' })).toEqual([old]);
    expect(await ids({ status: 'all' })).toHaveLength(3);
    expect(await ids({ homeId: house })).toEqual([mower]);
    expect(await ids({ homeId: null })).toEqual([tent]);
    for (const search of ['sn-4471', 'garage', 'acme']) expect(await ids({ search }), search).toEqual([mower]);
    // Its house follows its room, and another house has none of that room.
    await refused(run(owner, 'stuff.update', { id: tent, homeId: null, roomId: garage }), 400);
    expect(await run(owner, 'search.all', { search: 'sn-4471' })).toMatchObject([{ type: 'stuff', id: mower }]);
    // A category goes, and what was in it is in none.
    await run(owner, 'purchases.delete_category', { id: tools, moveTo: null });
    expect((await get(mower)).category).toBeNull();
  });
  it('has an area of its own for an assistant', async () => {
    const id = await thing('Drill'),
      reader = await agentFor(owner, ['stuff:read']),
      buyer = await agentFor(owner, ['purchases:write']);
    expect((await get(id, reader)).name).toBe('Drill');
    await refused(run(reader, 'stuff.update', { id, name: 'X' }), 403);
    await refused(run(buyer, 'stuff.list'), 403);
    await refused(run(buyer, 'parts.create', { assetId: id, kind: 'Bit', name: '3 mm' }), 404);
    expect(await run(await agentFor(owner), 'stuff.delete', { id })).toMatchObject({ status: 'pending_approval' });
  });
});

describe('a warranty', () => {
  it('ends on a day, or so long after its purchase', async () => {
    const id = await thing('Dryer'),
      paid = await buy('Dryer', 800_00, { purchasedOn: on(-30) });
    await refused(run(owner, 'warranties.add', { assetId: id, name: 'X' }), 400);
    await refused(run(owner, 'warranties.add', { assetId: id, name: 'X', lengthMonths: 12 }), 400);
    const { id: w } = await run(owner, 'warranties.add', {
        assetId: id,
        name: 'Drum',
        purchaseId: paid,
        lengthMonths: 12,
      }),
      ends = addMonths(on(-30), 12);
    await cover(id, { name: 'Ended', coveredUntil: on(-1) });
    expect(await get(id)).toMatchObject({
      warranties: [
        { id: w, coveredUntil: ends, coverage: 'covered', purchaseId: paid, purchaseName: 'Dryer' },
        { name: 'Ended', coverage: 'ended', daysLeft: -1 },
      ],
      // It came with the purchase, so that was for this.
      purchases: [{ id: paid }],
    });
    expect((await run(owner, 'purchases.get', { id: paid })).warranties).toMatchObject([{ id: w }]);
    await run(owner, 'warranties.update', { id: w, lengthMonths: 24 });
    expect((await get(id)).warranties[0].coveredUntil).toBe(addMonths(on(-30), 24));
    // It is of the thing, so it stays when the purchase goes.
    await run(owner, 'purchases.delete', { id: paid });
    expect((await get(id)).warranties[0]).toMatchObject({ id: w, purchaseId: null });
    await run(owner, 'warranties.remove', { id: w });
    expect((await get(id)).warranties).toHaveLength(1);
  });
  it('of a car ends at a mileage too, whichever comes first, and only a car’s', async () => {
    const car = (await run(owner, 'autos.create', { name: 'Wagon', miles: 35_500 })).id;
    await refused(cover(await thing('Saw'), { endsMiles: 100 }), 400);
    await cover(car, { name: 'Bumper to bumper', endsMiles: 36_000 });
    await cover(car, { name: 'Engine', coveredUntil: undefined, endsMiles: 100_000 });
    const states = async () => (await read(car, 'autos')).warranties.map((w: any) => [w.name, w.coverage, w.milesLeft]);
    expect(await states()).toEqual([
      ['Bumper to bumper', 'ends_soon', 500],
      ['Engine', 'covered', 64_500],
    ]);
    await run(owner, 'autos.set_mileage', { id: car, miles: 36_010 });
    expect((await states())[0]).toEqual(['Bumper to bumper', 'ended', -10]);
  });
  it('is in the calendar and is told of in time, but for what is gone', async () => {
    const id = await thing('Heater'),
      gone = await thing('Old heater', { status: 'gone' });
    for (const x of [id, gone]) await cover(x, { coveredUntil: on(30) });
    const inCalendar = async () =>
      (await run(owner, 'calendar.list', { from: now, to: on(40) })).items.filter((i: any) => i.type === 'stuff');
    expect(await inCalendar()).toMatchObject([{ id, title: 'Heater · Manufacturer ends' }]);
    await dailyRound(owner.householdId);
    const told = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().selectFrom('notifications').select('title').distinct().where('title', 'ilike', '%heater%').execute(),
    );
    expect(told).toEqual([{ title: expect.stringContaining('Heater') }]);
    expect(told[0]!.title).not.toContain('Old');
  });
});

describe('a history', () => {
  it('has a line for each thing a task was for, which follow it together', async () => {
    const [a, b] = [await thing('Saw'), await thing('Planer')],
      t = await task('Sharpen the blades', {
        links: [
          { type: 'stuff', id: a },
          { type: 'stuff', id: b },
        ],
      });
    const { history } = await finish(t, { doneOn: on(-4) });
    expect(history).toHaveLength(2);
    for (const id of [a, b]) expect((await get(id)).history).toMatchObject([{ doneOn: on(-4), memberName: 'Olive' }]);
    await fix(history[0]!.id, { doneOn: on(-3) });
    for (const id of [a, b]) expect((await get(id)).history).toMatchObject([{ doneOn: on(-3) }]);
    // What one cost is its own.
    await fix(history[0]!.id, { costCents: 15_00 });
    expect([(await get(a)).spentCents, (await get(b)).spentCents].toSorted((x, y) => x - y)).toEqual([0, 15_00]);
    // Taken off one, its line goes from there. Put on another, it is there too.
    await run(owner, 'tasks.unlink', { id: t, to: { type: 'stuff', id: b } });
    expect((await get(b)).history).toEqual([]);
    const c = await thing('Router');
    await run(owner, 'tasks.link', { id: t, to: { type: 'stuff', id: c } });
    expect((await get(c)).history).toMatchObject([{ jobs: [{ taskId: t }], doneOn: on(-3) }]);
    await refused(run(owner, 'tasks.update', { id: t, doneOn: on(1) }), 400);
  });
  it('says what was filled in, which opening the task again takes', async () => {
    const id = await thing('Washer'),
      t = await task('Fix the drain', { links: [{ type: 'stuff', id }] }),
      filled = async () => (await run(owner, 'tasks.get', { id: t })).filledIn,
      f = await supply(id, { kind: 'Hose', name: 'H2' });
    const { id: line } = await finish(t);
    expect(await filled()).toBe(false);
    await fix(line, { parts: [{ partId: f, quantity: 2 }] });
    expect(await filled()).toBe(true);
    expect(await onHand(id, f, 'stuff')).toBe(1);
    await run(owner, 'tasks.reopen', { id: t });
    expect(await onHand(id, f, 'stuff')).toBe(3);
    expect((await get(id)).history).toEqual([]);
  });
  it('keeps older work that had no task, and lets go of a line with its task left done', async () => {
    const id = await thing('Roof');
    await run(owner, 'maintenance.add_history', {
      assetId: id,
      doneOn: '2019-05-01',
      other: 'New roof',
      shop: 'Peak Co',
    });
    const t = await task('Clear the gutters', { links: [{ type: 'stuff', id }] }),
      { id: line } = await finish(t);
    expect((await get(id)).history).toMatchObject([
      { id: line },
      { doneOn: '2019-05-01', other: 'New roof', atShop: true, shop: 'Peak Co', jobs: [] },
    ]);
    await run(owner, 'maintenance.delete_history', { id: line });
    expect((await get(id)).history).toHaveLength(1);
    expect((await run(owner, 'tasks.get', { id: t })).completedAt).not.toBeNull();
  });
});

describe('a task', () => {
  it('has links, files and purchases of its own', async () => {
    const id = await thing('Freezer'),
      t = await task('New gasket', { links: [{ type: 'stuff', id }] });
    await run(owner, 'links.add', { on: { type: 'task', id: t }, title: 'How to', url: 'https://example.com/gasket' });
    await file('Diagram', { type: 'task', id: t });
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: await buy('Gasket', 31_00) } });
    expect(await run(teen, 'tasks.get', { id: t })).toMatchObject({
      webLinks: [{ title: 'How to' }],
      purchases: [{ name: 'Gasket', priceCents: 31_00 }],
    });
    expect(await filesOf('task', t)).toEqual(['Diagram']);
    // Kept where the freezer's are. One for nothing in particular has no folder to be in.
    expect(await filesOf('stuff', id)).toEqual(['Diagram']);
    const loose = await task('Ask around');
    await file('Notes', { type: 'task', id: loose });
    expect(await filesOf('task', loose)).toEqual(['Notes']);
    expect((await run(owner, 'documents.list', { place: 'loose' })).files).toMatchObject([
      { name: 'Notes', links: [{ type: 'task', id: loose }] },
    ]);
    await refused(run(owner, 'documents.create_folder', { name: 'X', for: { type: 'task', id: loose } }), 400);
  });
  it('that repeats hands on its notes and links, and keeps what was bought for that time and its files', async () => {
    const t = await task('Clean the coils', { dueOn: now, repeat: { every: 1, unit: 'year' }, notes: 'Use the brush' });
    await run(owner, 'links.add', { on: { type: 'task', id: t }, url: 'https://example.com/coils' });
    await file('Before', { type: 'task', id: t });
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: await buy('Brush', 9_00) } });
    const { nextId } = await run(owner, 'tasks.complete', { id: t });
    expect(await run(owner, 'tasks.get', { id: nextId })).toMatchObject({
      notes: 'Use the brush',
      webLinks: [{ url: 'https://example.com/coils' }],
      purchases: [],
    });
    expect(await filesOf('task', nextId)).toEqual([]);
    expect(await filesOf('task', t)).toEqual(['Before']);
  });
  it('made a project takes all it has with it, and is still maintenance of its thing', async () => {
    const id = await thing('Boat'),
      t = await task('Rebuild the engine', {
        notes: 'Starts, then stalls',
        dueOn: on(60),
        assigneeId: adult.memberId,
        links: [{ type: 'stuff', id }],
      }),
      paid = await buy('Gasket set', 120_00);
    await run(owner, 'links.add', { on: { type: 'task', id: t }, url: 'https://example.com/engine' });
    await file('Manual', { type: 'task', id: t });
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: paid } });
    const agent = await agentFor(owner, ['projects:write']);
    await refused(run(agent, 'tasks.make_project', { id: t }), 403);
    const { id: p } = await run(owner, 'tasks.make_project', { id: t });
    expect(await run(owner, 'projects.get', { id: p })).toMatchObject({
      name: 'Rebuild the engine',
      notes: 'Starts, then stalls',
      targetDate: on(60),
      assets: [{ type: 'stuff', id }],
      spentCents: 120_00,
      links: [{ url: 'https://example.com/engine' }],
      tasks: [],
    });
    expect(await filesOf('project', p)).toEqual(['Manual']);
    await refused(run(owner, 'tasks.get', { id: t }), 404);
    expect(await get(id)).toMatchObject({
      tasks: [],
      projects: [{ id: p, spentCents: 120_00 }],
      purchases: [{ id: paid }],
    });
    // What comes round stays a task, and so does what is done, or in a project.
    const r = await routine(id);
    await refused(run(owner, 'tasks.make_project', { id: r.taskId }), 400);
    const inside = await task('Paint', { links: [{ type: 'project', id: p }] });
    await refused(run(owner, 'tasks.make_project', { id: inside }), 400);
    const done = await task('Wash');
    await finish(done);
    await refused(run(owner, 'tasks.make_project', { id: done }), 400);
  });
});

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
    // The categories are of both.
    for (const who of [reader, buyer]) expect(await run(who, 'purchases.list_categories')).not.toEqual([]);
    await refused(run(await agentFor(owner, ['tasks:read']), 'purchases.list_categories'), 403);
    await refused(run(buyer, 'parts.create', { assetId: id, kind: 'Bit', name: '3 mm' }), 404);
    expect(await run(await agentFor(owner), 'stuff.delete', { id })).toMatchObject({ status: 'pending_approval' });
  });
  it('takes what its house had for it along when it leaves, and leaves the rest', async () => {
    const [from, to] = [
        (await run(owner, 'house.create', { name: 'Elm' })).id,
        (await run(owner, 'house.create', { name: 'Oak' })).id,
      ],
      id = await thing('Furnace', { homeId: from }),
      url = 'https://example.com/f16',
      stores = [{ name: 'Shop', url }];
    await supply(id, { kind: 'Filter', name: 'F16', stores });
    await supply(from, { kind: 'filter', name: 'Any size' });
    await routine(id, {
      name: 'Change the filter',
      parts: [
        { kind: 'Filter', quantity: 1 },
        { kind: 'Belt', quantity: 1 },
      ],
    });
    const has = async () => {
      const s = await get(id);
      expect(s.kinds).toMatchObject([
        { name: 'Belt', parts: [] },
        { name: 'Filter', parts: [{ name: 'F16', onHand: 3, stores: [{ url }] }] },
      ]);
      expect(s.routines[0].needs.map((n: { kindId: string }) => n.kindId).toSorted()).toEqual(
        s.kinds.map((k: { id: string }) => k.id).toSorted(),
      );
    };
    await run(owner, 'stuff.update', { id, homeId: to });
    await has();
    expect((await read(from, 'house')).kinds).toMatchObject([{ name: 'Filter', parts: [{ name: 'Any size' }] }]);
    // Back in a house, its parts are still its own, and what the house has for it since goes with it as well.
    await supply(id, { kind: 'Fuse', name: '3 A' });
    await run(owner, 'house.delete', { id: to });
    expect((await get(id)).kinds.map((k: { name: string }) => k.name)).toEqual(['Belt', 'Filter', 'Fuse']);
    expect((await get(id)).homeId).toBeNull();
  });
  it('asks for nothing once it is gone, until it is back', async () => {
    const home = (await run(owner, 'house.create', { name: 'Ash Lane' })).id,
      id = await thing('Mower', { homeId: home }),
      { taskId } = await routine(id, { name: 'Sharpen it', dueOn: on(-3) }),
      asks = async () => [
        (await run(owner, 'tasks.list', { view: 'everyone' })).tasks.some((t: { id: string }) => t.id === taskId),
        (await run(owner, 'house.list')).find((h: { id: string }) => h.id === home)!.overdue,
        (await read(home, 'house')).routines.length,
      ];
    expect(await asks()).toEqual([true, 1, 1]);
    await run(owner, 'stuff.update', { id, status: 'gone' });
    expect(await asks()).toEqual([false, 0, 0]);
    await run(owner, 'stuff.update', { id, status: 'in_use' });
    expect(await asks()).toEqual([true, 1, 1]);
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
  it('follows what it counts from, and puts back no purchase that was taken off', async () => {
    const id = await thing('Dishwasher'),
      [first, second] = [await buy('Dishwasher', 700_00, { purchasedOn: on(-90) }), await buy('Plan', 90_00)],
      { id: w } = await run(owner, 'warranties.add', {
        assetId: id,
        name: 'Parts',
        purchaseId: first,
        lengthMonths: 12,
      }),
      ends = async () => (await get(id)).warranties[0].coveredUntil;
    await run(owner, 'purchases.update', { id: first, assetIds: [] });
    await run(owner, 'warranties.update', { id: w, provider: 'Acme', purchaseId: first });
    await run(owner, 'warranties.update', { id: w, lengthMonths: 24 });
    expect((await get(id)).purchases).toEqual([]);
    await run(owner, 'warranties.update', { id: w, purchaseId: second });
    expect(await ends()).toBe(addMonths(now, 24));
    expect((await get(id)).purchases).toMatchObject([{ id: second }]);
    await run(owner, 'warranties.update', { id: w, coveredUntil: on(5) });
    expect(await ends()).toBe(on(5));
    await run(owner, 'warranties.update', { id: w, provider: 'Other' });
    expect(await ends()).toBe(on(5));
    await run(owner, 'warranties.update', { id: w, coveredUntil: null });
    expect(await ends()).toBe(addMonths(now, 24));
    // The day of its purchase is put right, and a client that has no purchases can still correct the rest.
    await run(owner, 'purchases.update', { id: second, purchasedOn: on(-40) });
    expect(await ends()).toBe(addMonths(on(-40), 24));
    const keeper = await agentFor(owner, ['stuff:write']);
    await run(keeper, 'warranties.update', { id: w, planNo: '77' });
    expect((await get(id)).warranties[0]).toMatchObject({ planNo: '77', purchaseId: second });
    await refused(run(keeper, 'warranties.update', { id: w, lengthMonths: 36 }), 400);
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
    // Its last day is still to come, and says nothing any more.
    await cover(car, { name: 'Paint', coveredUntil: on(9), endsMiles: 36_005 });
    await cover(car, { name: 'Rust', coveredUntil: on(9), endsMiles: 90_000 });
    const names = (list: any[]) => list.map((x) => x.title).filter((t) => /Paint|Rust/.test(t));
    expect(names((await run(owner, 'calendar.list', { from: now, to: on(40) })).items)).toEqual(['Wagon · Rust ends']);
    await dailyRound(owner.householdId);
    const told = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().selectFrom('notifications').select('title').distinct().where('title', 'like', 'Wagon%').execute(),
    );
    expect(names(told)).toEqual([expect.stringContaining('Rust')]);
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
  it('keeps what work cost when its task is no longer for it, and doesn’t bring back a line someone deleted', async () => {
    const [a, b, c] = [await thing('Pump'), await thing('Tank'), await thing('Hose')],
      t = await task('New seals', {
        links: [
          { type: 'stuff', id: a },
          { type: 'stuff', id: b },
        ],
      });
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: await buy('Seals', 42_50) } });
    const { history } = await finish(t),
      of = (id: string) => (history as unknown as { id: string; assetId: string }[]).find((h) => h.assetId === id)!.id;
    await fix(of(a), { notes: 'The small ones' });
    await run(owner, 'maintenance.delete_history', { id: of(b) });
    await run(owner, 'tasks.link', { id: t, to: { type: 'stuff', id: c } });
    await run(owner, 'tasks.unlink', { id: t, to: { type: 'stuff', id: a } });
    expect((await get(a)).history).toMatchObject([{ notes: 'The small ones', purchases: [{ priceCents: 42_50 }] }]);
    expect((await get(b)).history).toEqual([]);
    expect((await get(c)).history).toHaveLength(1);
  });
  it('moves all that was done together when one of them is corrected', async () => {
    const id = await thing('Van'),
      [oil, tires] = [
        await task('Oil', { links: [{ type: 'stuff', id }] }),
        await task('Tires', { links: [{ type: 'stuff', id }] }),
      ];
    const { id: line } = await finish(oil, { doneOn: on(-4) }),
      { id: other } = await finish(tires, { doneOn: on(-4) });
    // As the history of cars had them before each task had a line of its own.
    await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
      await db().updateTable('assetHistoryJobs').set({ historyId: line }).where('historyId', '=', other).execute();
      await db().deleteFrom('assetHistory').where('id', '=', other).execute();
    });
    await run(owner, 'tasks.update', { id: oil, doneOn: on(-6) });
    expect((await get(id)).history).toMatchObject([{ doneOn: on(-6) }]);
    for (const t of [oil, tires]) expect((await run(owner, 'tasks.get', { id: t })).doneOn).toBe(on(-6));
  });
  it('tells an assistant without Autos no mileage when a day can’t be', async () => {
    const id = (await run(owner, 'autos.create', { name: 'Coupe', miles: 31_234 })).id,
      t = await task('Brakes', { links: [{ type: 'auto', id }] }),
      { id: line } = await finish(t);
    await fix(line, { miles: 31_300 });
    await run(owner, 'maintenance.add_history', { assetId: id, doneOn: on(-9), other: 'Wash', miles: 31_200 });
    await run(owner, 'maintenance.add_history', { assetId: id, doneOn: on(-5), other: 'Wax', miles: 31_210 });
    const move = (who: Ctx) => run(who, 'tasks.update', { id: t, doneOn: on(-7) });
    await expect(move(owner)).rejects.toThrow('31,210');
    await expect(move(await agentFor(owner, ['tasks:write']))).rejects.toThrow('doesn’t fit that day');
  });
  it('counts routine maintenance that was never done here from the day it is told of', async () => {
    const id = await thing('Gutters'),
      r = await routine(id, { name: 'Clean them', repeat: { every: 1, unit: 'year' } });
    await run(owner, 'maintenance.update_routine', { id: r.id, sinceOn: addMonths(now, -10) });
    const dueOn = async () => (await get(id)).routines[0].dueOn;
    expect(await dueOn()).toBe(addMonths(addMonths(now, -10), 12));
    // Written down without its task, its next time counts from then: but not from a time before that.
    const did = (doneOn: string) => run(owner, 'maintenance.add_history', { assetId: id, routineId: r.id, doneOn });
    await did(on(-3));
    const next = await dueOn();
    expect(next > on(300)).toBe(true);
    await did(on(-200));
    expect(await dueOn()).toBe(next);
  });
  it('keeps the line and its cost of a task that became a work item', async () => {
    const id = await thing('Shed'),
      project = (await run(owner, 'projects.create', { name: 'Yard' })).id,
      t = await task('New roof', {
        links: [
          { type: 'stuff', id },
          { type: 'project', id: project },
        ],
      }),
      paid = await buy('Shingles', 50_00);
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: paid } });
    await finish(t);
    await run(owner, 'tasks.make_work_item', { id: t, projectId: project });
    expect((await get(id)).history).toMatchObject([
      { jobs: [{ name: 'New roof', taskId: null }], purchases: [{ id: paid }] },
    ]);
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
        links: [
          { type: 'stuff', id },
          { type: 'person', id: teen.memberId },
        ],
      }),
      paid = await buy('Gasket set', 120_00);
    await run(owner, 'links.add', { on: { type: 'task', id: t }, url: 'https://example.com/engine' });
    await file('Manual', { type: 'task', id: t });
    await run(owner, 'tasks.link', { id: t, to: { type: 'purchase', id: paid } });
    const agent = await agentFor(owner, ['projects:write']);
    await refused(run(agent, 'tasks.make_project', { id: t }), 403);
    expect(await run(await agentFor(owner), 'tasks.make_project', { id: t })).toMatchObject({
      status: 'pending_approval',
    });
    // What waits for it would go ahead.
    const next = await task('Launch it');
    await run(owner, 'tasks.wait_for', { id: next, on: { type: 'task', id: t } });
    await refused(run(owner, 'tasks.make_project', { id: t }), 400);
    await run(owner, 'tasks.stop_waiting', { id: next, on: { type: 'task', id: t } });
    const { id: p } = await run(owner, 'tasks.make_project', { id: t });
    expect((await run(owner, 'projects.get', { id: p })).owners.map((o: { id: string }) => o.id).toSorted()).toEqual(
      [adult.memberId, teen.memberId].toSorted(),
    );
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

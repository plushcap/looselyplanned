import { addDays } from '@lp/shared';
import sharp from 'sharp';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { loadPhoto, prepareUpload } from '../services/files.ts';
import {
  readDue,
  readNow,
  odometers,
  remove,
  save,
  setHomeAssistantFetch,
  status,
} from '../services/home-assistant.ts';
import { dailyRound, retention } from '../services/jobs.ts';
import { decideApproval } from '../services/approvals.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { addDocument } from './library.ts';
import { registry } from './registry.ts';

let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx, now: string;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const system = <T>(fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId: owner.householdId }, fn);
const on = (n: number) => addDays(now, n);
const car = async (more: object = {}): Promise<string> =>
  (await run(owner, 'autos.create', { name: 'Wagon', miles: 40_000, ...more })).id;
const routine = async (autoId: string, more: object = {}): Promise<string> =>
  (await run(owner, 'autos.create_routine', { autoId, name: 'Change the oil', everyMiles: 5000, ...more })).id;
const get = (id: string, who = owner) => run(who, 'autos.get', { id });
const saveSpecs = async (autoId: string, cards: object[], who = owner) =>
  run(who, 'autos.save_specs', { autoId, version: (await get(autoId)).specsVersion, cards });
const routineOf = async (autoId: string, id: string) =>
  (await get(autoId)).routines.find((j: { id: string }) => j.id === id);
const file = (name: string, of: object, who = owner) =>
  run(who, 'documents.upload', { name, contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'), for: of });
const names = (r: { files: { name: string }[] }) => r.files.map((f) => f.name).toSorted();

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tam', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
  now = (await run(owner, 'home.get')).today;
});

describe('cars', () => {
  it('are the adults’ to change, a teen’s to look at, and not a kid’s to see', async () => {
    const id = await car({ description: '2019 wagon' }),
      j = await routine(id);
    await run(adult, 'autos.update', { id, name: 'Green wagon' });
    expect(await get(id, teen)).toMatchObject({
      name: 'Green wagon',
      mileage: { miles: 40_000 },
      routines: [{ id: j }],
    });
    for (const [name, input] of [
      ['autos.create', { name: 'X' }],
      ['autos.update', { id, name: 'X' }],
      ['autos.set_mileage', { id, miles: 41_000 }],
      ['autos.create_routine', { autoId: id, name: 'X', everyMiles: 1 }],
      ['autos.log_work', { autoId: id, miles: 40_000, routineIds: [j] }],
      ['autos.save_specs', { autoId: id, version: '', cards: [] }],
      ['autos.delete', { id }],
    ] as const)
      await refused(run(teen, name, input), 403);
    await refused(run(kid, 'autos.list'), 403);
    // The policies say the same, whatever the code does.
    for (const t of ['autos', 'routines', 'autoReadings'] as const) {
      expect(await as(kid, () => db().selectFrom(t).select('id').execute())).toEqual([]);
      expect((await as(teen, () => db().selectFrom(t).select('id').execute())).length).toBeGreaterThan(0);
      expect((await as(teen, () => db().deleteFrom(t).executeTakeFirst())).numDeletedRows).toBe(0n);
    }
    await expect(as(teen, () => db().insertInto('autos').values({ name: 'X' }).execute())).rejects.toThrow(/policy/);
  });
  it('keep a photo cut to the shape it is shown in, and never say where it is kept', async () => {
    const id = await car();
    const png = await sharp({ create: { width: 900, height: 900, channels: 3, background: 'navy' } })
      .png()
      .toBuffer();
    await run(owner, 'autos.set_photo', { id, imageBase64: png.toString('base64') });
    const c = await get(id);
    expect(c.photo).toBeTruthy();
    expect(c.photoKey).toBeUndefined();
    const { photoKey } = await as(owner, () =>
      db().selectFrom('autos').select('photoKey').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(await sharp(await loadPhoto(photoKey!, 'large')).metadata()).toMatchObject({ width: 1440, height: 900 });
    await run(owner, 'autos.set_photo', { id, imageBase64: null });
    expect((await get(id)).photo).toBeNull();
    await expect(loadPhoto(photoKey!, 'large')).rejects.toThrow();
  });
  it('are found by a part number or a size', async () => {
    const id = await car({ name: 'Findable' });
    await run(owner, 'autos.create_part', { autoId: id, kind: 'Oil filter', name: 'Acme', partNo: 'ZQ-4417' });
    expect(await run(owner, 'search.all', { search: 'zq-4417' })).toMatchObject([{ type: 'auto', id }]);
    expect(await run(kid, 'search.all', { search: 'zq-4417' })).toEqual([]);
  });
});

describe('a car', () => {
  it('that starts to count by miles counts from what the car has gone, not from nothing', async () => {
    const { id } = await run(owner, 'autos.create', { name: 'Van' }),
      { id: j } = await run(owner, 'autos.create_routine', {
        autoId: id,
        name: 'Wipers',
        repeat: { every: 12, unit: 'month' },
      });
    await refused(run(owner, 'autos.update_routine', { id: j, everyMiles: 5000 }), 400);
    await run(owner, 'autos.set_mileage', { id, miles: 60_000 });
    await run(owner, 'autos.update_routine', { id: j, everyMiles: 5000 });
    expect(await routineOf(id, j)).toMatchObject({ dueMiles: 65_000, state: 'ok' });
  });
  it('can still be changed once its purchase has gone', async () => {
    const purchaseId = (await run(owner, 'purchases.create', { item: 'The wagon' })).id,
      stale = { purchaseId },
      id = await car(stale);
    await run(owner, 'purchases.delete', { id: purchaseId });
    await run(owner, 'autos.update', { id, name: 'Old wagon', ...stale });
    expect(await get(id)).toMatchObject({ name: 'Old wagon', purchase: null });
    await refused(run(owner, 'autos.update', { id: await car(), ...stale }), 400);
  });
});

describe('mileage', () => {
  it('only goes up, and a wrong one can be deleted', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 38_000, on: on(-60) });
    await refused(run(owner, 'autos.set_mileage', { id, miles: 41_000, on: on(-30) }), 400);
    await refused(run(owner, 'autos.set_mileage', { id, miles: 37_000 }), 400);
    await refused(run(owner, 'autos.set_mileage', { id, miles: 41_000, on: on(1) }), 400);
    await run(owner, 'autos.set_mileage', { id, miles: 400_000 });
    const wrong = (await get(id)).readings[0];
    expect(wrong).toMatchObject({ miles: 400_000, readOn: now });
    await run(owner, 'autos.delete_reading', { id: wrong.id });
    await run(owner, 'autos.set_mileage', { id, miles: 40_100 });
    expect((await get(id)).mileage).toMatchObject({ miles: 40_100, perDay: 35 });
  });
  it('typed in by hand is moved on by the usual miles a day', async () => {
    const id = await car({ miles: undefined });
    await run(owner, 'autos.set_mileage', { id, miles: 10_000, on: on(-50) });
    await run(owner, 'autos.set_mileage', { id, miles: 11_000, on: on(-10) });
    expect((await get(id)).mileage).toMatchObject({ miles: 11_250, estimated: true, read: 11_000 });
  });
});

describe('routine maintenance', () => {
  it('is due by miles or time, or once, and never both', async () => {
    const id = await car();
    await refused(run(owner, 'autos.create_routine', { autoId: id, name: 'X' }), 400);
    await refused(run(owner, 'autos.create_routine', { autoId: id, name: 'X', everyMiles: 5, onceMiles: 5 }), 400);
    const j = await routine(id, { onceMiles: 50_000, everyMiles: undefined });
    await refused(run(owner, 'autos.update_routine', { id: j, everyMiles: 5000 }), 400);
    await run(owner, 'autos.update_routine', { id: j, everyMiles: 5000, onceMiles: null });
    expect(await routineOf(id, j)).toMatchObject({ dueMiles: 45_000, state: 'ok' });
  });
  it('keeps steps, videos, the parts it takes and the sizes to have ready', async () => {
    const id = await car();
    await saveSpecs(id, [
      {
        name: 'Oil',
        lines: [
          { name: 'Type', value: '0W-20' },
          { name: 'How much', value: '4.8 qt' },
        ],
      },
    ]);
    const [line] = (await get(id)).specs[0].lines;
    const j = await routine(id, {
      steps: 'Warm it up\nDrain it',
      links: [{ title: 'How to', url: 'https://www.youtube.com/watch?v=abc' }],
      parts: [{ kind: 'Oil filter' }, { kind: 'Quart of oil', quantity: 5 }],
      specs: [line.id],
    });
    expect(await routineOf(id, j)).toMatchObject({
      links: [{ title: 'How to', url: 'https://www.youtube.com/watch?v=abc' }],
      needs: [
        { kind: 'Oil filter', quantity: 1, onHand: 0 },
        { kind: 'Quart of oil', quantity: 5 },
      ],
      specs: [line.id],
    });
    for (const url of ['javascript:alert(1)', 'data:text/html,x', '/tasks', 'not a link'])
      await refused(run(owner, 'autos.update_routine', { id: j, links: [{ url }] }), 400);
    await run(owner, 'autos.update_routine', { id: j, links: [{ url: ' youtu.be/abc ' }] });
    expect((await routineOf(id, j)).links).toMatchObject([{ title: '', url: 'https://youtu.be/abc' }]);
    // A name already there is that kind, however it is typed.
    await run(owner, 'autos.update_routine', { id: j, parts: [{ kind: 'oil FILTER' }] });
    expect((await get(id)).kinds.map((k: { name: string }) => k.name)).toEqual(['Oil filter', 'Quart of oil']);
  });
  it('by miles needs a mileage to count from', async () => {
    const id = await car({ miles: undefined });
    await refused(run(owner, 'autos.create_routine', { autoId: id, name: 'Oil', everyMiles: 5000 }), 400);
    await run(owner, 'autos.create_routine', { autoId: id, name: 'Oil', everyMiles: 5000, sinceMiles: 60_000 });
    await run(owner, 'autos.create_routine', { autoId: id, name: 'Wash', repeat: { every: 1, unit: 'month' } });
  });
  it('can’t use another car’s sizes', async () => {
    const [a, b] = [await car(), await car()];
    await saveSpecs(a, [{ name: 'Oil', lines: [{ name: 'Type' }] }]);
    const line = (await get(a)).specs[0].lines[0].id;
    await refused(run(owner, 'autos.create_routine', { autoId: b, name: 'X', everyMiles: 1, specs: [line] }), 400);
  });
});

describe('work that was done', () => {
  it('starts its routines over, and takes its parts off the shelf', async () => {
    const id = await car(),
      j = await routine(id, { sinceMiles: 34_000 }),
      part = (await run(owner, 'autos.create_part', { autoId: id, kind: 'Oil filter', name: 'Acme', onHand: 2 })).id;
    expect(await routineOf(id, j)).toMatchObject({ state: 'late', milesLeft: -1000 });
    const w = await run(owner, 'autos.log_work', {
      autoId: id,
      miles: 40_050,
      routineIds: [j],
      parts: [{ partId: part, quantity: 3 }],
      costCents: 2797,
    });
    expect(w.next).toEqual([{ id: j, name: 'Change the oil', dueMiles: 45_050, dueOn: null }]);
    let c = await get(id);
    expect(c.mileage.miles).toBe(40_050);
    expect(c.kinds[0].parts[0].onHand).toBe(0);
    expect(c.history).toMatchObject([
      { memberName: 'Olive', costCents: 2797, routines: [{ id: j }], parts: [{ id: part, name: 'Acme', quantity: 3 }] },
    ]);
    // One fewer used: what comes back is counted from what was there.
    await run(owner, 'autos.update_work', { id: w.id, parts: [{ partId: part, quantity: 1 }], miles: 40_010 });
    c = await get(id);
    expect(c.kinds[0].parts[0].onHand).toBe(1);
    expect(c.mileage.miles).toBe(40_010);
    // The history says what was done after the routine and the part are gone.
    await run(owner, 'autos.delete_part', { id: part });
    await run(owner, 'autos.delete_routine', { id: j });
    expect((await get(id)).history[0]).toMatchObject({
      routines: [{ id: null, name: 'Change the oil' }],
      parts: [{ id: null, name: 'Acme' }],
    });
  });
  it('taken back puts everything as it was', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 39_000, on: on(-20) });
    const j = await routine(id, { sinceMiles: 38_000 }),
      part = (await run(owner, 'autos.create_part', { autoId: id, kind: 'Filter', name: 'Acme', onHand: 1 })).id;
    const w = await run(owner, 'autos.log_work', {
      autoId: id,
      miles: 39_500,
      doneOn: on(-10),
      routineIds: [j],
      parts: [{ partId: part }],
    });
    await run(owner, 'autos.delete_work', { id: w.id });
    const c = await get(id);
    expect(c.history).toEqual([]);
    expect(c.readings.map((r: { miles: number }) => r.miles)).toEqual([40_000, 39_000]);
    expect(c.kinds[0].parts[0].onHand).toBe(1);
    expect(c.routines[0].dueMiles).toBe(43_000);
  });
  it('by a shop names it, from Contacts or not, and never a private contact', async () => {
    const id = await car(),
      shop = (await run(owner, 'contacts.create', { displayName: 'Lakeside Garage', kind: 'organization' })).id,
      mine = (await run(owner, 'contacts.create', { displayName: 'Secret Sam', visibility: 'only_me' })).id;
    const log = (more: object) => run(owner, 'autos.log_work', { autoId: id, miles: 40_000, other: 'Brakes', ...more });
    await refused(log({ contactId: mine }), 400);
    await log({ contactId: shop });
    await log({ shop: 'A place in Ohio' });
    expect((await get(id)).history).toMatchObject([
      { atShop: true, shop: 'A place in Ohio', contactId: null, memberName: null },
      { atShop: true, shop: 'Lakeside Garage', contactId: shop },
    ]);
    // Merged or deleted, the name is still there.
    const other = (await run(owner, 'contacts.create', { displayName: 'Lakeside', kind: 'organization' })).id;
    await run(owner, 'contacts.merge', { id: other, fromId: shop }).catch(() =>
      run(owner, 'contacts.merge', { keepId: other, mergeId: shop }),
    );
    expect((await get(id)).history[1]).toMatchObject({ contactId: other, shop: 'Lakeside' });
    await run(owner, 'contacts.delete', { id: other });
    expect((await get(id)).history[1]).toMatchObject({ contactId: null, shop: 'Lakeside Garage' });
  });
  it('takes a shop’s name in place of its contact, and can be corrected once whoever did it has left', async () => {
    const id = await car(),
      shop = (await run(owner, 'contacts.create', { displayName: 'Midtown Motors', kind: 'organization' })).id,
      gone = await addMember(owner, 'Lee', 'adult');
    const w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, other: 'Brakes', contactId: shop }),
      mine = await run(owner, 'autos.log_work', {
        autoId: id,
        miles: 40_000,
        other: 'Wax',
        atShop: false,
        memberId: gone.memberId,
      });
    await run(owner, 'autos.update_work', { id: w.id, shop: 'Joe’s' });
    await system(() =>
      db().updateTable('members').set({ deletedAt: new Date() }).where('id', '=', gone.memberId).execute(),
    );
    await run(owner, 'autos.update_work', { id: mine.id, memberId: gone.memberId, notes: 'Two coats' });
    const { history } = await get(id);
    expect(history.find((h: any) => h.id === w.id)).toMatchObject({ shop: 'Joe’s', contactId: null });
    expect(history.find((h: any) => h.id === mine.id)).toMatchObject({ notes: 'Two coats' });
  });
  it('needs something done, on a day that has come', async () => {
    const id = await car();
    await refused(run(owner, 'autos.log_work', { autoId: id, miles: 40_000 }), 400);
    await refused(run(owner, 'autos.log_work', { autoId: id, miles: 40_000, other: 'X', doneOn: on(1) }), 400);
    const w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, other: 'X' });
    await refused(run(owner, 'autos.update_work', { id: w.id, other: '' }), 400);
  });
});

describe('work that is corrected', () => {
  const log = (autoId: string, more: object = {}, who = owner) =>
    run(who, 'autos.log_work', { autoId, miles: 40_000, other: 'Work', ...more });
  const fix = (id: string, more: object, who = owner) => run(who, 'autos.update_work', { id, ...more });
  const reads = async (id: string) => (await get(id)).mileage?.read;
  it('takes a list alone, and leaves the shelf as it is for what didn’t change', async () => {
    const id = await car(),
      part = (await run(owner, 'autos.create_part', { autoId: id, kind: 'Filter', name: 'Acme' })).id,
      shelf = async () => (await get(id)).kinds[0].parts[0].onHand,
      w = await log(id, { parts: [{ partId: part, quantity: 3 }] });
    await run(owner, 'autos.update_part', { id: part, onHand: 5 });
    await fix(w.id, { parts: [{ partId: part, quantity: 3 }], notes: 'Fine' });
    expect(await shelf()).toBe(5);
    await fix(w.id, { parts: [{ partId: part, quantity: 4 }] });
    expect(await shelf()).toBe(4);
    await fix(w.id, { parts: [{ partId: part, quantity: 1 }] });
    expect(await shelf()).toBe(4);
    await fix(w.id, { parts: [] });
    expect(await shelf()).toBe(5);
    expect((await get(id)).history[0].parts).toEqual([]);
  });
  it('gives back only what it took', async () => {
    const id = await car(),
      part = (await run(owner, 'autos.create_part', { autoId: id, kind: 'Filter', name: 'Acme', onHand: 2 })).id,
      shelf = async () => (await get(id)).kinds[0].parts[0].onHand,
      w = await log(id, { parts: [{ partId: part, quantity: 3 }] });
    expect(await shelf()).toBe(0);
    await fix(w.id, { parts: [{ partId: part, quantity: 1 }] });
    expect(await shelf()).toBe(1);
    await run(owner, 'autos.delete_work', { id: w.id });
    expect(await shelf()).toBe(2);
  });
  it('never takes a mileage it didn’t bring', async () => {
    const id = await car({ miles: undefined });
    await run(owner, 'autos.set_mileage', { id, miles: 39_000, on: on(-10) });
    await run(owner, 'autos.set_mileage', { id, miles: 40_000 });
    const same = await log(id),
      later = await log(id, { miles: 40_010 });
    expect(await reads(id)).toBe(40_010);
    await fix(later.id, { doneOn: on(-5), miles: 39_500 });
    expect(await reads(id)).toBe(40_000);
    await run(owner, 'autos.delete_work', { id: later.id });
    await run(owner, 'autos.delete_work', { id: same.id });
    expect(await reads(id)).toBe(40_000);
    await log(id, { miles: 40_050 });
    const second = await log(id, { miles: 40_100 });
    await run(owner, 'autos.delete_work', { id: second.id });
    expect(await reads(id)).toBe(40_050);
  });
  it('is held to the work around it, but not to itself', async () => {
    const id = await car({ miles: undefined }),
      w = await log(id, { doneOn: on(-20), miles: 50_000 });
    await fix(w.id, { doneOn: on(-10), miles: 45_000 });
    await refused(log(id, { doneOn: on(-5), miles: 44_000 }), 400);
  });
});

describe('two people at once', () => {
  it('each replace the whole of a routine’s list, and rename and delete a car without a deadlock', async () => {
    const id = await car(),
      j = await routine(id),
      urls = ['a', 'b', 'c'].map((x) => `https://example.com/${x}`);
    await Promise.all(urls.map((url) => run(owner, 'autos.update_routine', { id: j, links: [{ url }] })));
    expect((await routineOf(id, j)).links).toHaveLength(1);
    await Promise.all(
      urls.map((_, n) => run(owner, 'autos.update_routine', { id: j, parts: [{ kind: 'Filter', quantity: n + 1 }] })),
    );
    const done = await Promise.allSettled([
      run(owner, 'autos.update', { id, name: 'New name' }),
      run(owner, 'autos.delete', { id }),
      run(owner, 'autos.set_mileage', { id, miles: 41_000 }),
    ]);
    for (const d of done) if (d.status === 'rejected') expect(d.reason).toMatchObject({ status: 404 });
  });
});

describe('sizes and specs', () => {
  it('are whatever the household writes, in its order, and keep their ids', async () => {
    const id = await car();
    const save = (cards: object[]) => saveSpecs(id, cards);
    await save([
      {
        name: 'Oil',
        lines: [
          { name: 'Type', value: '0W-20' },
          { name: 'Socket', value: '14 mm' },
        ],
      },
      { name: 'Tires', lines: [{ name: 'Front', value: '35 psi' }] },
    ]);
    const [oil, tires] = (await get(id)).specs;
    const j = await routine(id, { specs: [oil.lines[1].id] });
    // The socket moves to a new card, and the Oil card goes.
    await save([
      { id: tires.id, name: 'Wheels', lines: tires.lines },
      { name: 'Tools', lines: [{ ...oil.lines[1], name: 'Drain plug' }] },
    ]);
    const after = await get(id);
    expect(after.specs).toMatchObject([
      { id: tires.id, name: 'Wheels', lines: [{ id: tires.lines[0].id, value: '35 psi' }] },
      { name: 'Tools', lines: [{ id: oil.lines[1].id, name: 'Drain plug', value: '14 mm' }] },
    ]);
    expect((await routineOf(id, j)).specs).toEqual([oil.lines[1].id]);
    await refused(save([{ id: oil.id, name: 'Oil', lines: [] }]), 400);
    await refused(save([{ name: 'A', lines: [tires.lines[0], tires.lines[0]] }]), 400);
  });
  it('are never written over what someone else saved meanwhile', async () => {
    const id = await car(),
      { specsVersion: version } = await get(id);
    await saveSpecs(id, [{ name: 'Battery', lines: [{ name: 'Group', value: '35' }] }], adult);
    await refused(run(owner, 'autos.save_specs', { autoId: id, version, cards: [{ name: 'Oil', lines: [] }] }), 409);
    expect((await get(id)).specs).toMatchObject([{ name: 'Battery' }]);
  });
});

describe('parts', () => {
  it('of one kind stand in for each other, with one usual and many stores', async () => {
    const id = await car();
    const add = (name: string, more: object = {}) =>
      run(owner, 'autos.create_part', { autoId: id, kind: 'Oil filter', name, ...more });
    const a = await add('A', {
      stores: [
        { name: 'Walmart', url: 'https://www.walmart.com/ip/1', priceCents: 797 },
        { name: 'Amazon', url: 'https://www.amazon.com/dp/1' },
      ],
    });
    const b = await add('B', { onHand: 1 });
    await add('C', { isUsual: true });
    let [kind] = (await get(id)).kinds;
    expect(kind.parts.map((p: any) => [p.name, p.isUsual])).toEqual([
      ['C', true],
      ['A', false],
      ['B', false],
    ]);
    await run(owner, 'autos.update_part', { id: a.id, isUsual: true, partNo: '7' });
    [kind] = (await get(id)).kinds;
    expect(kind.parts[0]).toMatchObject({
      name: 'A',
      partNo: '7',
      stores: [
        { name: 'Walmart', priceCents: 797 },
        { name: 'Amazon', priceCents: null },
      ],
    });
    expect(kind.parts.filter((p: any) => p.isUsual)).toHaveLength(1);
    // Any one of the kind is enough for the routine: with none, the list says what to buy.
    await routine(id, { sinceMiles: 34_000, parts: [{ kind: 'Oil filter' }] });
    const listed = async () => (await run(owner, 'autos.list')).cars.find((c: any) => c.id === id).routines[0];
    expect((await listed()).toBuy).toEqual([]);
    await run(owner, 'autos.update_part', { id: b.id, onHand: 0 });
    expect((await listed()).toBuy).toMatchObject([{ kind: 'Oil filter', part: { name: 'A' } }]);
    await run(owner, 'autos.rename_part_kind', { id: kind.id, name: 'Filter' });
    await run(owner, 'autos.delete_part_kind', { id: kind.id });
    expect((await get(id)).kinds).toEqual([]);
  });
});

describe('routine maintenance as a task', () => {
  const year = { every: 12, unit: 'month' },
    openOf = async (autoId: string) =>
      await as(owner, () =>
        db()
          .selectFrom('tasks as t')
          .innerJoin('taskAutos as l', 'l.taskId', 't.id')
          .select(['t.id', 't.title', 't.dueOn', 't.startOn', 't.dueMiles', 't.repeatMiles', 't.completedAt'])
          .where('l.autoId', '=', autoId)
          .where('t.completedAt', 'is', null)
          .where('t.deletedAt', 'is', null)
          .orderBy('t.id')
          .execute(),
      ),
    history = async (autoId: string) => (await get(autoId)).history,
    tick = (id: string, who = owner) => run(who, 'tasks.complete', { id }),
    listed = async (more: object = {}, who = owner) =>
      run(who, 'tasks.list', { view: 'everyone', limit: 200, ...more });

  it('is one repeating task from the start, linked to its car, and in the way only when it is nearly due', async () => {
    const id = await car(),
      soon = await routine(id, { sinceMiles: 35_300 }),
      later = await routine(id, { name: 'Coolant', everyMiles: 50_000 }),
      ids = async (more: object = {}) => (await listed(more)).tasks.map((t: any) => t.routineId);
    expect(await openOf(id)).toMatchObject([
      { title: 'Change the oil', repeatMiles: 5000, dueMiles: 40_300, startOn: now },
      { title: 'Coolant', repeatMiles: 50_000, dueMiles: 90_000, startOn: null },
    ]);
    expect(await ids()).toContain(soon);
    expect(await ids()).not.toContain(later);
    expect((await listed()).later).toBeGreaterThan(0);
    expect(await ids({ later: true })).toContain(later);
    expect(await ids({ search: 'Coolant' })).toContain(later);
    expect(await ids({ linkedTo: { type: 'auto', id } })).toEqual(expect.arrayContaining([soon, later]));
    // Two cars can each want their oil changed, so the calendar says which.
    const dated = await routine(id, { name: 'Brake fluid', everyMiles: null, repeat: { every: 1, unit: 'month' } }),
      { dueOn } = await routineOf(id, dated),
      { items } = await run(owner, 'calendar.list', { from: now, to: on(40) });
    expect(dueOn).toBeTruthy();
    expect(items.map((x: any) => x.title)).toContain('Brake fluid · Wagon');
    await run(owner, 'autos.delete_routine', { id: dated });
    // The car's page has it once, as maintenance.
    expect((await get(id)).tasks).toEqual([]);
    const { taskId } = await routineOf(id, soon);
    expect(await run(owner, 'tasks.get', { id: taskId })).toMatchObject({
      routine: { id: soon, autoId: id, autoName: 'Wagon' },
      links: [{ type: 'auto', id }],
      nextDates: [],
    });
  });
  it('comes back when it is ticked, and the history has it, with a mileage that is only a guess', async () => {
    const id = await car({ miles: undefined });
    await run(owner, 'autos.set_mileage', { id, miles: 30_000, on: on(-50) });
    await run(owner, 'autos.set_mileage', { id, miles: 40_000, on: on(-10) });
    const r = await routine(id, { sinceMiles: 34_000 }),
      { taskId } = await routineOf(id, r),
      done = await tick(taskId);
    const [w] = await history(id);
    expect(done).toMatchObject({ work: { autoId: id, serviceId: w.id } });
    expect(w).toMatchObject({ doneOn: now, miles: 42_500, milesGuessed: true, routines: [{ id: r }] });
    // A guess is never taken for what the odometer said.
    expect((await get(id)).mileage).toMatchObject({ read: 40_000 });
    expect((await get(id)).readings.map((x: any) => x.miles)).toEqual([40_000, 30_000]);
    expect(await openOf(id)).toMatchObject([{ id: done.nextId, dueMiles: 47_500 }]);
    // Ticked again, nothing more is done.
    expect(await tick(taskId)).toEqual({ nextId: null, nextDueOn: null, work: null, house: null });
    expect(await history(id)).toHaveLength(1);
    // Whoever did it says what the odometer said, and the next turn counts from there.
    await run(owner, 'autos.update_work', { id: w.id, miles: 41_000 });
    expect((await history(id))[0]).toMatchObject({ miles: 41_000, milesGuessed: false });
    expect(await openOf(id)).toMatchObject([{ dueMiles: 46_000 }]);
  });
  it('knows its mileage when the car’s was read that day', async () => {
    const id = await car(),
      r = await routine(id);
    await tick((await routineOf(id, r)).taskId);
    expect((await history(id))[0]).toMatchObject({ miles: 40_000, milesGuessed: false });
  });
  it('opened again takes back its history, unless someone filled it in or did it again', async () => {
    const id = await car(),
      r = await routine(id, { sinceMiles: 34_000 }),
      { taskId } = await routineOf(id, r);
    await tick(taskId);
    await run(owner, 'tasks.reopen', { id: taskId });
    await run(owner, 'tasks.reopen', { id: taskId });
    expect(await history(id)).toEqual([]);
    expect(await openOf(id)).toMatchObject([{ id: taskId, dueMiles: 39_000 }]);
    const { work, nextId } = await tick(taskId);
    await run(owner, 'autos.update_work', { id: work.serviceId, costCents: 2500 });
    await refused(run(owner, 'tasks.reopen', { id: taskId }), 400);
    await run(owner, 'autos.update_work', { id: work.serviceId, costCents: null });
    // Someone corrected it, so it is theirs, though nothing they wrote is left in it.
    await refused(run(owner, 'tasks.reopen', { id: taskId }), 400);
    await tick(nextId);
    await refused(run(owner, 'tasks.reopen', { id: taskId }), 400);
    expect(await openOf(id)).toHaveLength(1);
  });
  it('may be ticked by someone who can only look at the car, or not even that', async () => {
    const id = await car(),
      r = await routine(id, { sinceMiles: 34_000, assigneeId: kid.memberId }),
      first = await tick((await routineOf(id, r)).taskId, teen);
    expect(first.work).toBeNull();
    const second = await tick(first.nextId, kid);
    expect(second.work).toBeNull();
    expect((await run(kid, 'tasks.get', { id: second.nextId })).routine).toBeNull();
    expect((await history(id)).map((h: any) => h.memberName).toSorted()).toEqual(['Kit', 'Tam']);
    expect(await openOf(id)).toMatchObject([{ id: second.nextId, dueMiles: 45_000 }]);
    // Its rule is the car's, and a kid can't reach that by deleting the task.
    await refused(run(teen, 'tasks.delete', { id: second.nextId }), 403);
    await refused(run(owner, 'tasks.update', { id: second.nextId, repeat: { every: 1, unit: 'day' } }), 400);
    await refused(run(owner, 'tasks.update', { id: second.nextId, dueOn: on(3) }), 400);
    await refused(run(owner, 'tasks.unlink', { id: second.nextId, to: { type: 'auto', id } }), 400);
    await run(owner, 'tasks.update', { id: second.nextId, title: 'Oil and filter', notes: 'Ramps are in the shed' });
    expect(await routineOf(id, r)).toMatchObject({ name: 'Oil and filter', notes: 'Ramps are in the shed' });
  });
  it('is left out for whoever can’t see its task', async () => {
    const id = await car(),
      r = await routine(id);
    await system(() =>
      db()
        .updateTable('roleAccess')
        .set({ level: 'own' })
        .where('role', '=', 'teen')
        .where('area', '=', 'tasks')
        .execute(),
    );
    expect((await get(id, teen)).routines).toEqual([]);
    await system(() =>
      db()
        .updateTable('roleAccess')
        .set({ level: 'all' })
        .where('role', '=', 'teen')
        .where('area', '=', 'tasks')
        .execute(),
    );
    expect((await get(id)).routines).toMatchObject([{ id: r }]);
  });
  it('is done when the work is logged, and open again when that is taken back', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 20_000, on: on(-400) });
    const r = await routine(id, { sinceMiles: 20_000 }),
      { taskId } = await routineOf(id, r);
    // History from long ago only moves what it counts from.
    expect(
      await run(owner, 'autos.log_work', { autoId: id, miles: 25_000, doneOn: on(-200), routineIds: [r] }),
    ).toMatchObject({ tasksDone: 0 });
    expect(await openOf(id)).toMatchObject([{ id: taskId, dueMiles: 30_000 }]);
    const w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, routineIds: [r] });
    expect(w).toMatchObject({ tasksDone: 1, next: [{ dueMiles: 45_000 }] });
    expect((await openOf(id)).map((t) => t.id)).not.toContain(taskId);
    // A correction that keeps it leaves its task done; one that drops it opens that again.
    await run(owner, 'autos.update_work', { id: w.id, routineIds: [r], notes: 'Easy' });
    expect((await openOf(id))[0]!.id).not.toBe(taskId);
    await run(owner, 'autos.update_work', { id: w.id, routineIds: [], other: 'Washed it' });
    expect(await openOf(id)).toMatchObject([{ id: taskId, dueMiles: 30_000 }]);
    await run(owner, 'autos.update_work', { id: w.id, routineIds: [r] });
    expect((await openOf(id))[0]!.id).not.toBe(taskId);
    await run(owner, 'autos.delete_work', { id: w.id });
    expect(await openOf(id)).toMatchObject([{ id: taskId, dueMiles: 30_000 }]);
  });
  it('once, is done for good, and another rule brings it back as another task', async () => {
    const id = await car(),
      r = await routine(id, { everyMiles: undefined, onceMiles: 50_000 }),
      { taskId } = await routineOf(id, r);
    expect(await tick(taskId)).toMatchObject({ nextId: null });
    expect(await routineOf(id, r)).toMatchObject({ state: 'done' });
    expect(await openOf(id)).toEqual([]);
    await run(owner, 'autos.update_routine', { id: r, onceMiles: 60_000 });
    const [again] = await openOf(id);
    expect(again).toMatchObject({ dueMiles: 60_000 });
    expect(again!.id).not.toBe(taskId);
    // Done again and its last task deleted, nothing of it is left to do or to show.
    await run(owner, 'tasks.delete', { id: taskId });
    await tick(again!.id);
    await run(owner, 'tasks.delete', { id: again!.id });
    expect((await get(id)).routines).toEqual([]);
    expect(await history(id)).toHaveLength(2);
  });
  it('by time has a day, which someone may move, until it comes round again', async () => {
    const id = await car(),
      r = await routine(id, { name: 'Wash', everyMiles: undefined, repeat: { every: 30, unit: 'day' } });
    const [t] = await openOf(id);
    expect(t).toMatchObject({ dueOn: on(30), dueMiles: null });
    await run(owner, 'tasks.update', { id: t!.id, dueOn: on(40) });
    expect(await routineOf(id, r)).toMatchObject({ dueOn: on(40) });
    await refused(run(owner, 'tasks.update', { id: t!.id, dueOn: null }), 400);
    // A new mileage and the nightly round leave the day that was chosen.
    await run(owner, 'autos.set_mileage', { id, miles: 40_000 });
    await dailyRound(owner.householdId);
    expect(await openOf(id)).toMatchObject([{ dueOn: on(40) }]);
    await tick(t!.id);
    expect(await openOf(id)).toMatchObject([{ dueOn: on(30) }]);
    // The one that is done is over: its date is nothing to do with the next.
    await refused(run(owner, 'tasks.update', { id: t!.id, dueOn: on(-20) }), 400);
    expect(await openOf(id)).toMatchObject([{ dueOn: on(30) }]);
    // By both, whichever comes first.
    const both = await routine(id, { name: 'Oil', sinceMiles: 39_000, repeat: year, sinceOn: on(-360) });
    expect(await routineOf(id, both)).toMatchObject({ dueMiles: 44_000, state: 'soon' });
  });
  it('keeps its rule, and the day someone chose, when its page is saved with the rule it had', async () => {
    const id = await car(),
      repeat = { unit: 'year', every: 1, day: 1 },
      r = await routine(id, { name: 'Wipers', everyMiles: undefined, repeat }),
      { taskId, dueOn } = await routineOf(id, r);
    await run(owner, 'tasks.update', { id: taskId, dueOn: on(100) });
    expect(await routineOf(id, r)).toMatchObject({ dueOn: on(100), repeat });
    await run(owner, 'autos.update_routine', { id: r, steps: 'Lift the arm', repeat });
    expect(await routineOf(id, r)).toMatchObject({ dueOn: on(100) });
    await run(owner, 'autos.update_routine', { id: r, sinceOn: on(-1) });
    expect((await routineOf(id, r)).dueOn).not.toBe(on(100));
    expect(dueOn).not.toBe(on(100));
  });
  it('of a car nobody gave a mileage is written down without one, and counts by miles from when it has one', async () => {
    const id = await car({ miles: undefined }),
      repeat = { every: 12, unit: 'month' },
      r = await routine(id, { name: 'Wipers', everyMiles: undefined, repeat });
    await tick((await routineOf(id, r)).taskId);
    expect((await history(id))[0]).toMatchObject({ miles: null, milesGuessed: true });
    await run(owner, 'autos.set_mileage', { id, miles: 60_000 });
    await run(owner, 'autos.update_routine', { id: r, everyMiles: 5000 });
    expect(await routineOf(id, r)).toMatchObject({ dueMiles: 65_000, state: 'ok' });
  });
  it('is never in a category that hides it, whichever of the two is changed', async () => {
    const id = await car(),
      r = await routine(id),
      { taskId } = await routineOf(id, r);
    const category = async (name: string, visibility = 'everyone') =>
      (await run(owner, 'categories.create', { name, visibility })).id;
    const [mine, ours] = [await category('Mine', 'owner'), await category('Ours')];
    const says = (p: Promise<unknown>) => expect(p).rejects.toThrow(/Everyone who can see a car or a house/);
    await says(run(owner, 'tasks.update', { id: taskId, categoryId: mine }));
    await run(owner, 'tasks.update', { id: taskId, categoryId: ours });
    await says(run(owner, 'categories.update', { id: ours, visibility: 'owner' }));
    await says(run(owner, 'categories.delete', { id: ours, moveTo: mine }));
    // One due once is at the task that was done. One that came round again has left this one behind.
    await run(owner, 'autos.update_routine', { id: r, everyMiles: null, onceMiles: 56_000 });
    await tick(taskId);
    await says(run(owner, 'categories.update', { id: ours, visibility: 'owner' }));
    await run(owner, 'autos.update_routine', { id: r, onceMiles: 57_000 });
    const next = (await routineOf(id, r)).taskId;
    expect(next).not.toBe(taskId);
    await run(owner, 'tasks.update', { id: next, categoryId: await category('Cars') });
    await run(owner, 'categories.update', { id: ours, visibility: 'owner' });
    expect((await get(id, adult)).routines).toMatchObject([{ id: r }]);
    // An ordinary task goes where its person likes.
    const { id: other } = await run(owner, 'tasks.create', { title: 'A surprise' });
    await run(owner, 'tasks.update', { id: other, categoryId: mine });
    // As does a turn long done, which no car shows.
    await run(owner, 'tasks.update', { id: taskId, categoryId: mine });
  });
  it('is refused a hidden category that is being hidden at that moment', async () => {
    const id = await car(),
      r = await routine(id),
      { taskId } = await routineOf(id, r);
    for (let n = 0; n < 8; n++) {
      const to = (await run(owner, 'categories.create', { name: `Race ${n}`, visibility: 'everyone' })).id;
      const both = await Promise.allSettled([
        run(owner, 'tasks.update', { id: taskId, categoryId: to }),
        run(owner, 'categories.update', { id: to, visibility: 'owner' }),
      ]);
      expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    }
    expect((await get(id, adult)).routines).toMatchObject([{ id: r }]);
  });
  it('keeps the day someone chose when what it counts from is mistaken for a while', async () => {
    const id = await car(),
      r = await routine(id, { name: 'Wash', everyMiles: undefined, repeat: { every: 30, unit: 'day' } }),
      { taskId } = await routineOf(id, r);
    await run(owner, 'tasks.update', { id: taskId, dueOn: on(45) });
    await run(owner, 'autos.update_routine', { id: r, sinceOn: on(-100) });
    expect(await openOf(id)).toMatchObject([{ dueOn: on(-70) }]);
    await run(owner, 'autos.update_routine', { id: r, sinceOn: now });
    expect(await openOf(id)).toMatchObject([{ dueOn: on(45) }]);
    await refused(run(owner, 'autos.update_routine', { id: r, sinceOn: '9999-12-31' }), 400);
  });
  it('goes when the task it is at is deleted, and never back to one long done', async () => {
    const id = await car(),
      r = await routine(id),
      first = (await routineOf(id, r)).taskId,
      { nextId } = await tick(first);
    await run(owner, 'autos.update_routine', { id: r, everyMiles: null, onceMiles: 56_000 });
    await tick(nextId);
    expect(await run(owner, 'tasks.get', { id: first })).toMatchObject({ currentTurn: false });
    expect(await run(owner, 'tasks.get', { id: nextId })).toMatchObject({ currentTurn: true });
    await run(owner, 'tasks.delete', { id: nextId });
    expect((await get(id)).routines).toEqual([]);
    expect(await openOf(id)).toEqual([]);
    await refused(run(owner, 'tasks.get', { id: nextId }), 404);
    expect(await run(owner, 'tasks.get', { id: first })).toMatchObject({ currentTurn: false, routineId: null });
  });
  it('stays as it was last set when a turn is opened again', async () => {
    const id = await car(),
      r = await routine(id),
      w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, routineIds: [r] }),
      set = { name: 'Oil and filter', notes: 'Ramps', everyMiles: 7500, assigneeId: adult.memberId };
    await run(owner, 'autos.update_routine', { id: r, ...set });
    await run(owner, 'autos.delete_work', { id: w.id });
    expect(await routineOf(id, r)).toMatchObject({ ...set, dueMiles: 47_500 });
    const { taskId } = await routineOf(id, r);
    await tick(taskId);
    await run(owner, 'autos.update_routine', { id: r, everyMiles: null, repeat: year });
    await run(teen, 'tasks.reopen', { id: taskId });
    expect(await routineOf(id, r)).toMatchObject({ everyMiles: null, repeat: year, taskId });
  });
  it('is found by its steps, done or not', async () => {
    const id = await car(),
      r = await routine(id, { everyMiles: undefined, onceMiles: 50_000, steps: 'Fetch the zebra paint' });
    const found = async () => (await run(adult, 'search.all', { search: 'zebra' })).map((x: any) => x.id);
    expect(await found()).toEqual([id]);
    await tick((await routineOf(id, r)).taskId);
    expect(await found()).toEqual([id]);
  });
  it('is not found by its steps by someone who can’t see it now, though they did it before', async () => {
    const id = await car(),
      r = await routine(id, { assigneeId: adult.memberId });
    await tick((await routineOf(id, r)).taskId);
    await run(owner, 'autos.update_routine', { id: r, assigneeId: owner.memberId, steps: 'Fetch the xylophone' });
    const found = () => run(adult, 'search.all', { search: 'xylophone' });
    const level = (to: 'all' | 'own') =>
      system(() =>
        db()
          .updateTable('roleAccess')
          .set({ level: to })
          .where('role', '=', 'adult')
          .where('area', '=', 'tasks')
          .execute(),
      );
    expect(await found()).toMatchObject([{ id }]);
    await level('own');
    expect(await found()).toEqual([]);
    await level('all');
  });
  it('deleted while its tasks are being changed leaves the done one an ordinary task', async () => {
    for (let n = 0; n < 8; n++) {
      const id = await car(),
        r = await routine(id, { everyMiles: undefined, repeat: { every: 1, unit: 'year', day: 1 } }),
        { taskId } = await routineOf(id, r),
        { nextId } = await tick(taskId);
      await Promise.allSettled([
        run(owner, 'autos.delete_routine', { id: r }),
        run(owner, 'tasks.update', { id: taskId, dueOn: on(400) }),
        run(owner, 'tasks.update', { id: nextId, title: 'Late' }),
      ]);
      expect(await run(owner, 'tasks.get', { id: taskId })).toMatchObject({ routineId: null, repeatRule: null });
      await refused(run(owner, 'tasks.get', { id: nextId }), 404);
    }
  });
  it('forgets a day chosen under a rule that has changed since', async () => {
    const id = await car(),
      r = await routine(id, { everyMiles: undefined, repeat: { every: 30, unit: 'day' } }),
      { taskId } = await routineOf(id, r);
    await run(owner, 'tasks.update', { id: taskId, dueOn: on(45) });
    await tick(taskId);
    await run(owner, 'autos.update_routine', { id: r, repeat: { every: 100, unit: 'day' } });
    await run(owner, 'tasks.reopen', { id: taskId });
    expect(await openOf(id)).toMatchObject([{ id: taskId, dueOn: on(100) }]);
  });
  it('deleted while its last turn is opened again leaves what was done in the history', async () => {
    for (let n = 0; n < 8; n++) {
      const id = await car(),
        r = await routine(id),
        { taskId } = await routineOf(id, r);
      await tick(taskId);
      const [gone] = await Promise.allSettled([
        run(owner, 'autos.delete_routine', { id: r }),
        run(owner, 'tasks.reopen', { id: taskId }),
      ]);
      expect(gone.status).toBe('fulfilled');
      const t = await run(owner, 'tasks.get', { id: taskId }).catch(() => null);
      // Opened first, it was taken back and then deleted. Deleted first, it is an ordinary task with its history.
      if (t) expect(await history(id)).toHaveLength(1);
      else expect(await history(id)).toHaveLength(0);
    }
  });
  it('isn’t finished by an agent that may not change tasks', async () => {
    const id = await car(),
      r = await routine(id),
      agent = await agentFor(owner, ['autos:write', 'tasks:read']);
    await refused(run(agent, 'autos.log_work', { autoId: id, miles: 40_000, routineIds: [r] }), 403);
    await run(agent, 'autos.log_work', { autoId: id, miles: 40_000, other: 'Washed it' });
    // Told at once, not once its person has approved it.
    await refused(run(agent, 'autos.delete_routine', { id: r }), 403);
    await refused(run(agent, 'autos.delete', { id }), 403);
    await refused(run(agent, 'autos.update_routine', { id: r, name: 'X', links: [] }), 403);
    const { id: work } = await run(agent, 'autos.log_work', { autoId: id, miles: 40_000, other: 'Vacuumed' });
    await run(agent, 'autos.update_work', { id: work, routineIds: [], notes: 'Twice' });
    await refused(run(agent, 'autos.update_work', { id: work, routineIds: [r] }), 403);
    const { id: done } = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, routineIds: [r] });
    await run(agent, 'autos.update_work', { id: done, routineIds: [r], notes: 'As it was' });
    await refused(run(agent, 'autos.update_work', { id: done, routineIds: [], other: 'X' }), 403);
    await refused(run(agent, 'autos.delete_work', { id: done }), 403);
    expect(await openOf(id)).toHaveLength(1);
    // What the work covers can change while the agent waits for the car.
    for (let n = 0; n < 6; n++) {
      const { id: w } = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, other: 'Waxed' });
      await Promise.allSettled([
        run(owner, 'autos.update_work', { id: w, routineIds: [r] }),
        run(agent, 'autos.update_work', { id: w, routineIds: [], notes: 'Late' }),
      ]);
      expect((await history(id)).find((h: any) => h.id === w).routines).toMatchObject([{ id: r }]);
    }
  });
  it('that is passed keeps the day it was first late, whatever the nightly round does', async () => {
    const id = await car(),
      r = await routine(id);
    await run(owner, 'autos.set_mileage', { id, miles: 45_500 });
    await system(() =>
      db()
        .updateTable('tasks')
        .set({ dueOn: on(-4), startOn: on(-9) })
        .where('routineId', '=', r)
        .execute(),
    );
    await dailyRound(owner.householdId);
    expect(await openOf(id)).toMatchObject([{ dueOn: on(-4), startOn: on(-9), dueMiles: 45_000 }]);
  });
  it('stays a task of its car in a project, and out of the project’s copy', async () => {
    const id = await car(),
      r = await routine(id, { name: 'Bleed the brakes' }),
      { taskId } = await routineOf(id, r),
      project = (await run(owner, 'projects.create', { name: 'Spring repairs' })).id,
      other = await run(owner, 'tasks.create', { title: 'Order the pads' });
    for (const t of [taskId, other.id]) await run(owner, 'tasks.link', { id: t, to: { type: 'project', id: project } });
    await refused(run(owner, 'tasks.make_work_item', { id: taskId, projectId: project }), 400);
    const copy = (await run(owner, 'projects.copy', { id: project, name: 'Fall repairs', startedOn: now })).id;
    expect((await run(owner, 'projects.get', { id: copy })).tasks.map((t: any) => t.title)).toEqual(['Order the pads']);
    expect(await openOf(id)).toHaveLength(1);
    expect(await run(owner, 'search.all', { search: 'Bleed the' })).toContainEqual(
      expect.objectContaining({ id: taskId, title: 'Bleed the brakes · Wagon' }),
    );
  });
  it('goes with its task or its car, and what was done stays', async () => {
    const id = await car(),
      r = await routine(id),
      other = await routine(id, { name: 'Wipers' }),
      { nextId } = await tick((await routineOf(id, r)).taskId);
    await run(owner, 'tasks.delete', { id: nextId });
    expect((await get(id)).routines.map((x: any) => x.id)).toEqual([other]);
    expect((await get(id)).tasks).toMatchObject([{ title: 'Change the oil' }]);
    // What was done is an ordinary task now, with nothing left of the car's miles.
    const [done] = (await get(id)).tasks;
    await run(owner, 'tasks.reopen', { id: done.id });
    await run(owner, 'tasks.update', { id: done.id, dueOn: on(5) });
    expect(await run(owner, 'tasks.get', { id: done.id })).toMatchObject({
      dueOn: on(5),
      dueMiles: null,
      repeatMiles: null,
      repeatRule: null,
    });
    await run(owner, 'tasks.complete', { id: done.id });
    expect(await history(id)).toMatchObject([{ routines: [{ id: null, name: 'Change the oil' }] }]);
    await run(owner, 'autos.delete', { id });
    expect(await openOf(id)).toEqual([]);
  });
  it('is one open task, though two tick it at once', async () => {
    const id = await car(),
      r = await routine(id, { sinceMiles: 34_000 }),
      { taskId } = await routineOf(id, r);
    await Promise.all([
      tick(taskId),
      tick(taskId, adult),
      run(owner, 'autos.log_work', { autoId: id, miles: 40_000, routineIds: [r] }),
      run(owner, 'autos.set_mileage', { id, miles: 40_000 }),
    ]);
    expect(await openOf(id)).toHaveLength(1);
  });
  it('needs a person who may add tasks', async () => {
    const id = await car();
    await refused(
      run(await agentFor(owner, ['autos:write']), 'autos.create_routine', { autoId: id, name: 'X', everyMiles: 9 }),
      403,
    );
  });
});

describe('a car’s projects', () => {
  it('are linked from either side, and show on both', async () => {
    const id = await car({ name: 'Projected' }),
      project = (await run(owner, 'projects.create', { name: 'Rebuild the engine' })).id,
      to = { type: 'auto', id };
    await run(owner, 'projects.link', { id: project, to });
    await run(owner, 'projects.link', { id: project, to });
    expect((await get(id)).projects).toMatchObject([{ id: project, name: 'Rebuild the engine' }]);
    expect((await run(owner, 'projects.get', { id: project })).autos).toEqual([{ id, name: 'Projected' }]);
    const inList = (await run(owner, 'projects.list', { status: 'all' })).find((p: any) => p.id === project);
    expect(inList.links).toContainEqual({ type: 'auto', id, name: 'Projected' });
    await run(owner, 'projects.unlink', { id: project, to });
    expect((await get(id)).projects).toEqual([]);
    await run(owner, 'projects.link', { id: project, to });
    const second = (await run(owner, 'projects.create', { name: 'New tires', links: [to] })).id;
    expect((await run(owner, 'projects.get', { id: second })).autos).toMatchObject([{ id }]);
    await run(owner, 'autos.delete', { id });
    expect((await run(owner, 'projects.get', { id: project })).autos).toEqual([]);
  });
});

describe('its files', () => {
  it('are in Documents, in the car’s folder, and show on the routine or the work they were added to', async () => {
    const id = await car({ name: 'Filed' }),
      j = await routine(id),
      w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, routineIds: [j] });
    await file('Manual', { type: 'auto', id });
    const how = await file('How to', { type: 'routine', id: j });
    await file('Invoice', { type: 'auto_service', id: w.id });
    const of = (type: string, x: string) => run(owner, 'documents.of_item', { for: { type, id: x } });
    expect(names(await of('auto', id))).toEqual(['How to', 'Invoice', 'Manual']);
    expect(names(await of('routine', j))).toEqual(['How to']);
    expect(names(await of('auto_service', w.id))).toEqual(['Invoice']);
    const c = await get(id);
    expect(c).toMatchObject({ folder: { name: 'Filed' }, routines: [{ files: 1 }], history: [{ files: 1 }] });
    const folder = await run(owner, 'documents.folder', { id: c.folder.id });
    expect(folder.path.map((p: any) => p.name)).toEqual(['Autos']);
    expect(folder.files.find((f: any) => f.id === how.id).links).toEqual([
      { type: 'routine', id: j, name: 'Filed · Change the oil', autoId: id },
    ]);
    // Taken off the routine it stays in the folder; put on again, and the routine deleted, it still does.
    await run(owner, 'documents.unlink', { id: how.id, from: { type: 'routine', id: j } });
    expect(names(await of('routine', j))).toEqual([]);
    await run(owner, 'documents.link', { id: how.id, to: { type: 'routine', id: j } });
    await run(owner, 'autos.delete_routine', { id: j });
    expect(names(await of('auto', id))).toEqual(['How to', 'Invoice', 'Manual']);
    await run(owner, 'autos.update', { id, name: 'Renamed' });
    expect((await get(id)).folder.name).toBe('Renamed');
  });
  it('are never an ID scan’s', async () => {
    const id = await car(),
      file = await prepareUpload(owner, Buffer.from('%PDF-1.4'));
    await expect(
      as(owner, () =>
        addDocument(
          owner,
          {
            name: 'scan.pdf',
            kind: 'id',
            identityDocumentId: id,
            for: { type: 'auto', id },
          },
          file,
        ),
      ),
    ).rejects.toThrow('An ID scan stays with its ID.');
  });
  it('are nobody’s who can’t see the car', async () => {
    const id = await car(),
      j = await routine(id);
    await file('Hidden', { type: 'routine', id: j });
    await run(owner, 'settings.set_access', { role: 'kid', area: 'documents', level: 'all' }).catch(() => undefined);
    await system(() =>
      db()
        .updateTable('roleAccess')
        .set({ level: 'all' })
        .where('role', '=', 'kid')
        .where('area', '=', 'documents')
        .execute(),
    );
    const all = await as(kid, () => db().selectFrom('documents').select('name').execute());
    expect(all.map((d) => d.name)).not.toContain('Hidden');
    expect(await as(kid, () => db().selectFrom('documentLinks').select('id').execute())).toEqual([]);
    await system(() =>
      db()
        .updateTable('roleAccess')
        .set({ level: 'none' })
        .where('role', '=', 'kid')
        .where('area', '=', 'documents')
        .execute(),
    );
  });
  it('go with the car when asked, but for those another item shows', async () => {
    const id = await car(),
      j = await routine(id),
      bought = (await run(owner, 'purchases.create', { item: 'Wagon' })).id;
    const gone = await file('Gone', { type: 'routine', id: j }),
      shared = await file('Shared', { type: 'auto', id });
    await run(owner, 'documents.link', { id: shared.id, to: { type: 'purchase', id: bought } });
    await run(owner, 'autos.delete', { id, files: 'delete' });
    const left = await as(owner, () =>
      db()
        .selectFrom('documents')
        .select('id')
        .where('deletedAt', 'is', null)
        .where('id', 'in', [gone.id, shared.id])
        .execute(),
    );
    expect(left.map((d) => d.id)).toEqual([shared.id]);
    await refused(get(id), 404);
    await refused(run(owner, 'autos.update_routine', { id: j, name: 'X' }), 404);
    await system(() =>
      db()
        .updateTable('autos')
        .set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) })
        .where('id', '=', id)
        .execute(),
    );
    await retention(owner.householdId);
    expect(await as(owner, () => db().selectFrom('routines').select('id').where('id', '=', j).execute())).toEqual([]);
  });
});

describe('a person’s agent', () => {
  it('logs work, asks before it drops something from a list, and never chooses where mileage comes from', async () => {
    const agent = await agentFor(owner),
      id = await car(),
      j = await routine(id, { links: [{ url: 'https://a.test/' }] });
    await run(agent, 'autos.log_work', { autoId: id, miles: 40_010, routineIds: [j] });
    await run(agent, 'autos.update_routine', {
      id: j,
      links: [{ url: 'https://a.test/' }, { url: 'https://b.test/' }],
    });
    const asked = await run(agent, 'autos.update_routine', { id: j, links: [] });
    expect(asked.status).toBe('pending_approval');
    expect((await routineOf(id, j)).links).toHaveLength(2);
    await decideApproval(owner, asked.approvalId, true);
    expect((await routineOf(id, j)).links).toEqual([]);
    await saveSpecs(id, [{ name: 'Oil', lines: [{ name: 'Type' }] }]);
    expect((await saveSpecs(id, [], agent)).status).toBe('pending_approval');
    // Two links to one page are still two.
    const url = 'https://example.com/a',
      twice = await routine(id, {
        links: [
          { url, title: 'Part one' },
          { url, title: 'Part two' },
        ],
      });
    expect((await run(agent, 'autos.update_routine', { id: twice, links: [{ url }] })).status).toBe('pending_approval');
    await refused(run(agent, 'autos.update', { id, haEntity: 'sensor.x' }), 403);
    await refused(run(await agentFor(owner, ['tasks:write']), 'autos.list'), 403);
    const reader = await agentFor(owner, ['autos:read']);
    expect((await get(id, reader)).name).toBe('Wagon');
    await refused(run(reader, 'autos.set_mileage', { id, miles: 50_000 }), 403);
  });
});

describe('Home Assistant', () => {
  const TOKEN = 'abc.DEF-123';
  type State = { entity_id: string; state: string; attributes?: object };
  let states: State[] = [],
    calls: { url: string; init: RequestInit }[] = [],
    answer: (() => Response) | null = null;
  const odometer = (state: string, unit = 'mi', entity_id = 'sensor.wagon_odometer'): State => ({
    entity_id,
    state,
    attributes: { unit_of_measurement: unit, friendly_name: 'Wagon odometer' },
  });
  beforeAll(() =>
    setHomeAssistantFetch(async (url, init) => {
      calls.push({ url: String(url), init: init! });
      if (answer) return answer();
      const path = new URL(String(url)).pathname.replace('/api/states', '');
      if (!path) return Response.json(states);
      const one = states.find((s) => `/${s.entity_id}` === path);
      return one ? Response.json(one) : new Response('no', { status: 404 });
    }),
  );
  afterEach(() => {
    calls = [];
    answer = null;
  });
  const connected = async (state: State, more: object = {}) => {
    states = [state];
    await save(owner, { url: 'http://ha.test:8123/', token: TOKEN });
    const id = await car(more);
    await run(owner, 'autos.update', { id, haEntity: 'sensor.wagon_odometer' });
    return id;
  };

  it('is refused until it is set up, and kept only once it answers', async () => {
    const id = await car();
    await refused(run(owner, 'autos.update', { id, haEntity: 'sensor.x' }), 400);
    await refused(odometers(owner), 409);
    for (const url of ['ftp://ha.test', 'http://me:pw@ha.test', 'ha.test'])
      await refused(save(owner, { url, token: TOKEN }), 400);
    answer = () => new Response('secret detail', { status: 401 });
    await expect(save(owner, { url: 'http://ha.test:8123', token: TOKEN })).rejects.toThrow(/refused the access token/);
    expect((await status(owner.householdId)).url).toBeNull();
  });
  it('gives the token only to the address it was for, never back, and only ever reads', async () => {
    states = [
      odometer('40000'),
      { entity_id: 'sensor.walk', state: '2', attributes: { unit_of_measurement: 'mi' } },
      { entity_id: 'light.kitchen', state: 'on' },
    ];
    expect(await save(owner, { url: 'http://ha.test:8123/', token: TOKEN })).toEqual({ found: 1 });
    expect(JSON.stringify(await status(owner.householdId))).not.toContain(TOKEN);
    const { value } = await system(() =>
      db().selectFrom('systemSettings').select('value').where('key', '=', 'home_assistant').executeTakeFirstOrThrow(),
    );
    expect(JSON.stringify(value)).not.toContain('ha.test');
    await save(owner, { url: 'http://ha.test:8123' });
    await refused(save(owner, { url: 'http://other.test:8123' }), 400);
    expect(calls.every((c) => c.url.startsWith('http://ha.test:8123/api/states'))).toBe(true);
    for (const { init } of calls) {
      expect(init.method ?? 'GET').toBe('GET');
      expect(init.redirect).toBe('error');
      expect((init.headers as Record<string, string>)['authorization']).toBe(`Bearer ${TOKEN}`);
    }
    expect(await odometers(adult)).toEqual([
      { entity: 'sensor.wagon_odometer', name: 'Wagon odometer', miles: 40_000 },
    ]);
    await refused(odometers(teen), 403);
  });
  it('reads a car’s mileage, in miles whatever it is kept in', async () => {
    const id = await connected(odometer('40123.9'));
    expect(await readNow(owner, id)).toEqual({ problem: null });
    expect(await get(id)).toMatchObject({
      mileage: { miles: 40_123, estimated: false },
      readings: [{ source: 'home_assistant' }],
    });
    states = [odometer('64600', 'km')];
    await readNow(owner, id);
    expect((await get(id)).mileage.miles).toBe(40_140);
    // Too far to be right, until someone says it is. Then it is read on from there, that same day.
    states = [odometer('60000')];
    expect((await readNow(owner, id)).problem).toMatch(/type it in once/);
    await run(owner, 'autos.set_mileage', { id, miles: 60_000 });
    for (const miles of [60_000, 60_010, 60_020]) {
      states = [odometer(String(miles))];
      expect(await readNow(owner, id)).toEqual({ problem: null });
      expect((await get(id)).mileage.miles).toBe(miles);
    }
    states = [odometer('0')];
    const fresh = await car({ miles: undefined });
    await run(owner, 'autos.update', { id: fresh, haEntity: 'sensor.wagon_odometer' });
    expect((await readNow(owner, fresh)).problem).toContain('0 mi');
    expect((await get(fresh)).mileage).toBeNull();
    await refused(readNow(teen, id), 403);
    await refused(readNow(owner, await car()), 404);
  });
  it.each([
    ['unavailable', 'mi', /can’t say right now/],
    ['39000', 'mi', /less than the 40,000 mi/],
    ['1677721', 'mi', /too far from the last/],
    ['40100', 'kWh', /isn’t a distance/],
    ['-5', 'mi', /can’t say right now/],
  ])('leaves out %s %s, and says why', async (state, unit, why) => {
    const id = await connected(odometer(state, unit));
    expect((await readNow(owner, id)).problem).toMatch(why);
    expect((await get(id)).mileage.miles).toBe(40_000);
  });
  it('says what is wrong without repeating what was answered', async () => {
    const id = await connected(odometer('40000'));
    for (const [a, why] of [
      [() => new Response('<html>secret</html>'), /not as Home Assistant does/],
      [() => new Response('secret', { status: 500 }), /had a problem \(500\)/],
      [() => new Response('secret', { status: 404 }), /nothing by that name/],
      [
        () => {
          throw new Error('secret');
        },
        /didn’t answer/,
      ],
    ] as const) {
      answer = a;
      const { problem } = await readNow(owner, id);
      expect(problem).toMatch(why);
      expect(problem).not.toContain('secret');
    }
  });
  it('is asked every three hours, and each hour after a problem', async () => {
    const id = await connected(odometer('40001'));
    // Any other cars of these tests are read in the first round.
    await readDue(owner.householdId);
    const asked = async () => {
      calls = [];
      await readDue(owner.householdId);
      return calls.length;
    };
    const checked = (minutes: number, haProblem: string | null) =>
      system(async () => {
        await db().updateTable('autos').set({ haCheckedAt: new Date() }).where('haEntity', 'is not', null).execute();
        await db()
          .updateTable('autos')
          .set({ haCheckedAt: new Date(Date.now() - minutes * 60_000), haProblem })
          .where('id', '=', id)
          .execute();
      });
    await checked(170, null);
    expect(await asked()).toBe(0);
    await checked(181, null);
    expect(await asked()).toBe(1);
    await checked(50, 'x');
    expect(await asked()).toBe(0);
    await checked(61, 'x');
    expect(await asked()).toBe(1);
    expect((await get(id)).haProblem).toBeNull();
  });
  it('removed leaves the mileage, to be typed in from then on', async () => {
    const id = await connected(odometer('40500'));
    await readNow(owner, id);
    await remove(owner);
    expect(await get(id)).toMatchObject({ haEntity: null, mileage: { miles: 40_500 } });
    expect((await status(owner.householdId)).cars).toEqual([]);
  });
});

import { addDays } from '@lp/shared';
import sharp from 'sharp';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { loadPhoto } from '../services/files.ts';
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
const job = async (autoId: string, more: object = {}): Promise<string> =>
  (await run(owner, 'autos.create_job', { autoId, name: 'Change the oil', everyMiles: 5000, ...more })).id;
const get = (id: string, who = owner) => run(who, 'autos.get', { id });
const saveSpecs = async (autoId: string, cards: object[], who = owner) =>
  run(who, 'autos.save_specs', { autoId, version: (await get(autoId)).specsVersion, cards });
const jobOf = async (autoId: string, id: string) => (await get(autoId)).jobs.find((j: { id: string }) => j.id === id);
const file = (name: string, of: object, who = owner) =>
  run(who, 'documents.upload', { name, contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'), for: of });
const names = (r: { files: { name: string }[] }) => r.files.map((f) => f.name).toSorted();
const tasksOf = async (autoId: string) => (await get(autoId)).tasks;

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
      j = await job(id);
    await run(adult, 'autos.update', { id, name: 'Green wagon' });
    expect(await get(id, teen)).toMatchObject({ name: 'Green wagon', mileage: { miles: 40_000 }, jobs: [{ id: j }] });
    for (const [name, input] of [
      ['autos.create', { name: 'X' }],
      ['autos.update', { id, name: 'X' }],
      ['autos.set_mileage', { id, miles: 41_000 }],
      ['autos.create_job', { autoId: id, name: 'X', everyMiles: 1 }],
      ['autos.log_work', { autoId: id, miles: 40_000, jobIds: [j] }],
      ['autos.save_specs', { autoId: id, version: '', cards: [] }],
      ['autos.delete', { id }],
    ] as const)
      await refused(run(teen, name, input), 403);
    await refused(run(kid, 'autos.list'), 403);
    // The policies say the same, whatever the code does.
    for (const t of ['autos', 'autoJobs', 'autoReadings'] as const) {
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
      { id: j } = await run(owner, 'autos.create_job', { autoId: id, name: 'Wipers', everyMonths: 12 });
    await refused(run(owner, 'autos.update_job', { id: j, everyMiles: 5000 }), 400);
    await run(owner, 'autos.set_mileage', { id, miles: 60_000 });
    await run(owner, 'autos.update_job', { id: j, everyMiles: 5000 });
    expect(await jobOf(id, j)).toMatchObject({ dueMiles: 65_000, state: 'ok' });
  });
  it('can still be changed once its purchase, or who its tasks are for, has gone', async () => {
    const purchaseId = (await run(owner, 'purchases.create', { item: 'The wagon' })).id,
      gone = await addMember(owner, 'Jo', 'adult'),
      stale = { purchaseId, remindMemberId: gone.memberId },
      id = await car(stale);
    await run(owner, 'purchases.delete', { id: purchaseId });
    await system(() =>
      db().updateTable('members').set({ deletedAt: new Date() }).where('id', '=', gone.memberId).execute(),
    );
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

describe('a job', () => {
  it('is due by miles or months, or once, and never both', async () => {
    const id = await car();
    await refused(run(owner, 'autos.create_job', { autoId: id, name: 'X' }), 400);
    await refused(run(owner, 'autos.create_job', { autoId: id, name: 'X', everyMiles: 5, onceMiles: 5 }), 400);
    const j = await job(id, { onceMiles: 50_000, everyMiles: undefined });
    await refused(run(owner, 'autos.update_job', { id: j, everyMiles: 5000 }), 400);
    await run(owner, 'autos.update_job', { id: j, everyMiles: 5000, onceMiles: null });
    expect(await jobOf(id, j)).toMatchObject({ dueMiles: 45_000, state: 'ok' });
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
    const j = await job(id, {
      steps: 'Warm it up\nDrain it',
      links: [{ title: 'How to', url: 'https://www.youtube.com/watch?v=abc' }],
      parts: [{ kind: 'Oil filter' }, { kind: 'Quart of oil', quantity: 5 }],
      specs: [line.id],
    });
    expect(await jobOf(id, j)).toMatchObject({
      links: [{ title: 'How to', url: 'https://www.youtube.com/watch?v=abc' }],
      needs: [
        { kind: 'Oil filter', quantity: 1, onHand: 0 },
        { kind: 'Quart of oil', quantity: 5 },
      ],
      specs: [line.id],
    });
    for (const url of ['javascript:alert(1)', 'data:text/html,x', '/tasks', 'not a link'])
      await refused(run(owner, 'autos.update_job', { id: j, links: [{ url }] }), 400);
    // A name already there is that kind, however it is typed.
    await run(owner, 'autos.update_job', { id: j, parts: [{ kind: 'oil FILTER' }] });
    expect((await get(id)).kinds.map((k: { name: string }) => k.name)).toEqual(['Oil filter', 'Quart of oil']);
  });
  it('by miles needs a mileage to count from', async () => {
    const id = await car({ miles: undefined });
    await refused(run(owner, 'autos.create_job', { autoId: id, name: 'Oil', everyMiles: 5000 }), 400);
    await run(owner, 'autos.create_job', { autoId: id, name: 'Oil', everyMiles: 5000, sinceMiles: 60_000 });
    await run(owner, 'autos.create_job', { autoId: id, name: 'Wash', everyMonths: 1 });
  });
  it('can’t use another car’s sizes', async () => {
    const [a, b] = [await car(), await car()];
    await saveSpecs(a, [{ name: 'Oil', lines: [{ name: 'Type' }] }]);
    const line = (await get(a)).specs[0].lines[0].id;
    await refused(run(owner, 'autos.create_job', { autoId: b, name: 'X', everyMiles: 1, specs: [line] }), 400);
  });
});

describe('work that was done', () => {
  it('starts its jobs over, and takes its parts off the shelf', async () => {
    const id = await car(),
      j = await job(id, { sinceMiles: 34_000 }),
      part = (await run(owner, 'autos.create_part', { autoId: id, kind: 'Oil filter', name: 'Acme', onHand: 2 })).id;
    expect(await jobOf(id, j)).toMatchObject({ state: 'late', milesLeft: -1000 });
    const w = await run(owner, 'autos.log_work', {
      autoId: id,
      miles: 40_050,
      jobIds: [j],
      parts: [{ partId: part, quantity: 3 }],
      costCents: 2797,
    });
    expect(w.next).toEqual([{ id: j, name: 'Change the oil', dueMiles: 45_050, dueOn: null }]);
    let c = await get(id);
    expect(c.mileage.miles).toBe(40_050);
    expect(c.kinds[0].parts[0].onHand).toBe(0);
    expect(c.history).toMatchObject([
      { memberName: 'Olive', costCents: 2797, jobs: [{ id: j }], parts: [{ id: part, name: 'Acme', quantity: 3 }] },
    ]);
    // One fewer used: what comes back is counted from what was there.
    await run(owner, 'autos.update_work', { id: w.id, parts: [{ partId: part, quantity: 1 }], miles: 40_010 });
    c = await get(id);
    expect(c.kinds[0].parts[0].onHand).toBe(1);
    expect(c.mileage.miles).toBe(40_010);
    // The history says what was done after the job and the part are gone.
    await run(owner, 'autos.delete_part', { id: part });
    await run(owner, 'autos.delete_job', { id: j });
    expect((await get(id)).history[0]).toMatchObject({
      jobs: [{ id: null, name: 'Change the oil' }],
      parts: [{ id: null, name: 'Acme' }],
    });
  });
  it('taken back puts everything as it was', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 39_000, on: on(-20) });
    const j = await job(id, { sinceMiles: 38_000 }),
      part = (await run(owner, 'autos.create_part', { autoId: id, kind: 'Filter', name: 'Acme', onHand: 1 })).id;
    const w = await run(owner, 'autos.log_work', {
      autoId: id,
      miles: 39_500,
      doneOn: on(-10),
      jobIds: [j],
      parts: [{ partId: part }],
    });
    await run(owner, 'autos.delete_work', { id: w.id });
    const c = await get(id);
    expect(c.history).toEqual([]);
    expect(c.readings.map((r: { miles: number }) => r.miles)).toEqual([40_000, 39_000]);
    expect(c.kinds[0].parts[0].onHand).toBe(1);
    expect(c.jobs[0].dueMiles).toBe(43_000);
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
  it('each replace the whole of a job’s list, and rename and delete a car without a deadlock', async () => {
    const id = await car(),
      j = await job(id),
      urls = ['a', 'b', 'c'].map((x) => `https://example.com/${x}`);
    await Promise.all(urls.map((url) => run(owner, 'autos.update_job', { id: j, links: [{ url }] })));
    expect((await jobOf(id, j)).links).toHaveLength(1);
    await Promise.all(
      urls.map((_, n) => run(owner, 'autos.update_job', { id: j, parts: [{ kind: 'Filter', quantity: n + 1 }] })),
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
    const j = await job(id, { specs: [oil.lines[1].id] });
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
    expect((await jobOf(id, j)).specs).toEqual([oil.lines[1].id]);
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
    // Any one of the kind is enough for the job: with none, the list says what to buy.
    await job(id, { sinceMiles: 34_000, parts: [{ kind: 'Oil filter' }] });
    const listed = async () => (await run(owner, 'autos.list')).cars.find((c: any) => c.id === id).jobs[0];
    expect((await listed()).toBuy).toEqual([]);
    await run(owner, 'autos.update_part', { id: b.id, onHand: 0 });
    expect((await listed()).toBuy).toMatchObject([{ kind: 'Oil filter', part: { name: 'A' } }]);
    await run(owner, 'autos.rename_part_kind', { id: kind.id, name: 'Filter' });
    await run(owner, 'autos.delete_part_kind', { id: kind.id });
    expect((await get(id)).kinds).toEqual([]);
  });
});

describe('the tasks jobs add', () => {
  const round = () => dailyRound(owner.householdId);
  it('are ordinary tasks, one for each turn, ticked when the work is logged', async () => {
    const id = await car({ remindMemberId: adult.memberId }),
      j = await job(id, { sinceMiles: 35_300 });
    await job(id, { name: 'Later', everyMiles: 50_000 });
    await round();
    await round();
    const [t, ...rest] = await tasksOf(id);
    expect(rest).toEqual([]);
    expect(t).toMatchObject({ title: 'Wagon: Change the oil', assigneeName: 'Ash', links: [{ type: 'auto', id }] });
    expect(await run(owner, 'autos.log_work', { autoId: id, miles: 40_100, jobIds: [j] })).toMatchObject({
      tasksDone: 1,
    });
    expect((await tasksOf(id))[0].completedAt).toBeTruthy();
    // Its next turn has a task of its own.
    await run(owner, 'autos.set_mileage', { id, miles: 45_000 });
    await round();
    expect((await tasksOf(id)).filter((x: any) => !x.completedAt)).toHaveLength(1);
  });
  it('say which job to log when ticked, to whoever may log it', async () => {
    const id = await car(),
      j = await job(id, { sinceMiles: 30_000 });
    await round();
    const [t] = await tasksOf(id);
    expect((await run(teen, 'tasks.complete', { id: t.id })).autoJob).toBeNull();
    await run(owner, 'tasks.reopen', { id: t.id });
    expect((await run(owner, 'tasks.complete', { id: t.id })).autoJob).toEqual({ autoId: id, jobId: j });
    // Ticked and not logged, it isn't asked for again.
    await round();
    expect(await tasksOf(id)).toHaveLength(1);
  });
  it('come back when the work is taken back, and stay for history written down later', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 20_000, on: on(-400) });
    const j = await job(id, { sinceMiles: 20_000 });
    await round();
    expect(
      await run(owner, 'autos.log_work', { autoId: id, miles: 25_000, doneOn: on(-200), jobIds: [j] }),
    ).toMatchObject({ tasksDone: 0 });
    const w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, jobIds: [j] });
    expect(w.tasksDone).toBe(1);
    await run(owner, 'autos.delete_work', { id: w.id });
    await round();
    expect((await tasksOf(id)).filter((x: any) => !x.completedAt)).toHaveLength(1);
  });
  it('are one at a time, though history is written down while one is open', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 20_000, on: on(-400) });
    const j = await job(id, { sinceMiles: 20_000 });
    await round();
    await run(owner, 'autos.log_work', { autoId: id, miles: 25_000, doneOn: on(-200), jobIds: [j] });
    await round();
    expect(await tasksOf(id)).toHaveLength(1);
  });
  it('are left to the person who made one repeat', async () => {
    const id = await car(),
      j = await job(id, { sinceMiles: 30_000 });
    await round();
    const [t] = await tasksOf(id);
    await run(owner, 'tasks.update', { id: t.id, repeat: { every: 6, unit: 'month' } });
    expect((await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, jobIds: [j] })).tasksDone).toBe(0);
    expect((await tasksOf(id))[0].completedAt).toBeNull();
  });
  it('are ticked when a correction shows the work was in time', async () => {
    const id = await car();
    await run(owner, 'autos.set_mileage', { id, miles: 20_000, on: on(-400) });
    const j = await job(id, { sinceMiles: 20_000 });
    await round();
    const w = await run(owner, 'autos.log_work', { autoId: id, miles: 25_000, doneOn: on(-60), jobIds: [j] });
    expect(w.tasksDone).toBe(0);
    await run(owner, 'autos.update_work', { id: w.id, miles: 40_000, doneOn: now });
    expect((await tasksOf(id))[0].completedAt).toBeTruthy();
  });
  it('come again when work is moved to before the time it was last due', async () => {
    const id = await car({ miles: undefined });
    await run(owner, 'autos.set_mileage', { id, miles: 20_000, on: on(-600) });
    const j = await job(id, { sinceMiles: 20_000 });
    await run(owner, 'autos.log_work', { autoId: id, miles: 30_000, doneOn: on(-300), jobIds: [j] });
    await run(owner, 'autos.set_mileage', { id, miles: 40_000, on: on(-1) });
    await round();
    const w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, jobIds: [j] });
    expect(w.tasksDone).toBe(1);
    await run(owner, 'autos.update_work', { id: w.id, doneOn: on(-400), miles: 25_000 });
    await round();
    expect((await tasksOf(id)).filter((x: any) => !x.completedAt)).toHaveLength(1);
  });
  it('come again when a job counts from another time, though its first was ticked and not logged', async () => {
    const id = await car(),
      j = await job(id, { sinceMiles: 30_000 });
    await round();
    await run(owner, 'tasks.complete', { id: (await tasksOf(id))[0].id });
    await run(owner, 'autos.update_job', { id: j, sinceMiles: 34_000 });
    await round();
    expect((await tasksOf(id)).filter((x: any) => !x.completedAt)).toHaveLength(1);
  });
  it('are still the app’s when reopened after the work was taken back', async () => {
    const id = await car(),
      j = await job(id, { sinceMiles: 30_000 }),
      log = () => run(owner, 'autos.log_work', { autoId: id, miles: 40_000, jobIds: [j] });
    await round();
    const w = await log();
    await run(owner, 'autos.delete_work', { id: w.id });
    await run(owner, 'tasks.reopen', { id: (await tasksOf(id))[0].id });
    expect((await log()).tasksDone).toBe(1);
  });
  it('are not added when turned off, and go with the job', async () => {
    const off = await car({ remind: false }),
      id = await car();
    await job(off, { sinceMiles: 0 });
    const j = await job(id, { sinceMiles: 0 });
    await round();
    expect(await tasksOf(off)).toEqual([]);
    expect(await tasksOf(id)).toHaveLength(1);
    await run(owner, 'autos.delete_job', { id: j });
    expect(await tasksOf(id)).toEqual([]);
  });
});

describe('its files', () => {
  it('are in Documents, in the car’s folder, and show on the job or the work they were added to', async () => {
    const id = await car({ name: 'Filed' }),
      j = await job(id),
      w = await run(owner, 'autos.log_work', { autoId: id, miles: 40_000, jobIds: [j] });
    await file('Manual', { type: 'auto', id });
    const how = await file('How to', { type: 'auto_job', id: j });
    await file('Invoice', { type: 'auto_service', id: w.id });
    const of = (type: string, x: string) => run(owner, 'documents.of_item', { for: { type, id: x } });
    expect(names(await of('auto', id))).toEqual(['How to', 'Invoice', 'Manual']);
    expect(names(await of('auto_job', j))).toEqual(['How to']);
    expect(names(await of('auto_service', w.id))).toEqual(['Invoice']);
    const c = await get(id);
    expect(c).toMatchObject({ folder: { name: 'Filed' }, jobs: [{ files: 1 }], history: [{ files: 1 }] });
    const folder = await run(owner, 'documents.folder', { id: c.folder.id });
    expect(folder.path.map((p: any) => p.name)).toEqual(['Autos']);
    expect(folder.files.find((f: any) => f.id === how.id).links).toEqual([
      { type: 'auto_job', id: j, name: 'Filed · Change the oil', autoId: id },
    ]);
    // Taken off the job it stays in the folder; put on again, and the job deleted, it still does.
    await run(owner, 'documents.unlink', { id: how.id, from: { type: 'auto_job', id: j } });
    expect(names(await of('auto_job', j))).toEqual([]);
    await run(owner, 'documents.link', { id: how.id, to: { type: 'auto_job', id: j } });
    await run(owner, 'autos.delete_job', { id: j });
    expect(names(await of('auto', id))).toEqual(['How to', 'Invoice', 'Manual']);
    await run(owner, 'autos.update', { id, name: 'Renamed' });
    expect((await get(id)).folder.name).toBe('Renamed');
  });
  it('are never an ID scan’s', async () => {
    const id = await car();
    await expect(
      as(owner, () =>
        addDocument(owner, {
          name: 'scan.pdf',
          bytes: Buffer.from('%PDF-1.4'),
          kind: 'id',
          identityDocumentId: id,
          for: { type: 'auto', id },
        }),
      ),
    ).rejects.toThrow('An ID scan stays with its ID.');
  });
  it('are nobody’s who can’t see the car', async () => {
    const id = await car(),
      j = await job(id);
    await file('Hidden', { type: 'auto_job', id: j });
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
      j = await job(id),
      bought = (await run(owner, 'purchases.create', { item: 'Wagon' })).id;
    const gone = await file('Gone', { type: 'auto_job', id: j }),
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
    await refused(run(owner, 'autos.update_job', { id: j, name: 'X' }), 404);
    await system(() =>
      db()
        .updateTable('autos')
        .set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) })
        .where('id', '=', id)
        .execute(),
    );
    await retention(owner.householdId);
    expect(await as(owner, () => db().selectFrom('autoJobs').select('id').where('id', '=', j).execute())).toEqual([]);
  });
});

describe('a person’s agent', () => {
  it('logs work, asks before it drops something from a list, and never chooses where mileage comes from', async () => {
    const agent = await agentFor(owner),
      id = await car(),
      j = await job(id, { links: [{ url: 'https://a.test/' }] });
    await run(agent, 'autos.log_work', { autoId: id, miles: 40_010, jobIds: [j] });
    await run(agent, 'autos.update_job', { id: j, links: [{ url: 'https://a.test/' }, { url: 'https://b.test/' }] });
    const asked = await run(agent, 'autos.update_job', { id: j, links: [] });
    expect(asked.status).toBe('pending_approval');
    expect((await jobOf(id, j)).links).toHaveLength(2);
    await decideApproval(owner, asked.approvalId, true);
    expect((await jobOf(id, j)).links).toEqual([]);
    await saveSpecs(id, [{ name: 'Oil', lines: [{ name: 'Type' }] }]);
    expect((await saveSpecs(id, [], agent)).status).toBe('pending_approval');
    // Two links to one page are still two.
    const url = 'https://example.com/a',
      twice = await job(id, {
        links: [
          { url, title: 'Part one' },
          { url, title: 'Part two' },
        ],
      });
    expect((await run(agent, 'autos.update_job', { id: twice, links: [{ url }] })).status).toBe('pending_approval');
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
    await run(owner, 'autos.update', { id, mileageSource: 'home_assistant', haEntity: 'sensor.wagon_odometer' });
    return id;
  };

  it('is refused until it is set up, and kept only once it answers', async () => {
    const id = await car();
    await refused(run(owner, 'autos.update', { id, mileageSource: 'home_assistant', haEntity: 'sensor.x' }), 400);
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
        await db()
          .updateTable('autos')
          .set({ haCheckedAt: new Date() })
          .where('mileageSource', '=', 'home_assistant')
          .execute();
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
    expect(await get(id)).toMatchObject({ mileageSource: 'hand', haEntity: null, mileage: { miles: 40_500 } });
    expect((await status(owner.householdId)).cars).toEqual([]);
  });
});

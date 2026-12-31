import { addDays } from '@lp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, today, withScope } from '../db/db.ts';
import { addMember, freshHousehold } from '../test/helpers.ts';

// A tracker's history is saved as results on one draw a day, and a connected tracker's days as readings. The Activity tab
// reads both as one, and Blood work reads neither. Every value here is made up.
let owner: Ctx, adult: Ctx, now: string;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const system = <T>(fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId: owner.householdId }, fn);
const marker = async (name: string, domain: string, more: object = {}): Promise<string> =>
  (await run(owner, 'health.save_biomarker', { name, domain, category: 'other', ...more })).id;
const draw = async (on: string, results: [string, object][], more: object = {}): Promise<string> => {
  const { id } = await run(owner, 'health.save_test', { collectedOn: on, name: 'Draw', ...more });
  for (const [biomarkerId, v] of results) await run(owner, 'health.save_result', { testId: id, biomarkerId, ...v });
  return id;
};
/** A day as a tracker's import saves it. */
const tracked = async (on: string, results: [string, object][], more: object = {}): Promise<string> => {
  const id = await draw(on, results, { sourceType: 'device', ...more });
  await system(() =>
    db()
      .updateTable('healthTests')
      .set({ importKey: `watch:${id}` })
      .where('id', '=', id)
      .execute(),
  );
  return id;
};
const reading = (biomarkerId: string, on: string, value: number, visibility = 'person_and_adults') =>
  system(() =>
    db()
      .insertInto('healthReadings')
      .values({
        memberId: owner.memberId,
        biomarkerId,
        measuredOn: on,
        value: String(value),
        source: 'whoop',
        externalId: `t:${on}`,
        visibility: visibility as 'only_me',
      })
      .execute(),
  );
const fitness = async (ctx: Ctx, key: string, input: object = {}) =>
  (await run(ctx, 'health.daily', { memberId: owner.memberId, key, ...input })).markers[0];
let pulse: string, steps: string, weight: string, sugar: string, urine: string;
const ago = (n: number) => addDays(now, -n);

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Ash', 'adult');
  now = await system(() => today());
  pulse = await marker('Resting pulse', 'fitness', { canonicalUnit: 'bpm' });
  steps = await marker('Steps walked', 'fitness', { canonicalUnit: 'steps' });
  await system(() =>
    db().updateTable('healthBiomarkers').set({ defaultAggregation: 'daily_sum' }).where('id', '=', steps).execute(),
  );
  weight = await marker('Body weight', 'body_composition', { canonicalUnit: 'lb', conventionalHigh: 150 });
  sugar = await marker('Sugar', 'blood', { canonicalUnit: 'mg/dL', conventionalHigh: 99, defaultOptimalHigh: 90 });
  urine = await marker('Urine color', 'urine');
});

describe('fitness data from two trackers', () => {
  it('reads an old tracker’s results and a connected one’s readings as one history', async () => {
    for (const [n, v] of [
      [60, 60],
      [50, 62],
      [40, 64],
    ] as const)
      await tracked(ago(n), [[pulse, { value: v, unit: 'bpm' }]]);
    await reading(pulse, ago(40), 50);
    await reading(pulse, ago(39), 51);
    const m = await fitness(owner, 'resting-pulse');
    // The day both measured is one day, and the connected tracker's.
    expect(m.days).toEqual([
      { on: ago(60), value: 60 },
      { on: ago(50), value: 62 },
      { on: ago(40), value: 50 },
      { on: ago(39), value: 51 },
    ]);
    expect(m.takeovers).toEqual([{ name: 'Whoop', on: ago(40) }]);
    expect(m.latest).toEqual({ on: ago(39), value: 51 });
    expect(m.usual).toBe(57.33);
  });
  it('keeps the latest value of a marker nothing measured in the range', async () => {
    const m = await fitness(owner, 'resting-pulse', { days: 7 });
    expect(m).toMatchObject({ latest: { on: ago(39), value: 51 }, days: [] });
  });
  it('adds up two results of a day when the marker says so', async () => {
    await tracked(ago(3), [[steps, { value: 1000 }]]);
    await tracked(ago(3), [[steps, { value: 500 }]]);
    expect((await fitness(owner, 'steps-walked')).days).toEqual([{ on: ago(3), value: 1500 }]);
  });
  it('takes a value in the marker’s unit, or turned into it, and never a bound', async () => {
    await draw(ago(9), [[weight, { value: 80, unit: 'kg' }]]);
    await draw(ago(10), [[weight, { value: 12, unit: 'st' }]]);
    await draw(ago(8), [[weight, { value: 400, unit: 'lb', comparator: 'gt' }]]);
    await draw(ago(7), [[weight, { value: 70, unit: 'kg', valueCanonical: 154.3 }]]);
    expect((await fitness(owner, 'body-weight')).days).toEqual([
      { on: ago(9), value: 176.4 },
      { on: ago(7), value: 154.3 },
    ]);
  });
  it('names what was only ever written as text', async () => {
    const cuff = await marker('Cuff', 'vital_sign');
    await draw(ago(12), [[cuff, { valueText: '120/80' }]]);
    const d = await run(owner, 'health.daily');
    expect(d.notNumeric).toEqual([{ id: cuff, key: 'cuff', name: 'Cuff', latestOn: ago(12) }]);
  });
  it('names what nothing has measured yet, and never a lab marker', async () => {
    const grip = await marker('Grip strength', 'fitness');
    const d = await run(owner, 'health.daily');
    expect(d.notMeasured).toEqual([{ id: grip, key: 'grip-strength', name: 'Grip strength' }]);
  });
  it('goes back as far as anything was measured', async () => {
    const height = await marker('Height', 'body_composition', { canonicalUnit: 'in' });
    await draw(ago(9000), [[height, { value: 70, unit: 'IN' }]]);
    expect((await fitness(owner, 'height', { days: 36_500 })).days).toEqual([{ on: ago(9000), value: 70 }]);
  });
  it('gives a week as its average', async () => {
    const days = (await fitness(owner, 'resting-pulse', { by: 'week' })).days;
    expect(days.every((d: { on: string }) => new Date(`${d.on}T00:00:00Z`).getUTCDay() === 1)).toBe(true);
    expect(days.length).toBeLessThan(5);
  });
  it('shows another adult only what the person shares, whichever tracker it came from', async () => {
    await reading(pulse, ago(1), 99, 'only_me');
    const hidden = await tracked(ago(2), [[pulse, { value: 98 }]], { visibility: 'only_me' });
    expect((await fitness(owner, 'resting-pulse')).latest.value).toBe(99);
    expect((await fitness(adult, 'resting-pulse')).latest.value).toBe(51);
    await run(owner, 'health.delete_test', { id: hidden });
    expect((await fitness(owner, 'resting-pulse')).days.map((d: { value: number }) => d.value)).not.toContain(98);
  });
  it('has no blood in it', async () => {
    await draw(ago(20), [[sugar, { value: 88, unit: 'mg/dL' }]]);
    expect(await fitness(owner, 'sugar')).toBeUndefined();
  });
});

describe('blood work without the tracker', () => {
  let mixed: string, empty: string;
  it('lists every draw but a tracker’s days', async () => {
    mixed = await tracked(ago(5), [
      [pulse, { value: 55 }],
      [sugar, { value: 120, unit: 'mg/dL' }],
    ]);
    empty = await tracked(ago(4), []);
    const all = await run(owner, 'health.list_tests'),
      lab = await run(owner, 'health.list_tests', { bloodWork: true });
    expect(all.length).toBeGreaterThan(lab.length);
    expect(lab.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining([mixed, empty]));
    // One each of blood and text, the one with both, and the empty one: weights and a height are weigh-ins.
    expect(lab).toHaveLength(4);
    const s = await run(owner, 'health.summary');
    expect(s.recentTests.map((t: { id: string }) => t.id)).toEqual(lab.slice(0, 5).map((t: { id: string }) => t.id));
  });
  it('gives each lab marker its history, judged, with today’s target', async () => {
    await run(owner, 'health.save_target', { biomarkerId: sugar, optimalHigh: 85, startsOn: ago(1) });
    await draw(ago(6), [[urine, { valueText: 'Yellow' }]]);
    const rows = await run(owner, 'health.list_biomarkers', { bloodWork: true, measuredOnly: true });
    expect(rows.map((m: { key: string }) => m.key).sort()).toEqual(['sugar', 'urine-color']);
    const m = rows.find((x: { key: string }) => x.key === 'sugar');
    expect(m.history).toEqual([
      { on: ago(20), value: 88, comparator: null, status: 'optimal' },
      { on: ago(5), value: 120, comparator: null, status: 'out_of_range' },
    ]);
    expect(m.optimal).toEqual({ low: null, high: 85 });
    expect(rows.find((x: { key: string }) => x.key === 'urine-color').history).toMatchObject([{ value: null }]);
  });
  it('keeps a device’s draw somebody added by hand, such as a cuff’s reading', async () => {
    const cuff = await draw(ago(30), [[pulse, { value: 60 }]], { sourceType: 'device' });
    const lab = await run(owner, 'health.list_tests', { bloodWork: true });
    expect(lab.map((t: { id: string }) => t.id)).toContain(cuff);
    await run(owner, 'health.delete_test', { id: cuff });
  });
  it('lists a weigh-in typed in by hand apart, until something else is on it', async () => {
    const ids = async (input: object) =>
        (await run(owner, 'health.list_tests', input)).map((t: { id: string }) => t.id) as string[],
      before = await run(owner, 'health.summary'),
      scan = await draw(ago(3), [[weight, { value: 140, unit: 'lb' }]], { sourceType: 'device' }),
      day = await tracked(ago(3), [[weight, { value: 141, unit: 'lb' }]]);
    expect(await ids({ weighIns: true })).toContain(scan);
    expect((await run(owner, 'health.get_test', { id: scan })).weighIn).toBe(true);
    // An import's own days are in neither list: there may be years of them.
    expect(await ids({ weighIns: true })).not.toContain(day);
    expect(await ids({ bloodWork: true })).not.toContain(scan);
    expect((await run(owner, 'health.summary')).recentTests).toEqual(before.recentTests);
    await run(owner, 'health.save_result', { testId: scan, biomarkerId: sugar, value: 90, unit: 'mg/dL' });
    expect(await ids({ weighIns: true })).not.toContain(scan);
    expect(await ids({ bloodWork: true })).toContain(scan);
    expect((await run(owner, 'health.get_test', { id: scan })).weighIn).toBe(false);
    for (const id of [scan, day]) await run(owner, 'health.delete_test', { id });
  });
  it('leaves a weight from a visit, a clinic, a lab or a doctor among the draws', async () => {
    const office = await draw(ago(3), [[weight, { value: 140, unit: 'lb' }]], { sourceType: 'in_office' }),
      visitId = (await run(owner, 'health.save_visit', { visitOn: ago(3), reason: 'Checkup' })).id,
      visit = await draw(ago(3), [[weight, { value: 140, unit: 'lb' }]], { visitId }),
      lab = (await run(owner, 'health.save_provider', { name: 'Scan Lab', kind: 'performing_lab' })).id,
      doctor = (await run(owner, 'health.save_provider', { name: 'Dr. Scale', kind: 'physician' })).id,
      scan = await draw(ago(3), [[weight, { value: 140, unit: 'lb' }]], { performingLabId: lab }),
      ordered = await draw(ago(3), [[weight, { value: 140, unit: 'lb' }]], { orderingProviderId: doctor });
    for (const id of [office, visit, scan, ordered]) {
      expect((await run(owner, 'health.list_tests', { bloodWork: true })).map((t: { id: string }) => t.id)).toContain(
        id,
      );
      expect((await run(owner, 'health.get_test', { id })).weighIn).toBe(false);
      await run(owner, 'health.delete_test', { id });
    }
    await run(owner, 'health.delete_visit', { id: visitId });
  });
  it('never holds a value in another unit against the usual range', async () => {
    const salt = await marker('Salt', 'blood', { canonicalUnit: 'mg/dL', conventionalLow: 70, conventionalHigh: 99 });
    const statusOf = async () =>
      (await run(owner, 'health.list_biomarkers', { bloodWork: true, search: 'salt' }))[0].latest.status;
    const id = await draw(ago(10), [[salt, { value: 5, unit: 'mmol/L' }]]);
    expect(await statusOf()).toBe('unknown');
    const printed = await draw(ago(9), [[salt, { value: 5, unit: 'mmol/L', refLow: 3.9, refHigh: 4.5 }]]);
    expect(await statusOf()).toBe('out_of_range');
    const same = await draw(ago(8), [[salt, { value: 60, unit: 'mg/dl' }]]);
    expect(await statusOf()).toBe('out_of_range');
    for (const x of [id, printed, same]) await run(owner, 'health.delete_test', { id: x });
  });
  it('counts a doctor’s weight on Overview, and never a tracker’s', async () => {
    const before = await run(owner, 'health.summary');
    expect(before.outOfRange.map((r: { biomarkerKey: string }) => r.biomarkerKey).sort()).toEqual([
      'body-weight',
      'sugar',
    ]);
    await tracked(ago(1), [[weight, { value: 160, unit: 'lb' }]]);
    const after = await run(owner, 'health.summary');
    expect(after.outOfRange.map((r: { biomarkerKey: string }) => r.biomarkerKey)).toEqual(['sugar']);
    expect(after.markers).toBe(4);
  });
  it('gives a result in the unit its marker has now, whichever it was kept in', async () => {
    const mass = await marker('Lean mass', 'body_composition', { canonicalUnit: 'kg' });
    await draw(ago(3), [[mass, { value: 132.3, unit: 'lb', valueCanonical: 60, canonicalUnit: 'kg' }]]);
    expect((await fitness(owner, 'lean-mass')).days).toEqual([{ on: ago(3), value: 60 }]);
    await run(owner, 'health.save_biomarker', { id: mass, canonicalUnit: 'lb' });
    expect(await fitness(owner, 'lean-mass')).toMatchObject({ unit: 'lb', days: [{ on: ago(3), value: 132.3 }] });
    // And says so where there is no way to it.
    await run(owner, 'health.save_biomarker', { id: mass, canonicalUnit: 'furlongs' });
    const { markers, notNumeric, otherUnit } = await run(owner, 'health.daily', { key: 'lean-mass' });
    expect([markers, notNumeric]).toEqual([[], []]);
    expect(otherUnit).toMatchObject([{ key: 'lean-mass', unit: 'furlongs', measuredIn: 'kg' }]);
  });
  it('turns one typed with its unit, or with none, when the household changes the marker’s', async () => {
    const arm = await marker('Arm mass', 'body_composition', { canonicalUnit: 'kg', conventionalHigh: 5 }),
      set = (canonicalUnit: string | null) => run(owner, 'health.save_biomarker', { id: arm, canonicalUnit }),
      values = async () => {
        const m = await fitness(owner, 'arm-mass');
        return [m.unit, ...m.days.map((d: { value: number }) => d.value)];
      },
      statuses = async () =>
        (await run(owner, 'health.get_biomarker', { id: arm })).results.map((r: { status: string }) => r.status);
    await draw(ago(4), [[arm, { value: 4, unit: 'kg' }]]);
    await draw(ago(3), [[arm, { value: 4.5 }]]);
    expect(await values()).toEqual(['kg', 4, 4.5]);
    expect(await statuses()).toEqual(['in_range', 'in_range']);
    await set('lb');
    expect(await values()).toEqual(['lb', 8.8, 9.9]);
    // The range is in pounds now.
    expect(await statuses()).toEqual(['out_of_range', 'out_of_range']);
    // Cleared in the form, which sends a blank: all of it is in the newest result's.
    await set('');
    expect((await run(owner, 'health.get_biomarker', { id: arm })).biomarker.canonicalUnit).toBeNull();
    await draw(ago(2), [[arm, { value: 11, unit: 'lb' }]]);
    expect(await values()).toEqual(['lb', 8.8, 9.9, 11]);
    await set('furlongs');
    expect(await statuses()).toEqual(['unknown', 'unknown', 'unknown']);
  });
  it('converts a result again only when what it says changes', async () => {
    const leg = await marker('Leg mass', 'body_composition', { canonicalUnit: 'kg', unitConversions: { st: 6.35 } }),
      test = await draw(ago(4), [[leg, { value: 9 }]]),
      one = async () => (await run(owner, 'health.get_biomarker', { id: leg })).results[0],
      save = async (v: object) => run(owner, 'health.save_result', { id: (await one()).id, ...v }),
      kept = async () => {
        const r = await one();
        return [r.value, r.unit, r.valueCanonical, r.canonicalUnit];
      };
    expect(await kept()).toEqual([9, null, 9, 'kg']);
    await run(owner, 'health.save_biomarker', { id: leg, canonicalUnit: 'lb' });
    // As the form sends it, with nothing but the notes changed.
    await save({ value: 9, unit: '', biomarkerId: leg, notes: 'After lunch' });
    expect((await kept()).slice(2)).toEqual([9, 'kg']);
    // Corrected, it is in the unit it was typed in.
    await save({ value: 20 });
    expect((await kept()).slice(2)).toEqual([20, 'kg']);
    await save({ unit: 'kg' });
    expect(await kept()).toEqual([20, 'kg', null, null]);
    // The marker's own conversions were to kilograms, and went with them.
    await save({ unit: 'st', value: 2 });
    expect(await kept()).toEqual([2, 'st', null, null]);
    await run(owner, 'health.save_biomarker', { id: leg, unitConversions: { st: 14 } });
    await save({ value: 3 });
    expect(await kept()).toEqual([3, 'st', 42, 'lb']);
    // The unit alone relabels nothing.
    await save({ canonicalUnit: 'kg' });
    expect(await kept()).toEqual([3, 'st', 42, 'lb']);
    await save({ valueCanonical: 28 });
    expect((await kept()).slice(2)).toEqual([28, 'lb']);
    await save({ valueCanonical: null });
    expect((await kept()).slice(2)).toEqual([null, null]);
    await run(owner, 'health.delete_test', { id: test });
  });
  it('keeps a result with no unit in the one its marker is given first, whoever it is of', async () => {
    const waist = await marker('Waist mass', 'body_composition', {}),
      of = async (ctx: Ctx) =>
        (await run(ctx, 'health.daily', { key: 'waist-mass', memberId: ctx.memberId })).markers[0].latest.value,
      { id: testId } = await run(adult, 'health.save_test', { collectedOn: ago(3), visibility: 'only_me' });
    await run(adult, 'health.save_result', { testId, biomarkerId: waist, value: 70 });
    await draw(ago(4), [[waist, { value: 90, valueCanonical: 90 }]]);
    await draw(ago(3), [[waist, { value: 80 }]]);
    await run(owner, 'health.save_biomarker', { id: waist, canonicalUnit: 'kg' });
    await run(owner, 'health.save_biomarker', { id: waist, canonicalUnit: 'lb' });
    expect([await of(owner), await of(adult)]).toEqual([176.4, 154.3]);
    expect((await fitness(owner, 'waist-mass')).days[0].value).toBe(198.4);
  });
  it('takes a converted value as in the marker’s unit, however that is written', async () => {
    const iron = await marker('Iron', 'blood', { canonicalUnit: 'U/L', conventionalHigh: 99 });
    await draw(ago(4), [[iron, { value: 80, unit: 'IU/L', valueCanonical: 80, canonicalUnit: 'IU/L' }]]);
    const row = async () => (await run(owner, 'health.list_biomarkers', { bloodWork: true, search: 'iron' }))[0];
    expect((await row()).history).toMatchObject([{ value: 80, status: 'in_range' }]);
    // In a spelling nobody knows, sent as converted; and a unit sent with nothing converted, which says nothing.
    await draw(ago(3), [[iron, { value: 70, valueCanonical: 70, canonicalUnit: 'units/L' }]]);
    await draw(ago(2), [[iron, { value: 60, canonicalUnit: 'units/L' }]]);
    expect((await row()).history.map((h: { value: number }) => h.value)).toEqual([80, 70, 60]);
  });
  it('shows a lab marker without a unit in its newest result’s, never two units as one', async () => {
    const lead = await marker('Lead', 'blood', {});
    await draw(ago(5), [[lead, { value: 5, unit: 'umol/L' }]]);
    await draw(ago(4), [[lead, { value: 90, unit: 'mcg/dL' }]]);
    await draw(ago(3), [[lead, { valueText: 'Negative' }]]);
    const [m] = await run(owner, 'health.list_biomarkers', { bloodWork: true, search: 'lead' });
    expect(m.history.map((h: { value: number | null }) => h.value)).toEqual([null, 90, null]);
  });
  it('leaves a lab value off the chart rather than show it as if in the marker’s new unit', async () => {
    const zinc = await marker('Zinc', 'blood', { canonicalUnit: 'ug/dL', conventionalHigh: 120 });
    await draw(ago(3), [[zinc, { value: 90, unit: 'ug/dL', valueCanonical: 90, canonicalUnit: 'ug/dL' }]]);
    const row = async () => (await run(owner, 'health.list_biomarkers', { bloodWork: true, search: 'zinc' }))[0];
    expect((await row()).history).toMatchObject([{ value: 90, status: 'in_range' }]);
    await run(owner, 'health.save_biomarker', { id: zinc, canonicalUnit: 'umol/L' });
    expect((await row()).history).toMatchObject([{ value: null, status: 'unknown' }]);
  });
});

import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { retention } from '../services/jobs.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// Bulk imports: an import key makes a retry change nothing, each day's draw is made once, and a bad entry never takes
// the good ones with it.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const testsOf = async (ctx: Ctx, memberId?: string) =>
  (await run(ctx, 'health.list_tests', { memberId, limit: 100 })) as { id: string; collectedOn: string }[];
const garminDay = (date: string, results: unknown[], extra: Record<string, unknown> = {}) => ({
  importKey: `garmin:day:${date}`,
  test: {
    collectedOn: date,
    name: 'Garmin daily data',
    sourceType: 'device',
    specimenType: 'none',
    status: 'final',
    visibility: 'only_me',
    sourceDocument: 'Garmin Connect data export',
    notes: '',
    ...extra,
  },
  results,
});
const rhr = (date: string, value: number, more: Record<string, unknown> = {}) => ({
  importKey: `garmin:${date}:resting_hr`,
  biomarkerKey: 'resting-heart-rate',
  biomarkerId: null,
  value,
  unit: 'bpm',
  valueCanonical: value,
  canonicalUnit: 'bpm',
  panel: 'Garmin daily summary',
  method: null,
  notes: '',
  resultStatus: 'final',
  isCalculated: false,
  ...more,
});
const days = (ctx: Ctx, d: unknown[], extra: Record<string, unknown> = {}) =>
  run(ctx, 'health.import_results', { days: d, ...extra });

const markers = [
  {
    importKey: 'garmin:marker:resting-heart-rate',
    key: 'resting-heart-rate',
    name: 'Resting heart rate',
    aliases: ['RHR'],
    domain: 'vital_sign',
    category: 'vitals',
    canonicalUnit: 'bpm',
  },
  {
    importKey: 'garmin:marker:stress-level',
    key: 'stress-level',
    name: 'Stress level',
    domain: 'vital_sign',
    category: 'recovery',
    unitConversions: { score: 1 },
  },
];

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tee', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
  await run(owner, 'health.save_biomarker', {
    key: 'ldl_c',
    name: 'LDL Cholesterol',
    loincCode: '13457-7',
    domain: 'blood',
    category: 'lipids',
    canonicalUnit: 'mg/dL',
    unitConversions: { 'mmol/L': 38.67 },
  });
  for (const key of ['hs_crp', 'crp'])
    await run(owner, 'health.save_biomarker', {
      key,
      name: key,
      aliases: ['CRP test'],
      domain: 'blood',
      category: 'inflammation',
    });
});

describe('importing markers', () => {
  it('adds them, changes nothing the second time, and claims one already there by its key', async () => {
    const { importKey: _k, ...rest } = markers[0]!;
    await run(owner, 'health.save_biomarker', { ...rest, aliases: [] });
    const first = await run(owner, 'health.import_biomarkers', { markers: markers });
    expect(first).toMatchObject({ created: 1, updated: 1, failed: 0 });
    const again = await run(owner, 'health.import_biomarkers', { markers: markers });
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 2 });
    const all = await run(owner, 'health.list_biomarkers', {});
    expect(JSON.stringify(all)).toContain('stress-level');
  });
  it('answers a bad marker with why, and keeps a Teen out', async () => {
    const out = await run(owner, 'health.import_biomarkers', {
      markers: [{ importKey: 'm:1', name: 'No domain' }, 'nope'],
    });
    expect(out).toMatchObject({ failed: 2, problems: [{ index: 0, code: 'INVALID' }, { index: 1 }] });
    await refused(run(teen, 'health.import_biomarkers', { markers: [markers[1]] }));
  });
});

describe('importing days', () => {
  it('makes each day’s draw with its results, and matches markers by id, key, LOINC, name or alias', async () => {
    const out = await days(owner, [
      garminDay('2025-06-13', [
        rhr('2025-06-13', 61),
        { importKey: 'garmin:2025-06-13:stress', biomarker: 'Stress level', value: 31 },
        { importKey: 'lab:ldl', biomarker: '13457-7', value: 3.1, unit: 'mmol/L' },
        { importKey: 'lab:rhr-alias', biomarker: 'rhr', value: 62 },
      ]),
      garminDay('2025-06-14', [rhr('2025-06-14', 59)]),
    ]);
    expect(out.tests).toMatchObject({ created: 2, failed: 0 });
    expect(out.results).toMatchObject({ created: 5, failed: 0, problems: [] });
    const t = await run(owner, 'health.get_test', { id: out.days[0].testId });
    expect(t).toMatchObject({ visibility: 'only_me', sourceType: 'device', importKey: 'garmin:day:2025-06-13' });
    expect(t.results.find((r: any) => r.biomarkerKey === 'ldl_c')).toMatchObject({
      valueCanonical: 119.877,
      importKey: 'lab:ldl',
    });
  });
  it('changes nothing when the same days come again, and only what differs when one changes', async () => {
    const before = (await testsOf(owner)).length;
    const again = await days(owner, [
      garminDay('2025-06-13', [rhr('2025-06-13', 61)]),
      garminDay('2025-06-14', [rhr('2025-06-14', 57)], { notes: 'Edited' }),
    ]);
    expect(again.tests).toMatchObject({ created: 0, updated: 1, unchanged: 1 });
    expect(again.results).toMatchObject({ created: 0, updated: 1, unchanged: 1 });
    expect(await testsOf(owner)).toHaveLength(before);
  });
  it('converts one again by mended conversions, and leaves one with no unit in the unit it came in', async () => {
    const key = 'import-mass',
      save = (v: object) => run(owner, 'health.import_biomarkers', { markers: [{ ...mass, ...v }] }),
      mass = { importKey: 'm:mass', key, name: 'Import mass', domain: 'fitness', category: 'other' },
      send = () =>
        days(owner, [
          garminDay('2024-08-01', [
            { importKey: 'mass:1', biomarkerKey: key, value: 80 },
            { importKey: 'mass:2', biomarkerKey: key, value: 2, unit: 'st' },
          ]),
        ]),
      kept = async () =>
        (await run(owner, 'health.get_biomarker', { key })).results
          .map((r: any) => [r.importKey, r.valueCanonical, r.canonicalUnit])
          .sort();
    await save({ canonicalUnit: 'kg', unitConversions: { st: 6 } });
    await send();
    await save({ canonicalUnit: 'kg', unitConversions: { st: 6.35 } });
    expect((await send()).results).toMatchObject({ updated: 1, unchanged: 1 });
    expect(await kept()).toEqual([
      ['mass:1', 80, 'kg'],
      ['mass:2', 12.7, 'kg'],
    ]);
    await save({ canonicalUnit: 'lb' });
    expect((await send()).results).toMatchObject({ updated: 0, unchanged: 2 });
    await save({ canonicalUnit: '' });
    expect((await run(owner, 'health.get_biomarker', { key })).biomarker.canonicalUnit).toBeNull();
  });
  it('leaves one that comes again the same in its unit, after the household changes the marker’s', async () => {
    await run(owner, 'health.save_biomarker', {
      key: 'import-sugar',
      name: 'Import sugar',
      domain: 'blood',
      category: 'metabolic',
      canonicalUnit: 'mg/dL',
    });
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'import-sugar' })).biomarker,
      row = { value: 90, unit: 'mg/dL', valueCanonical: 90, canonicalUnit: 'mg/dL' },
      send = () => days(owner, [garminDay('2024-08-02', [{ importKey: 'sugar:1', biomarkerId: id, ...row }])]);
    await send();
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'mmol/L' });
    expect((await send()).results).toMatchObject({ updated: 0, unchanged: 1 });
    expect((await run(owner, 'health.get_biomarker', { id })).results).toMatchObject([row]);
  });
  it('never changes who sees a draw already there', async () => {
    const out = await days(owner, [garminDay('2025-06-14', [], { visibility: 'everyone', notes: 'Edited' })]);
    expect(out.tests.unchanged).toBe(1);
    expect((await run(owner, 'health.get_test', { id: out.days[0].testId })).visibility).toBe('only_me');
  });
  it('claims a draw made by hand on the same day, from the same source and with the same name', async () => {
    const hand = (await run(owner, 'health.save_test', { collectedOn: '2025-07-01', name: 'Annual panel' })).id;
    const out = await days(owner, [
      {
        importKey: 'lab:2025-07-01',
        test: { collectedOn: '2025-07-01', name: 'Annual panel' },
        results: [{ importKey: 'lab:2025-07-01:ldl', biomarkerKey: 'ldl_c', value: 101 }],
      },
    ]);
    expect(out.days[0].testId).toBe(hand);
    expect(out.tests.updated).toBe(1);
    expect(
      (await days(owner, [{ importKey: 'lab:2025-07-01', test: { collectedOn: '2025-07-01', name: 'Annual panel' } }]))
        .tests.unchanged,
    ).toBe(1);
  });
  it('never puts "Only me" results on a draw more people see', async () => {
    const shared = (
      await run(owner, 'health.save_test', {
        collectedOn: '2025-07-02',
        name: 'Garmin daily data',
        sourceType: 'device',
        visibility: 'everyone',
      })
    ).id;
    const out = await days(owner, [garminDay('2025-07-02', [rhr('2025-07-02', 60)])]);
    expect(out.tests.created).toBe(1);
    expect(out.days[0].testId).not.toBe(shared);
  });
  it('doesn’t bring back a result a person deleted', async () => {
    const out = await days(owner, [garminDay('2025-07-03', [rhr('2025-07-03', 60)])]);
    const t = await run(owner, 'health.get_test', { id: out.days[0].testId });
    await run(owner, 'health.delete_result', { id: t.results[0].id });
    const again = await days(owner, [garminDay('2025-07-03', [rhr('2025-07-03', 60)])]);
    expect(again.results).toMatchObject({ created: 0, skipped: 1, problems: [{ code: 'DELETED' }] });
  });
  it('answers each bad entry with why and keeps the others', async () => {
    const before = (await testsOf(owner)).length;
    const out = await days(owner, [
      garminDay('2025-08-01', [
        { importKey: 'x:1', biomarker: 'nothing-like-it', value: 1 },
        { importKey: 'x:2', biomarkerKey: 'nope', value: 1 },
        { importKey: 'x:3', biomarker: 'CRP test', value: 1 },
        { importKey: 'x:4', biomarkerKey: 'resting-heart-rate' },
        rhr('2025-08-01', 60),
        rhr('2025-08-01', 61),
        { importKey: 'x:6', biomarkerKey: 'resting-heart-rate', value: 1, refLow: 9, refHigh: 1 },
        { importKey: 'x:7', biomarkerKey: 'resting-heart-rate', value: 1, surprise: true },
        'not a result',
      ]),
      { importKey: 'garmin:day:bad', test: { collectedOn: 'August 2' }, results: [rhr('2025-08-02', 1)] },
      'not a day',
    ]);
    expect(out.results.problems.map((p: any) => [p.index, p.code])).toEqual([
      [0, 'UNKNOWN_MARKER'],
      [1, 'UNKNOWN_MARKER'],
      [2, 'AMBIGUOUS_MARKER'],
      [3, 'INVALID'],
      [5, 'DUPLICATE'],
      [6, 'INVALID'],
      [7, 'INVALID'],
      [8, 'INVALID'],
    ]);
    expect(out.results.created).toBe(1);
    expect(out.tests).toMatchObject({ created: 1, failed: 2 });
    expect(out.tests.problems[0]).toMatchObject({ index: 1, code: 'INVALID', importKey: 'garmin:day:bad' });
    expect(out.tests.problems[0].message).toMatch(/^test\.collectedOn:/);
    expect(await testsOf(owner)).toHaveLength(before + 1);
  });
  it('refuses a result key already on another draw, and doesn’t bring back a deleted draw or its results', async () => {
    const moved = await days(owner, [garminDay('2025-06-15', [rhr('2025-06-13', 70)])]);
    expect(moved.results.problems[0]).toMatchObject({ code: 'CONFLICT' });
    const id = (await days(owner, [garminDay('2025-06-14', [])])).days[0].testId;
    await run(owner, 'health.delete_test', { id });
    const gone = await days(owner, [garminDay('2025-06-14', [rhr('2025-06-14', 57)])]);
    expect(gone.tests).toMatchObject({ skipped: 1, problems: [{ code: 'DELETED', status: 'skipped' }] });
    expect(gone.results).toMatchObject({ skipped: 1, problems: [{ code: 'DELETED', day: 0 }] });
  });
  it('takes at most 2000 results and 100 days in one call', async () => {
    const many = Array.from({ length: 5 }, (_, d) =>
      garminDay(
        `2025-09-0${d + 1}`,
        Array.from({ length: 401 }, (_, n) => rhr(`n${n}`, 1)),
      ),
    );
    await refused(days(owner, many), 400);
    await refused(days(owner, []), 400);
  });
});

describe('importing notes', () => {
  const note = (id: string, body = 'Ran 5 km') => ({
    importKey: `garmin:activity:${id}`,
    notedOn: '2025-06-13',
    noteType: 'observation',
    title: 'Morning run',
    body,
    tags: ['garmin', 'activity', 'running'],
    visibility: 'only_me',
    isSelfReported: false,
    sourceDocument: 'Garmin Connect data export',
  });
  it('adds them once and changes only what differs', async () => {
    expect(await run(owner, 'health.import_notes', { notes: [note('1'), note('2')] })).toMatchObject({ created: 2 });
    expect(await run(owner, 'health.import_notes', { notes: [note('1'), note('2', 'Ran 6 km')] })).toMatchObject({
      created: 0,
      updated: 1,
      unchanged: 1,
    });
    const listed = await run(owner, 'health.list_notes', {});
    expect(JSON.stringify(listed)).toContain('Ran 6 km');
  });
  it('reads text that looks like a time as text', async () => {
    const n = { ...note('3'), title: '06:45' };
    await run(owner, 'health.import_notes', { notes: [n] });
    expect(await run(owner, 'health.import_notes', { notes: [n] })).toMatchObject({ unchanged: 1 });
  });
  it('answers a bad note with why', async () => {
    const out = await run(owner, 'health.import_notes', { notes: [{ importKey: 'n:1', notedOn: '2025-06-13' }] });
    expect(out).toMatchObject({ failed: 1, problems: [{ code: 'INVALID', importKey: 'n:1' }] });
  });
});

describe('who may import', () => {
  const plain = (key: string, date = '2025-10-01') => ({
    importKey: key,
    test: { collectedOn: date, sourceType: 'device' },
    results: [{ importKey: `${key}:rhr`, biomarkerKey: 'resting-heart-rate', value: 58 }],
  });
  it('lets an adult import for another person, and two people use the same keys', async () => {
    expect((await days(adult, [plain('shared:1')], { memberId: owner.memberId })).results.created).toBe(1);
    expect((await days(adult, [plain('shared:1')])).results.created).toBe(1);
  });
  it('says nothing of a record the importer can’t see that has the same key', async () => {
    await days(owner, [garminDay('2025-10-09', [])]);
    const before = (await testsOf(adult, owner.memberId)).length;
    const out = await days(adult, [plain('garmin:day:2025-10-09', '2025-10-09'), plain('open:1', '2025-10-02')], {
      memberId: owner.memberId,
    });
    expect(out.tests).toMatchObject({ created: 2, failed: 0, problems: [] });
    expect(out.results).toMatchObject({ created: 2, failed: 0 });
    expect(await testsOf(adult, owner.memberId)).toHaveLength(before + 2);
    // The person sees both. What they sent for themselves goes on being theirs alone.
    const again = await days(owner, [garminDay('2025-10-09', [rhr('2025-10-09', 51)])]);
    expect(again.tests).toMatchObject({ unchanged: 1, failed: 0 });
    const sick = (await testsOf(adult, owner.memberId)).filter((t) => t.collectedOn === '2025-10-09');
    expect(sick).toHaveLength(1);
    const { results } = await run(adult, 'health.get_test', { id: sick[0]!.id });
    expect(results.map((r: any) => r.value)).toEqual([58]);
  });
  it('never puts what was meant for one person on a record others read', async () => {
    await days(adult, [plain('wide:1', '2025-10-11')]);
    const out = await days(adult, [
      { ...plain('wide:1', '2025-10-11'), test: { collectedOn: '2025-10-11', notes: 'Mine', visibility: 'only_me' } },
    ]);
    expect(out.tests).toMatchObject({ failed: 1, problems: [{ code: 'SEEN_BY_MORE' }] });
    const [t] = (await testsOf(owner, adult.memberId)).filter((x) => x.collectedOn === '2025-10-11');
    // Nor what was meant for the adults on one the whole household reads.
    await run(adult, 'health.save_test', { id: t!.id, visibility: 'everyone' });
    const adults = {
      ...plain('wide:1', '2025-10-11'),
      test: { collectedOn: '2025-10-11', visibility: 'person_and_adults' },
    };
    expect((await days(adult, [adults])).tests.problems).toMatchObject([{ code: 'SEEN_BY_MORE' }]);
    expect(JSON.stringify(await run(owner, 'health.get_test', { id: t!.id }))).not.toContain('Mine');
  });
  it('goes on with a person’s own draw when an adult has made one of the same day', async () => {
    const day = '2024-03-01';
    await days(owner, [garminDay(day, [rhr(day, 50)])]);
    const theirs = garminDay(day, [rhr(day, 51)], { visibility: undefined, notes: 'From Alex' });
    expect((await days(adult, [theirs], { memberId: owner.memberId })).results).toMatchObject({
      created: 1,
      failed: 0,
    });
    const again = await days(owner, [garminDay(day, [rhr(day, 52)])]);
    expect(again.results).toMatchObject({ updated: 1, failed: 0 });
    const seen = (await testsOf(owner)).filter((t) => t.collectedOn === day);
    expect(seen).toHaveLength(2);
    // Sent for others to see as well, it goes to the one they see.
    const open = garminDay(day, [rhr(day, 53)], { visibility: 'person_and_adults' });
    expect((await days(owner, [open])).results).toMatchObject({ updated: 1, failed: 0 });
    const [shown] = (await testsOf(adult, owner.memberId)).filter((t) => t.collectedOn === day);
    expect((await run(adult, 'health.get_test', { id: shown!.id })).results[0].value).toBe(53);
  });
  it('never keeps a draw from being made private', async () => {
    const keysOn = async (day: string) =>
      withScope({ kind: 'system', householdId: owner.householdId }, () =>
        db()
          .selectFrom('healthTests')
          .select(['id', 'importKey', 'visibility', 'deletedAt'])
          .where('collectedOn', '=', day)
          .execute(),
      );
    for (const [day, gone] of [
      ['2024-03-02', true],
      ['2024-03-03', false],
    ] as const) {
      await days(owner, [garminDay(day, [], { accessionNumber: day })]);
      const [mine] = (await testsOf(owner)).filter((t) => t.collectedOn === day);
      if (gone) await run(owner, 'health.delete_test', { id: mine!.id });
      await days(adult, [garminDay(day, [], { visibility: undefined, accessionNumber: day })], {
        memberId: owner.memberId,
      });
      const other = (await keysOn(day)).find((t) => t.id !== mine!.id)!;
      await run(owner, 'health.save_test', { id: other.id, visibility: 'only_me' });
      const after = await keysOn(day);
      // Beside a living one the draw goes on without its key. A deleted one takes nothing from it.
      expect(after.find((t) => t.id === mine!.id)!.importKey).toBe(`garmin:day:${day}`);
      expect(after.find((t) => t.id === other.id)!.importKey).toBe(gone ? `garmin:day:${day}` : null);
    }
  });
  it('never brings back a result deleted from a draw that more people see since, nor a draw of a visit since hidden', async () => {
    const day = garminDay('2025-10-20', [rhr('2025-10-20', 50)]);
    await days(owner, [day]);
    const [draw] = (await testsOf(owner)).filter((x) => x.collectedOn === '2025-10-20');
    const [r] = (await run(owner, 'health.get_test', { id: draw!.id })).results;
    await run(owner, 'health.delete_result', { id: r.id });
    await run(owner, 'health.save_test', { id: draw!.id, visibility: 'person_and_adults' });
    const theirs = { ...day, test: { ...day.test, visibility: undefined } };
    expect((await days(adult, [theirs], { memberId: owner.memberId })).results).toMatchObject({ created: 0 });
    // The adult deleted this one, so they are still told so once its visit is hidden.
    const plainOne = plain('visit:1', '2025-10-21');
    await days(adult, [plainOne], { memberId: owner.memberId });
    const [other] = (await testsOf(owner)).filter((x) => x.collectedOn === '2025-10-21');
    const { id: visitId } = await run(owner, 'health.save_visit', { visitOn: '2025-10-21' });
    await run(owner, 'health.save_test', { id: other!.id, visitId });
    await run(adult, 'health.delete_test', { id: other!.id });
    await run(owner, 'health.save_visit', { id: visitId, visibility: 'only_me' });
    expect((await days(adult, [plainOne], { memberId: owner.memberId })).tests).toMatchObject({
      created: 0,
      problems: [{ code: 'DELETED' }],
    });
  });
  it('tells only those who could see a deleted record that it was deleted, for good too', async () => {
    const mine = { ...garminDay('2025-10-12', [rhr('2025-10-12', 50)]) };
    await days(owner, [mine]);
    const [t] = (await testsOf(owner)).filter((x) => x.collectedOn === '2025-10-12');
    await run(owner, 'health.delete_test', { id: t!.id });
    const theirs = plain('garmin:day:2025-10-12', '2025-10-12');
    expect((await days(adult, [theirs], { memberId: owner.memberId })).tests).toMatchObject({ created: 1, failed: 0 });
    await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
      const long = new Date(Date.now() - 400 * 86_400_000);
      await db().updateTable('healthTests').set({ deletedAt: long }).where('id', '=', t!.id).execute();
    });
    await retention(owner.householdId);
    // The other draw of that key is one more people see, so the refusal is about that. Without it, it was deleted.
    expect((await days(owner, [mine])).tests.problems).toMatchObject([{ code: 'SEEN_BY_MORE' }]);
    const other = (await testsOf(owner)).find((x) => x.collectedOn === '2025-10-12');
    await run(owner, 'health.delete_test', { id: other!.id });
    expect((await days(owner, [mine])).tests).toMatchObject({ created: 0, problems: [{ code: 'DELETED' }] });
    expect((await days(adult, [plain('garmin:day:2025-10-13', '2025-10-13')])).tests.created).toBe(1);
  });
  it('keeps "Only me" to the person, a Kid out, a Teen to themselves and an agent to its own person', async () => {
    const forOwner = await days(adult, [{ ...garminDay('2025-10-03', []) }], { memberId: owner.memberId });
    expect(forOwner.tests.problems[0]).toMatchObject({ code: 'FORBIDDEN' });
    await refused(days(kid, [plain('k:1')]));
    await refused(days(teen, [plain('t:1')], { memberId: owner.memberId }));
    expect((await days(teen, [plain('t:1')])).tests.created).toBe(1);
    const agent = await agentFor(adult);
    expect((await days(agent, [plain('agent:1')])).tests.created).toBe(1);
    await refused(days(agent, [plain('agent:2')], { memberId: owner.memberId }));
    await refused(run(agent, 'health.import_notes', { memberId: owner.memberId, notes: [] }), 400);
  });
});

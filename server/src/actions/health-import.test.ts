import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// A bulk import: each day's draw made once, an external id that makes a retry change nothing, and a bad row that
// never takes the good ones with it.
let owner: Ctx, adult: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const imp = (ctx: Ctx, rows: unknown[], extra: Record<string, unknown> = {}) =>
  run(ctx, 'health.import_results', { sourceType: 'device', rows, ...extra });
const testsOf = async (ctx: Ctx, memberId?: string) =>
  (await run(ctx, 'health.list_tests', { memberId, limit: 100 })) as { id: string; collectedOn: string }[];

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Ash', 'adult');
  kid = await addMember(owner, 'Kit', 'kid');
  await run(owner, 'health.save_biomarker', {
    key: 'resting_hr',
    name: 'Resting heart rate',
    aliases: ['RHR'],
    domain: 'vital_sign',
    category: 'vitals',
    canonicalUnit: 'bpm',
  });
  await run(owner, 'health.save_biomarker', {
    key: 'ldl_c',
    name: 'LDL Cholesterol',
    loincCode: '13457-7',
    domain: 'blood',
    category: 'lipids',
    canonicalUnit: 'mg/dL',
    unitConversions: { 'mmol/L': 38.67 },
  });
  // Two markers share an alias, so that alias names neither.
  for (const key of ['hs_crp', 'crp'])
    await run(owner, 'health.save_biomarker', {
      key,
      name: key,
      aliases: ['CRP test'],
      domain: 'blood',
      category: 'inflammation',
    });
});

describe('importing results', () => {
  const day = [
    { externalId: 'garmin:2026-03-14:resting_hr', collectedOn: '2026-03-14', biomarker: 'RHR', value: 52, unit: 'bpm' },
    { externalId: 'garmin:2026-03-15:resting_hr', collectedOn: '2026-03-15', biomarker: 'resting_hr', value: 54 },
    { externalId: 'lab:13457-7', collectedOn: '2026-03-14', biomarker: '13457-7', value: 3.1, unit: 'mmol/L' },
  ];
  it('makes each day’s draw once and matches markers by LOINC, key, name or alias', async () => {
    const out = await imp(owner, day);
    expect(out).toMatchObject({ created: 3, updated: 0, failed: 0 });
    expect(out.testsMade).toHaveLength(2);
    const tests = await testsOf(owner);
    expect(tests.map((t) => t.collectedOn).sort()).toEqual(['2026-03-14', '2026-03-15']);
    const march14 = await run(owner, 'health.get_test', { id: out.rows[0].testId });
    expect(march14.sourceType).toBe('device');
    expect(march14.results).toHaveLength(2);
    const ldl = march14.results.find((r: any) => r.biomarkerKey === 'ldl_c');
    expect(ldl).toMatchObject({ value: 3.1, unit: 'mmol/L', valueCanonical: 119.877, externalId: 'lab:13457-7' });
  });
  it('changes nothing when the same batch comes again', async () => {
    const again = await imp(owner, day);
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 3, testsMade: [] });
    expect(await testsOf(owner)).toHaveLength(2);
  });
  it('changes a result sent again with a new value, and adds to a draw already there', async () => {
    const out = await imp(owner, [
      { ...day[0], value: 51 },
      { externalId: 'garmin:2026-03-14:ldl-2', collectedOn: '2026-03-14', biomarker: 'LDL Cholesterol', value: 99 },
    ]);
    expect(out.rows.map((r: any) => r.status)).toEqual(['updated', 'created']);
    expect(out.testsMade).toEqual([]);
    const t = await run(owner, 'health.get_test', { id: out.rows[0].testId });
    expect(t.results.find((r: any) => r.externalId === day[0]!.externalId).value).toBe(51);
    expect(t.results).toHaveLength(3);
  });
  it('answers each bad row with why and keeps the others', async () => {
    const before = (await testsOf(owner)).length;
    const out = await imp(owner, [
      { externalId: 'x:1', collectedOn: '2026-04-01', biomarker: 'nothing-like-it', value: 1 },
      { externalId: 'x:2', collectedOn: 'April 1', biomarker: 'resting_hr', value: 1 },
      { externalId: 'x:3', collectedOn: '2026-04-01', biomarker: 'CRP test', value: 1 },
      { externalId: 'x:4', collectedOn: '2026-04-01', biomarker: 'resting_hr' },
      { externalId: 'x:5', collectedOn: '2026-04-01', biomarker: 'resting_hr', value: 60 },
      { externalId: 'x:5', collectedOn: '2026-04-01', biomarker: 'resting_hr', value: 61 },
      { externalId: 'x:6', collectedOn: '2026-04-01', biomarker: 'resting_hr', value: 1, refLow: 9, refHigh: 1 },
      { externalId: 'x:7', collectedOn: '2026-03-15', biomarker: 'ldl_c', value: 1, surprise: true },
      'not a row',
    ]);
    expect(out.rows.map((r: any) => [r.status, r.error?.code])).toEqual([
      ['failed', 'UNKNOWN_MARKER'],
      ['failed', 'INVALID'],
      ['failed', 'AMBIGUOUS_MARKER'],
      ['failed', 'INVALID'],
      ['created', undefined],
      ['failed', 'DUPLICATE'],
      ['failed', 'INVALID'],
      ['failed', 'INVALID'],
      ['failed', 'INVALID'],
    ]);
    expect(out.rows[1].error.message).toMatch(/^collectedOn:/);
    expect(out).toMatchObject({ created: 1, failed: 8 });
    // The refused range check rolled back only its own row: x:5's draw stays, and no draw was left empty.
    expect(await testsOf(owner)).toHaveLength(before + 1);
  });
  it('names a draw by its accession number, on its own day only', async () => {
    const out = await imp(owner, [
      { externalId: 'acc:1', collectedOn: '2026-05-01', biomarker: 'ldl_c', value: 90, accessionNumber: 'A-77' },
      { externalId: 'acc:2', collectedOn: '2026-05-01', biomarker: 'resting_hr', value: 60, accessionNumber: 'A-77' },
      { externalId: 'acc:3', collectedOn: '2026-05-02', biomarker: 'resting_hr', value: 60, accessionNumber: 'A-77' },
      { externalId: 'acc:4', collectedOn: '2026-05-01', biomarker: 'resting_hr', value: 60, testName: 'Annual panel' },
    ]);
    expect(out.rows.map((r: any) => r.status)).toEqual(['created', 'created', 'failed', 'created']);
    expect(out.rows[2].error.code).toBe('CONFLICT');
    expect(out.rows[0].testId).toBe(out.rows[1].testId);
    expect(out.rows[3].testId).not.toBe(out.rows[0].testId);
  });
  it('refuses an id already used for another day or marker, and doesn’t bring back a deleted draw', async () => {
    const moved = await imp(owner, [{ ...day[1], collectedOn: '2026-03-16' }]);
    expect(moved.rows[0]).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
    await run(owner, 'health.delete_test', { id: (await imp(owner, [day[1]])).rows[0].testId });
    const gone = await imp(owner, [{ ...day[1], value: 70 }]);
    expect(gone.rows[0]).toMatchObject({ status: 'skipped', error: { code: 'DELETED' } });
  });
});

describe('who may import', () => {
  it('lets an adult import for another person, and two people use the same ids', async () => {
    const out = await imp(adult, [day0('shared:1')], { memberId: owner.memberId });
    expect(out.created).toBe(1);
    expect((await imp(adult, [day0('shared:1')])).created).toBe(1);
  });
  it('fails only the row whose id is on a result the importer can’t see', async () => {
    await imp(owner, [day0('secret:1', '2026-06-09')], { visibility: 'only_me' });
    const before = (await testsOf(adult, owner.memberId)).length;
    const out = await imp(adult, [day0('secret:1', '2026-06-09'), day0('open:1', '2026-06-02')], {
      memberId: owner.memberId,
    });
    expect(out.rows.map((r: any) => [r.status, r.error?.code])).toEqual([
      ['failed', 'CONFLICT'],
      ['created', undefined],
    ]);
    expect(await testsOf(adult, owner.memberId)).toHaveLength(before + 1);
  });
  it('keeps "Only me" to the person, a Kid out, and an agent to its own person', async () => {
    await expect(imp(adult, [day0('p:1')], { memberId: owner.memberId, visibility: 'only_me' })).rejects.toMatchObject({
      status: 403,
    });
    await expect(imp(kid, [day0('k:1')])).rejects.toMatchObject({ status: 403 });
    const agent = await agentFor(adult);
    expect((await imp(agent, [day0('agent:1')])).created).toBe(1);
    await expect(imp(agent, [day0('agent:2')], { memberId: owner.memberId })).rejects.toMatchObject({ status: 403 });
  });
  it('takes at most 500 rows and at least one', async () => {
    await expect(imp(owner, [])).rejects.toMatchObject({ status: 400 });
    await expect(
      imp(
        owner,
        Array.from({ length: 501 }, (_, n) => day0(`big:${n}`)),
      ),
    ).rejects.toMatchObject({
      status: 400,
    });
  });
});

const day0 = (externalId: string, collectedOn = '2026-06-01') => ({
  externalId,
  collectedOn,
  biomarker: 'resting_hr',
  value: 58,
});

import { addDays, judge } from '@lp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { loadCtx } from '../auth/service.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { store } from '../services/files.ts';
import { resealMovedFiles, retention } from '../services/jobs.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// Health: each person's records show to them and the adults, never past "Only me", and an agent sees only its person's.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
let ldl: string, hdl: string;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tee', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
  ldl = (
    await run(owner, 'health.save_biomarker', {
      key: 'ldl_c',
      name: 'LDL Cholesterol',
      domain: 'blood',
      category: 'lipids',
      canonicalUnit: 'mg/dL',
      direction: 'lower_is_better',
      conventionalHigh: 99,
      defaultOptimalHigh: 80,
      unitConversions: { 'mmol/L': 38.67 },
    })
  ).id;
  hdl = (
    await run(owner, 'health.save_biomarker', {
      name: 'HDL Cholesterol',
      domain: 'blood',
      category: 'lipids',
      canonicalUnit: 'mg/dL',
      direction: 'higher_is_better',
    })
  ).id;
});

describe('judging a result', () => {
  it('takes the target first, then the optimal range, then the lab’s', () => {
    expect(judge(70, null, { optimal: { low: null, high: 80 }, lab: { low: null, high: 99 } }).status).toBe('optimal');
    expect(judge(90, null, { optimal: { low: null, high: 80 }, lab: { low: null, high: 99 } }).status).toBe('in_range');
    expect(judge(150, null, { optimal: { low: null, high: 80 }, lab: { low: null, high: 99 } }).status).toBe(
      'out_of_range',
    );
    expect(judge(75, null, { target: { low: null, high: 70 }, optimal: { low: null, high: 80 } }).inOptimal).toBe(
      false,
    );
    expect(judge(null, null, { lab: { low: 1, high: 2 } }).status).toBe('unknown');
  });
  it('judges "<0.2" only when every value it could be falls the same way', () => {
    expect(judge(0.2, 'lt', { lab: { low: null, high: 0.5 } }).inLab).toBe(true);
    expect(judge(0.2, 'lt', { lab: { low: 0.1, high: 0.5 } }).inLab).toBe(null);
    expect(judge(0.2, 'lt', { lab: { low: 0.3, high: 0.5 } }).inLab).toBe(false);
    expect(judge(90, 'gt', { lab: { low: 60, high: null } }).inLab).toBe(true);
  });
});

describe('a draw', () => {
  let test: string;
  it('carries results judged by the ranges in force that day', async () => {
    test = (await run(owner, 'health.save_test', { collectedOn: '2026-07-10', name: 'Annual panel', fasting: true }))
      .id;
    await run(owner, 'health.save_result', {
      testId: test,
      biomarkerId: ldl,
      value: 157,
      unit: 'mg/dL',
      refHigh: 99,
      refText: '<100',
      labFlag: 'high',
    });
    await run(owner, 'health.save_result', { testId: test, biomarkerId: hdl, value: 1.5, unit: 'mmol/L' });
    const t = await run(owner, 'health.get_test', { id: test });
    expect(t.results.map((r: any) => [r.biomarkerName, r.value, r.status])).toEqual([
      ['HDL Cholesterol', 1.5, 'unknown'],
      ['LDL Cholesterol', 157, 'out_of_range'],
    ]);
    const s = await run(owner, 'health.summary');
    expect(s.outOfRange.map((r: any) => r.biomarkerKey)).toEqual(['ldl_c']);
    expect((await run(owner, 'health.list_tests')).map((x: any) => x.results)).toEqual([2]);
  });
  it('is the same specimen when its accession number is', async () => {
    await run(owner, 'health.save_test', { collectedOn: '2026-01-01', accessionNumber: 'A1' });
    await refused(run(owner, 'health.save_test', { collectedOn: '2026-01-02', accessionNumber: 'A1' }), 409);
    // Another person may have the same number from another lab.
    await run(owner, 'health.save_test', {
      memberId: adult.memberId,
      collectedOn: '2026-01-02',
      accessionNumber: 'A1',
    });
  });
  it('shows a trend with the targets in force and what was taken', async () => {
    const older = (await run(owner, 'health.save_test', { collectedOn: '2025-11-19' })).id;
    await run(owner, 'health.save_result', { testId: older, biomarkerId: ldl, value: 150, unit: 'mg/dL' });
    await run(owner, 'health.save_target', { biomarkerId: ldl, optimalHigh: 160, startsOn: '2026-07-01' });
    // Two targets never apply on the same day.
    await refused(run(owner, 'health.save_target', { biomarkerId: ldl, optimalHigh: 70, startsOn: '2026-08-01' }), 409);
    const fish = (
      await run(owner, 'health.save_medication', { name: 'Fish Oil', kind: 'supplement', affectsBiomarkers: ['ldl_c'] })
    ).id;
    await run(owner, 'health.save_course', {
      medicationId: fish,
      startedOn: '2026-07-01',
      dailyDose: 1125,
      doseUnit: 'mg',
    });
    const g = await run(owner, 'health.get_biomarker', { key: 'ldl_c' });
    expect(g.results.map((r: any) => [r.collectedOn, r.value, r.status])).toEqual([
      ['2025-11-19', 150, 'out_of_range'],
      ['2026-07-10', 157, 'out_of_range'],
    ]);
    expect(g.results[1].inOptimalRange).toBe(true);
    expect(g.courses.map((c: any) => [c.name, c.dailyDose])).toEqual([['Fish Oil', 1125]]);
  });
});

describe('who sees what', () => {
  let mine: string, teens: string, privateOne: string;
  beforeAll(async () => {
    mine = (await run(adult, 'health.save_test', { collectedOn: '2026-03-01' })).id;
    teens = (await run(owner, 'health.save_test', { memberId: teen.memberId, collectedOn: '2026-03-02' })).id;
    privateOne = (await run(adult, 'health.save_test', { collectedOn: '2026-03-03', visibility: 'only_me' })).id;
  });
  it('shows a person’s records to them and the adults', async () => {
    expect((await run(owner, 'health.get_test', { id: mine })).id).toBe(mine);
    expect((await run(teen, 'health.get_test', { id: teens })).id).toBe(teens);
    await refused(run(teen, 'health.get_test', { id: mine }), 404);
    await refused(run(teen, 'health.list_tests', { memberId: adult.memberId }));
    await refused(run(kid, 'health.list_tests'), 403);
    expect((await run(teen, 'health.people')).map((p: any) => p.name)).toEqual(['Tee']);
    expect((await run(owner, 'health.people')).length).toBe(4);
  });
  it('keeps "Only me" to the person, which nobody else can choose for them', async () => {
    await refused(run(owner, 'health.get_test', { id: privateOne }), 404);
    expect((await run(adult, 'health.get_test', { id: privateOne })).id).toBe(privateOne);
    await refused(run(owner, 'health.save_test', { id: mine, visibility: 'only_me' }), 403);
    await refused(
      run(owner, 'health.save_test', { memberId: teen.memberId, collectedOn: '2026-03-04', visibility: 'only_me' }),
    );
  });
  it('lets a Teen keep their own records, but not another’s or the catalogues', async () => {
    const own = (await run(teen, 'health.save_test', { collectedOn: '2026-04-01' })).id;
    await run(teen, 'health.save_result', { testId: own, biomarkerId: hdl, value: 55, unit: 'mg/dL' });
    await refused(run(teen, 'health.save_test', { memberId: adult.memberId, collectedOn: '2026-04-01' }));
    await refused(run(teen, 'health.save_biomarker', { name: 'Ferritin', domain: 'blood', category: 'hematology' }));
    // A Teen adds their own dentist.
    expect((await run(teen, 'health.save_provider', { name: 'Smile Dental', kind: 'clinic' })).key).toBe(
      'smile-dental',
    );
  });
  it('gives an agent its own person’s health and nobody else’s', async () => {
    const agent = await agentFor(adult);
    expect((await run(agent, 'health.list_tests')).map((t: any) => t.id)).toContain(mine);
    await refused(run(agent, 'health.list_tests', { memberId: owner.memberId }));
    expect((await run(agent, 'health.people')).map((p: any) => p.name)).toEqual(['Ash']);
    // The database agrees, whatever the code asks.
    const seen = await withScope(
      { kind: 'member', householdId: adult.householdId, memberId: adult.memberId, agentScopes: agent.agent!.scopes },
      () => db().selectFrom('healthTests').select('memberId').execute(),
    );
    expect(new Set(seen.map((r) => r.memberId))).toEqual(new Set([adult.memberId]));
    const reader = await agentFor(adult, ['health:read']);
    await refused(run(reader, 'health.save_test', { collectedOn: '2026-05-01' }));
  });
  it('keeps what hangs on a private draw as private as the draw', async () => {
    const note = (
      await run(adult, 'health.save_note', { notedOn: '2026-03-03', body: 'Mine alone', testId: privateOne })
    ).id;
    const doc = (
      await run(adult, 'health.upload_document', {
        name: 'private.pdf',
        documentType: 'lab_report',
        records: [{ type: 'test', id: privateOne }],
        contentBase64: PDF,
      })
    ).id;
    await refused(run(owner, 'health.download_document', { id: doc }), 404);
    expect((await run(owner, 'health.list_notes', { memberId: adult.memberId })).map((n: any) => n.id)).not.toContain(
      note,
    );
    await refused(
      run(adult, 'health.save_note', { notedOn: '2026-03-03', body: 'x', testId: privateOne, visibility: 'adults' }),
      400,
    );
    // A draw made private later takes its notes and files along.
    const later = (await run(adult, 'health.save_test', { collectedOn: '2026-03-05' })).id;
    const onIt = (await run(adult, 'health.save_note', { notedOn: '2026-03-05', body: 'Was shared', testId: later }))
      .id;
    await run(adult, 'health.save_test', { id: later, visibility: 'only_me' });
    expect((await run(owner, 'health.list_notes', { memberId: adult.memberId })).map((n: any) => n.id)).not.toContain(
      onIt,
    );
    // The notes and files adults kept from a Teen let go of it instead: they stay the adults', and the Teen never
    // sees them.
    const teenDraw = (await run(teen, 'health.save_test', { collectedOn: '2026-03-08' })).id;
    const adultsNote = (
      await run(owner, 'health.save_note', {
        memberId: teen.memberId,
        notedOn: '2026-03-08',
        body: 'For the adults',
        testId: teenDraw,
        visibility: 'adults',
      })
    ).id;
    const adultsFile = (
      await run(owner, 'health.upload_document', {
        memberId: teen.memberId,
        name: 'r.pdf',
        documentType: 'lab_report',
        records: [{ type: 'test', id: teenDraw }],
        visibility: 'adults',
        contentBase64: PDF,
      })
    ).id;
    await run(teen, 'health.save_test', { id: teenDraw, visibility: 'only_me' });
    const kept = (await run(owner, 'health.list_notes', { memberId: teen.memberId })).find(
      (n: any) => n.id === adultsNote,
    );
    expect(kept).toMatchObject({ visibility: 'adults', testId: null });
    expect((await run(teen, 'health.list_notes', {})).map((n: any) => n.id)).not.toContain(adultsNote);
    await refused(run(teen, 'health.download_document', { id: adultsFile }), 404);
    const keptFile = (await run(owner, 'health.list_documents', { memberId: teen.memberId })).find(
      (d: any) => d.id === adultsFile,
    );
    expect(keptFile).toMatchObject({ visibility: 'adults', records: [] });
  });
  it('lets a Teen change only the providers they added, and delete none', async () => {
    const family = (await run(owner, 'health.save_provider', { name: 'Family Practice', kind: 'clinic' })).id;
    await refused(run(teen, 'health.save_provider', { id: family, name: 'Renamed' }));
    await refused(run(teen, 'health.delete_provider', { id: family }));
    const own = (await run(teen, 'health.save_provider', { name: 'Braces Co', kind: 'clinic' })).id;
    await run(teen, 'health.save_provider', { id: own, notes: 'Every six weeks' });
    await refused(run(teen, 'health.delete_provider', { id: own }));
  });
  it('keeps a result on its draw', async () => {
    const a = (await run(owner, 'health.save_test', { collectedOn: '2026-03-06' })).id;
    const b = (await run(owner, 'health.save_test', { collectedOn: '2026-03-07' })).id;
    const r = (await run(owner, 'health.save_result', { testId: a, biomarkerId: hdl, value: 60 })).id;
    await refused(run(owner, 'health.save_result', { id: r, testId: b, value: 61 }), 400);
  });
  it('never links a provider to a contact its writer can’t see', async () => {
    const hidden = (await run(adult, 'contacts.create', { displayName: 'Dr. Private', visibility: 'only_me' })).id;
    await refused(run(owner, 'health.save_provider', { name: 'Dr. Private', kind: 'physician', contactId: hidden }));
    const p = await run(adult, 'health.save_provider', { name: 'Dr. Private', kind: 'physician', contactId: hidden });
    expect((await run(owner, 'health.list_providers')).find((x: any) => x.id === p.id).contactName).toBe(null);
  });
});

describe('medications', () => {
  it('changes a dose by ending one course and starting the next', async () => {
    const thorne = (await run(owner, 'health.save_medication', { name: 'Multivitamin', kind: 'supplement' })).id;
    await run(owner, 'health.save_ingredient', { medicationId: thorne, name: 'Zinc', amount: 15, unit: 'mg' });
    const c = (
      await run(owner, 'health.save_course', {
        medicationId: thorne,
        startedOn: '2026-07-01',
        dailyDose: 1,
        doseUnit: 'serving',
      })
    ).id;
    await refused(run(owner, 'health.change_dose', { id: c, startsOn: '2026-07-01', dailyDose: 2 }), 400);
    const next = await run(owner, 'health.change_dose', { id: c, startsOn: '2026-09-01', dailyDose: 2 });
    const m = await run(owner, 'health.get_medication', { id: thorne });
    expect(m.ingredients.map((g: any) => [g.name, g.amount])).toEqual([['Zinc', 15]]);
    expect(m.courses.map((x: any) => [x.id, x.startedOn, x.endedOn, x.status, x.dailyDose])).toEqual([
      [next.id, '2026-09-01', null, 'active', 2],
      [c, '2026-07-01', '2026-08-31', 'superseded', 1],
    ]);
  });
  it('keeps the current dose as taken until a later change starts, and never revives a stopped course', async () => {
    const { today } = await run(owner, 'health.list_medications');
    const med = (await run(owner, 'health.save_medication', { name: 'Vitamin D3', kind: 'supplement' })).id;
    const c = (await run(owner, 'health.save_course', { medicationId: med, startedOn: '2026-01-01', dailyDose: 1 })).id;
    await run(owner, 'health.change_dose', { id: c, startsOn: addDays(today, 5), dailyDose: 2 });
    const taking = (await run(owner, 'health.summary')).courses.filter((x: any) => x.medicationId === med);
    expect(taking.map((x: any) => x.dailyDose)).toEqual([1]);
    const stopped = (
      await run(owner, 'health.save_course', { medicationId: med, startedOn: '2025-01-01', status: 'stopped' })
    ).id;
    await refused(run(owner, 'health.change_dose', { id: stopped, startsOn: '2025-02-01', dailyDose: 3 }), 400);
    // A paused course stays paused, so it never shows as taken.
    const paused = (
      await run(owner, 'health.save_course', {
        medicationId: med,
        startedOn: addDays(today, -30),
        status: 'paused',
        dailyDose: 10,
      })
    ).id;
    await run(owner, 'health.change_dose', { id: paused, startsOn: addDays(today, 7), dailyDose: 20 });
    const now = (await run(owner, 'health.summary')).courses.filter((x: any) => x.medicationId === med);
    expect(now.map((x: any) => x.dailyDose)).toEqual([1]);
  });
});

describe('notes and documents', () => {
  it('are about one record at most, and only the same person’s', async () => {
    const theirs = (await run(adult, 'health.save_test', { collectedOn: '2026-06-01' })).id;
    const ours = (await run(owner, 'health.save_test', { collectedOn: '2026-06-02' })).id;
    await refused(
      run(owner, 'health.save_note', { notedOn: '2026-06-02', body: 'x', testId: ours, biomarkerId: ldl }),
      400,
    );
    await refused(run(owner, 'health.save_note', { notedOn: '2026-06-02', body: 'x', testId: theirs }), 400);
    await run(owner, 'health.save_note', {
      notedOn: '2026-06-02',
      noteType: 'question_for_doctor',
      body: 'Ask about the LDL',
      biomarkerId: ldl,
    });
    expect((await run(owner, 'health.summary')).questions.map((q: any) => q.body)).toEqual(['Ask about the LDL']);
    // Moving a note to another record lets go of the first.
    const moved = (await run(owner, 'health.save_note', { notedOn: '2026-06-02', body: 'y', testId: ours })).id;
    await run(owner, 'health.save_note', { id: moved, biomarkerId: ldl });
    const n = (await run(owner, 'health.list_notes')).find((x: any) => x.id === moved);
    expect([n.testId, n.biomarkerId]).toEqual([null, ldl]);
  });
  it('keep their file sealed, and show it to whoever sees the record', async () => {
    const t = (await run(owner, 'health.save_test', { collectedOn: '2026-06-03' })).id;
    const d = await run(owner, 'health.upload_document', {
      name: 'labs.pdf',
      documentType: 'lab_report',
      datedOn: '2026-06-03',
      records: [{ type: 'test', id: t }],
      contentBase64: PDF,
    });
    expect((await run(adult, 'health.download_document', { id: d.id })).contentBase64).toBe(PDF);
    await refused(run(teen, 'health.download_document', { id: d.id }), 404);
    expect((await run(owner, 'health.get_test', { id: t })).documents.map((x: any) => x.name)).toEqual(['labs.pdf']);
    // In Documents, in the person's Health folder, and seen there by Health's rules.
    const [found] = (await run(owner, 'documents.search', { search: 'labs' })).files;
    expect([found.id, found.kind]).toEqual([d.id, 'health']);
    expect((await run(owner, 'documents.folder', { id: found.folderId })).folder.healthMemberId).toBe(owner.memberId);
    expect((await run(teen, 'documents.search', { search: 'labs' })).files).toEqual([]);
    // A record of the wrong kind is no record at all.
    await refused(
      run(owner, 'health.upload_document', {
        name: 'x.pdf',
        documentType: 'other',
        records: [{ type: 'course', id: t }],
        contentBase64: PDF,
      }),
      404,
    );
    const agent = await agentFor(owner);
    expect(JSON.stringify(await run(agent, 'health.list_documents'))).not.toMatch(/storageKey|keySealed/);
  });
  it('can be about several of the person’s records, and never another person’s', async () => {
    const t1 = (await run(owner, 'health.save_test', { collectedOn: '2026-07-01', name: 'Lipids' })).id;
    const t2 = (await run(owner, 'health.save_test', { collectedOn: '2026-07-01', name: 'Thyroid' })).id;
    const v = (await run(owner, 'health.save_visit', { visitOn: '2026-07-01', reason: 'Physical' })).id;
    const d = (
      await run(owner, 'health.upload_document', {
        name: 'summary.pdf',
        documentType: 'visit_summary',
        records: [
          { type: 'test', id: t1 },
          { type: 'visit', id: v },
          { type: 'test', id: t1 },
        ],
        contentBase64: PDF,
      })
    ).id;
    const names = async (rid: string) =>
      (await run(owner, 'health.get_test', { id: rid })).documents.map((x: any) => x.id);
    expect(await names(t1)).toEqual([d]);
    expect(await names(t2)).toEqual([]);
    expect((await run(owner, 'health.get_visit', { id: v })).documents.map((x: any) => x.id)).toEqual([d]);
    const listed = (await run(owner, 'health.list_documents')).find((x: any) => x.id === d);
    expect(listed.records.map((r: any) => [r.type, r.label])).toEqual([
      ['test', 'Lipids'],
      ['visit', 'Physical'],
    ]);
    expect((await run(owner, 'health.list_tests')).find((x: any) => x.id === t1).documents).toBe(1);
    // The list given is the whole list.
    await run(owner, 'health.update_document', {
      id: d,
      records: [
        { type: 'test', id: t2 },
        { type: 'visit', id: v },
      ],
    });
    expect(await names(t1)).toEqual([]);
    expect(await names(t2)).toEqual([d]);
    // Changing anything else leaves the records alone.
    await run(owner, 'health.update_document', { id: d, title: 'Physical, July' });
    expect(await names(t2)).toEqual([d]);
    const theirs = (await run(owner, 'health.save_test', { memberId: adult.memberId, collectedOn: '2026-07-02' })).id;
    await refused(run(owner, 'health.update_document', { id: d, records: [{ type: 'test', id: theirs }] }), 400);
    // On a private record too, it is private.
    const mine = (await run(owner, 'health.save_test', { collectedOn: '2026-07-03', visibility: 'only_me' })).id;
    await run(owner, 'health.update_document', {
      id: d,
      records: [
        { type: 'test', id: t2 },
        { type: 'test', id: mine },
      ],
    });
    await refused(run(adult, 'health.download_document', { id: d }), 404);
    await refused(run(owner, 'health.update_document', { id: d, visibility: 'everyone' }), 400);
  });
  it('take a private record’s privacy along when it changes, whatever else they are on', async () => {
    const shared = (await run(owner, 'health.save_test', { collectedOn: '2026-07-05' })).id;
    const v = (await run(owner, 'health.save_visit', { visitOn: '2026-07-05' })).id;
    const d = (
      await run(owner, 'health.upload_document', {
        name: 'both.pdf',
        documentType: 'lab_report',
        records: [
          { type: 'test', id: shared },
          { type: 'visit', id: v },
        ],
        contentBase64: PDF,
      })
    ).id;
    expect((await run(adult, 'health.download_document', { id: d })).name).toBe('both.pdf');
    await run(owner, 'health.save_visit', { id: v, visibility: 'only_me' });
    await refused(run(adult, 'health.download_document', { id: d }), 404);
    expect((await run(adult, 'health.get_test', { id: shared })).documents).toEqual([]);
  });
  it('still change after a record they are about is deleted', async () => {
    const t = (await run(owner, 'health.save_test', { collectedOn: '2026-07-06' })).id;
    const d = (
      await run(owner, 'health.upload_document', {
        name: 'gone.pdf',
        documentType: 'lab_report',
        records: [{ type: 'test', id: t }],
        contentBase64: PDF,
      })
    ).id;
    await run(owner, 'health.delete_test', { id: t });
    await expect(run(owner, 'health.update_document', { id: d, title: 'Kept' })).resolves.toBeDefined();
    await expect(run(owner, 'health.update_document', { id: d, records: [] })).resolves.toBeDefined();
  });
  it('go for good a month after they are deleted, with their files', async () => {
    const t = (await run(owner, 'health.save_test', { collectedOn: '2026-06-04' })).id;
    const d = await run(owner, 'health.upload_document', {
      name: 'old.pdf',
      documentType: 'other',
      contentBase64: PDF,
    });
    await run(owner, 'health.delete_document', { id: d.id });
    await run(owner, 'health.delete_test', { id: t });
    await refused(run(owner, 'health.get_test', { id: t }), 404);
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .updateTable('healthDocuments')
        .set({ deletedAt: new Date(0) })
        .where('id', '=', d.id)
        .execute(),
    );
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .updateTable('healthTests')
        .set({ deletedAt: new Date(0) })
        .where('id', '=', t)
        .execute(),
    );
    await retention(owner.householdId);
    const left = await withScope({ kind: 'system', householdId: owner.householdId }, async () => [
      await db().selectFrom('healthDocuments').select('id').where('id', '=', d.id).execute(),
      await db().selectFrom('healthTests').select('id').where('id', '=', t).execute(),
    ]);
    expect(left).toEqual([[], []]);
  });
});

describe('health files in Documents', () => {
  const healthRoot = async (who: Ctx) =>
    (await run(who, 'documents.folder')).folders.find((f: any) => f.root === 'health');
  const folderOf = async (who: Ctx, memberId: string) =>
    (await run(who, 'documents.folder', { id: (await healthRoot(who)).id })).folders.find(
      (f: any) => f.healthMemberId === memberId,
    );
  it('keeps a folder for each person under Health, shown to whoever sees their health', async () => {
    const names = async (who: Ctx) =>
      (await run(who, 'documents.folder', { id: (await healthRoot(who)).id })).folders.map((f: any) => f.name).sort();
    expect(await names(owner)).toEqual(['Ash', 'Kit', 'Olive', 'Tee']);
    expect(await names(teen)).toEqual(['Tee']);
    await refused(run(kid, 'documents.folder'));
    // A person's new folder comes with them, and takes their new name.
    await run(owner, 'members.create', { name: 'Neo', role: 'kid' });
    expect(await names(owner)).toContain('Neo');
    await run(owner, 'family.update_profile', { id: adult.memberId, name: 'Ashley' });
    expect(await names(owner)).toContain('Ashley');
    await run(owner, 'family.update_profile', { id: adult.memberId, name: 'Ash' });
    // The folders are Health's: nobody renames or deletes them, or adds to the top.
    const root = await healthRoot(owner),
      mine = await folderOf(owner, owner.memberId);
    for (const f of [root, mine]) {
      await refused(run(owner, 'documents.rename_folder', { id: f.id, name: 'x' }), 400);
      await refused(run(owner, 'documents.delete_folder', { id: f.id }), 400);
    }
    await refused(run(owner, 'documents.create_folder', { name: 'x', parentId: root.id }), 400);
    await refused(run(owner, 'documents.upload', { name: 'x.pdf', contentBase64: PDF, folderId: root.id }), 400);
  });
  it('makes whatever is added to a person’s folder one of their health files', async () => {
    const tees = await folderOf(teen, teen.memberId);
    const dentist = (await run(teen, 'documents.create_folder', { name: 'Dentist', parentId: tees.id })).id;
    const f = await run(teen, 'documents.upload', { name: 'x-ray.pdf', contentBase64: PDF, folderId: dentist });
    const listed = (await run(teen, 'health.list_documents')).find((x: any) => x.id === f.id);
    expect([listed.documentType, listed.visibility, listed.folderId]).toEqual(['other', 'person_and_adults', dentist]);
    expect((await run(adult, 'health.download_document', { id: f.id })).contentBase64).toBe(PDF);
    expect((await run(adult, 'documents.folder', { id: dentist })).files.map((x: any) => x.visibility)).toEqual([
      'person_and_adults',
    ]);
    // Another person's Health folder is out of a Teen's sight, and so out of their reach.
    await refused(
      run(teen, 'documents.upload', {
        name: 'y.pdf',
        contentBase64: PDF,
        folderId: (await folderOf(owner, adult.memberId)).id,
      }),
      404,
    );
    // A file kept to its person shows in their folder to nobody else.
    const ashes = (await folderOf(adult, adult.memberId)).id;
    const kept = await run(adult, 'documents.upload', {
      name: 'mine.pdf',
      contentBase64: PDF,
      folderId: ashes,
      visibility: 'only_me',
    });
    expect((await run(owner, 'documents.folder', { id: ashes })).files.map((x: any) => x.id)).not.toContain(kept.id);
    expect((await run(adult, 'documents.folder', { id: ashes })).files.map((x: any) => x.id)).toContain(kept.id);
  });
  it('keeps a health file in its person’s folder, and changes it as Health would', async () => {
    const mine = (await folderOf(owner, owner.memberId)).id;
    const sub = (await run(owner, 'documents.create_folder', { name: 'Eyes', parentId: mine })).id;
    const f = await run(owner, 'health.upload_document', {
      name: 'rx.pdf',
      documentType: 'eye_exam',
      contentBase64: PDF,
    });
    await run(owner, 'documents.update', { id: f.id, name: 'Eye exam.pdf', folderId: sub });
    const moved = (await run(owner, 'health.list_documents')).find((x: any) => x.id === f.id);
    expect([moved.name, moved.folderId, moved.documentType]).toEqual(['Eye exam.pdf', sub, 'eye_exam']);
    await refused(run(owner, 'documents.update', { id: f.id, folderId: null }), 400);
    await refused(
      run(owner, 'documents.update', { id: f.id, folderId: (await folderOf(owner, adult.memberId)).id }),
      400,
    );
    await refused(run(owner, 'documents.update', { id: f.id, visibility: 'everyone' }), 400);
    await refused(run(owner, 'health.update_document', { id: f.id, folderId: (await healthRoot(owner)).id }), 400);
    // A file from elsewhere is added to Health, never moved in.
    const plain = await run(owner, 'documents.upload', { name: 'manual.pdf', contentBase64: PDF });
    await refused(run(owner, 'documents.update', { id: plain.id, folderId: sub }), 400);
    // Deleting it in Documents deletes it from Health.
    await run(owner, 'documents.delete', { id: f.id });
    expect((await run(owner, 'health.list_documents')).map((x: any) => x.id)).not.toContain(f.id);
  });
  it('leaves a person’s Health folder, and deletes in it, to whoever may change their health', async () => {
    const mine = (await folderOf(owner, owner.memberId)).id;
    const sub = (await run(owner, 'documents.create_folder', { name: 'Labs', parentId: mine })).id;
    const f = await run(owner, 'health.upload_document', {
      name: 'cbc.pdf',
      documentType: 'other',
      contentBase64: PDF,
    });
    await run(owner, 'settings.set_access', { role: 'adult', area: 'health', level: 'view' });
    const viewer = (await withAuth(() => loadCtx(adult.memberId)))!;
    await refused(run(viewer, 'documents.create_folder', { name: 'x', parentId: mine }));
    await refused(run(viewer, 'documents.rename_folder', { id: sub, name: 'x' }));
    await refused(run(viewer, 'documents.delete', { id: f.id }), 404);
    expect((await run(owner, 'health.list_documents')).map((x: any) => x.id)).toContain(f.id);
    await run(owner, 'settings.set_access', { role: 'adult', area: 'health', level: 'all' });
    // A deleted folder takes nothing new.
    await run(owner, 'documents.delete_folder', { id: sub });
    await refused(run(owner, 'documents.update', { id: f.id, folderId: sub }), 400);
  });
  it('leaves agents to Health’s own tools', async () => {
    const agent = await agentFor(owner);
    const mine = (await folderOf(owner, owner.memberId)).id;
    await refused(run(agent, 'documents.upload', { name: 'a.pdf', contentBase64: PDF, folderId: mine }));
    const f = await run(agent, 'health.upload_document', { name: 'a.pdf', documentType: 'other', contentBase64: PDF });
    expect((await run(agent, 'health.download_document', { id: f.id })).contentBase64).toBe(PDF);
    await refused(run(agent, 'documents.update', { id: f.id, name: 'b.pdf' }));
    // An agent without Documents still reads its person's health files.
    const healthOnly = await agentFor(owner, ['health:read', 'health:write']);
    expect((await run(healthOnly, 'health.download_document', { id: f.id })).contentBase64).toBe(PDF);
  });
  it('seals a moved file’s key again to its new row', async () => {
    const id = crypto.randomUUID(),
      folder = (await folderOf(owner, owner.memberId)).id,
      { storageKey, key } = await store(Buffer.from(PDF, 'base64'));
    await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
      await db()
        .insertInto('healthDocuments')
        .values({ id, memberId: owner.memberId, documentType: 'other' })
        .execute();
      await db()
        .insertInto('documents')
        .values({
          id,
          folderId: folder,
          healthDocumentId: id,
          name: 'moved.pdf',
          kind: 'health',
          mime: 'application/pdf',
          sizeBytes: 1,
          storageKey,
          keySealed: seal(key, `health_documents.key:${id}`),
        })
        .execute();
      await db().insertInto('filesToReseal').values({ documentId: id, sealedAs: 'health_documents.key' }).execute();
    });
    expect(await resealMovedFiles()).toBe(1);
    expect(await resealMovedFiles()).toBe(0);
    const sealed = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().selectFrom('documents').select('keySealed').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(openSealed(sealed.keySealed, `documents.key:${id}`)).toEqual(key);
    expect((await run(owner, 'health.download_document', { id })).contentBase64).toBe(PDF);
  });
});

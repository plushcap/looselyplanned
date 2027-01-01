import { addDays, judge } from '@lp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { store } from '../services/files.ts';
import { resealMovedFiles, retention } from '../services/jobs.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';

// Health: everyone in the household works with everyone's records, as does an agent given Healthcare.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
let ldl: string, hdl: string;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [await addMember(owner, 'Ash'), await addMember(owner, 'Tee'), await addMember(owner, 'Kit')];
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
  let mine: string;
  beforeAll(async () => {
    mine = (await run(adult, 'health.save_test', { collectedOn: '2026-03-01' })).id;
    await run(owner, 'health.save_test', { memberId: teen.memberId, collectedOn: '2026-03-02' });
  });
  it('shows and lets everyone change each person’s records, an agent given Healthcare too', async () => {
    const agent = await agentFor(adult, ['health:write']);
    for (const who of [owner, teen, kid, agent]) {
      expect((await run(who, 'health.get_test', { id: mine })).id).toBe(mine);
      expect((await run(who, 'health.people')).length).toBe(4);
      await run(who, 'health.save_test', { id: mine, name: 'Annual' });
    }
    const reader = await agentFor(adult, ['health:read']);
    await refused(run(reader, 'health.save_test', { collectedOn: '2026-05-01' }));
    const none = await agentFor(adult, ['tasks:read']);
    await refused(run(none, 'health.list_tests'));
    // The database agrees, whatever the code asks.
    const seen = (scopes: string[]) =>
      withScope({ kind: 'member', householdId: adult.householdId, memberId: adult.memberId, agentScopes: scopes }, () =>
        db().selectFrom('healthTests').select('memberId').execute(),
      );
    expect(await seen(none.agent!.scopes)).toEqual([]);
    expect(new Set((await seen(reader.agent!.scopes)).map((r) => r.memberId)).size).toBeGreaterThan(1);
  });
  it('keeps a result on its draw', async () => {
    const a = (await run(owner, 'health.save_test', { collectedOn: '2026-03-06' })).id;
    const b = (await run(owner, 'health.save_test', { collectedOn: '2026-03-07' })).id;
    const r = (await run(owner, 'health.save_result', { testId: a, biomarkerId: hdl, value: 60 })).id;
    await refused(run(owner, 'health.save_result', { id: r, testId: b, value: 61 }), 400);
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
    await refused(run(owner, 'notes.save', { notedOn: '2026-06-02', body: 'x', testId: ours, biomarkerId: ldl }), 400);
    await refused(run(owner, 'notes.save', { notedOn: '2026-06-02', body: 'x', testId: theirs }), 400);
    await run(owner, 'notes.save', {
      notedOn: '2026-06-02',
      noteType: 'question_for_doctor',
      body: 'Ask about the LDL',
      biomarkerId: ldl,
    });
    expect((await run(owner, 'health.summary')).questions.map((q: any) => q.body)).toEqual(['Ask about the LDL']);
    // Moving a note to another record lets go of the first.
    const moved = (await run(owner, 'notes.save', { notedOn: '2026-06-02', body: 'y', testId: ours })).id;
    await run(owner, 'notes.save', { id: moved, biomarkerId: ldl });
    const n = (await run(owner, 'notes.list')).find((x: any) => x.id === moved);
    expect([n.testId, n.biomarkerId]).toEqual([null, ldl]);
  });
  it('keep their file sealed', async () => {
    const t = (await run(owner, 'health.save_test', { collectedOn: '2026-06-03' })).id;
    const d = await run(owner, 'health.upload_document', {
      name: 'labs.pdf',
      documentType: 'lab_report',
      datedOn: '2026-06-03',
      records: [{ type: 'test', id: t }],
      contentBase64: PDF,
    });
    expect((await run(adult, 'health.download_document', { id: d.id })).contentBase64).toBe(PDF);
    expect((await run(owner, 'health.get_test', { id: t })).documents.map((x: any) => x.name)).toEqual(['labs.pdf']);
    // In Documents, in the person's Health folder.
    const [found] = (await run(owner, 'documents.search', { search: 'labs' })).files;
    expect([found.id, found.kind]).toEqual([d.id, 'health']);
    expect((await run(owner, 'documents.folder', { id: found.folderId })).folder.healthMemberId).toBe(owner.memberId);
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
        .updateTable('documents')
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
      await db().selectFrom('documents').select('id').where('id', '=', d.id).execute(),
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
  it('keeps a folder for each person under Health, which takes their name', async () => {
    const names = async (who: Ctx) =>
      (await run(who, 'documents.folder', { id: (await healthRoot(who)).id })).folders.map((f: any) => f.name).sort();
    expect(await names(owner)).toEqual(['Ash', 'Kit', 'Olive', 'Tee']);
    // A person's new folder comes with them, and takes their new name.
    await run(owner, 'members.create', { name: 'Neo' });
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
    expect([listed.documentType, listed.folderId]).toEqual(['other', dentist]);
    expect((await run(adult, 'health.download_document', { id: f.id })).contentBase64).toBe(PDF);
  });
  it('makes a file a health file by the folder it is in, and an ordinary one again', async () => {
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
    const draw = (await run(owner, 'health.save_test', { collectedOn: '2026-06-09' })).id;
    await run(owner, 'health.update_document', { id: f.id, records: [{ type: 'test', id: draw }] });
    const theirs = async (who: Ctx) =>
      (await run(who, 'health.list_documents', { memberId: who.memberId })).find((x: any) => x.id === f.id);
    // Someone else's now, and about none of the first one's records.
    await run(owner, 'documents.update', { id: f.id, folderId: (await folderOf(owner, adult.memberId)).id });
    expect(await theirs(owner)).toBeUndefined();
    expect(await theirs(adult)).toMatchObject({ documentType: 'eye_exam', records: [] });
    await run(owner, 'documents.move', { ids: [f.id], folderId: null });
    expect(await theirs(adult)).toBeUndefined();
    await refused(run(owner, 'health.download_document', { id: f.id }), 404);
    await run(owner, 'documents.move', { ids: [f.id], folderId: sub });
    expect(await theirs(owner)).toMatchObject({ name: 'Eye exam.pdf', documentType: 'other' });
    await refused(run(owner, 'health.update_document', { id: f.id, folderId: (await healthRoot(owner)).id }), 400);
    await refused(run(owner, 'documents.update', { id: f.id, kind: 'receipt' }), 400);
    const agent = await agentFor(owner),
      plain = await run(owner, 'documents.upload', { name: 'manual.pdf', contentBase64: PDF });
    await refused(run(agent, 'documents.update', { id: plain.id, folderId: sub }));
    // Deleting it in Documents deletes it from Health.
    await run(owner, 'documents.delete', { id: f.id });
    expect((await run(owner, 'health.list_documents')).map((x: any) => x.id)).not.toContain(f.id);
  });
  it('leaves a person’s Health folder, and deletes in it, to a client that may change health', async () => {
    const mine = (await folderOf(owner, owner.memberId)).id;
    const sub = (await run(owner, 'documents.create_folder', { name: 'Labs', parentId: mine })).id;
    const f = await run(owner, 'health.upload_document', {
      name: 'cbc.pdf',
      documentType: 'other',
      contentBase64: PDF,
    });
    const viewer = await agentFor(adult, ['health:read', 'documents:write']);
    await refused(run(viewer, 'documents.create_folder', { name: 'x', parentId: mine }));
    await refused(run(viewer, 'documents.rename_folder', { id: sub, name: 'x' }));
    await refused(
      run({ ...viewer, approved: { memberId: adult.memberId, reason: '' } } as Ctx, 'documents.delete', { id: f.id }),
      403,
    );
    expect((await run(owner, 'health.list_documents')).map((x: any) => x.id)).toContain(f.id);
    // A deleted folder takes nothing new.
    await run(owner, 'documents.delete_folder', { id: sub });
    await refused(run(owner, 'documents.update', { id: f.id, folderId: sub }), 404);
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
      { storageKey, key } = await as(owner, () => store(Buffer.from(PDF, 'base64')));
    await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
      await db()
        .insertInto('documents')
        .values({
          id,
          folderId: folder,
          healthMemberId: owner.memberId,
          documentType: 'other',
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

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { runAction } from '../core/action.ts';
import { registry } from '../actions/registry.ts';
import { addMember, freshHousehold } from '../test/helpers.ts';
import { importCoralbaseHealth, readExport } from './coralbase-health.ts';

// A made-up export in Coralbase's shape: every name, number and id here is invented.
const u = (n: number) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const stamp = {
  tenant_id: null,
  created_at: '2026-08-31T18:53:21-04:00',
  updated_at: '2026-08-31T18:53:21-04:00',
  deleted_at: null,
};
const EXPORT = {
  core_person: [
    { id: u(1), key: 'pat', full_name: 'Pat Example', biological_sex: 'male', relationship: 'self' },
    { id: u(2), key: 'sam', full_name: 'Sam Example', biological_sex: 'female', relationship: 'spouse' },
  ],
  health_provider: [
    {
      id: u(10),
      key: 'shore-medical',
      name: 'Shore Medical',
      kind: 'clinic',
      address: '1 Main St',
      city: 'Folly Beach',
      state: 'SC',
      postal_code: '29439',
      phone: '843-555-0100',
      aliases: null,
      active: true,
    },
    { id: u(11), key: 'jo-rivera', name: 'Jo Rivera', kind: 'physician', organization: 'Shore Medical', active: true },
    {
      id: u(12),
      key: 'acme-lab',
      name: 'Acme Lab',
      kind: 'performing_lab',
      clia_number: '99D0000000',
      aliases: ['ACME'],
      active: true,
    },
    { id: u(13), key: 'ring', name: 'Smart ring', kind: 'device', active: true },
  ],
  health_loinc: [
    {
      id: u(20),
      code: '13457-7',
      component: 'Cholesterol.in LDL',
      long_common_name: 'LDL cholesterol (calc)',
      status: 'ACTIVE',
      release_version: '2.83',
    },
  ],
  health_biomarker: [
    {
      id: u(30),
      key: 'ldl-cholesterol',
      name: 'LDL Cholesterol',
      loinc_code: '13457-7',
      domain: 'blood',
      category: 'lipids',
      value_type: 'calculated',
      canonical_unit: 'mg/dL',
      unit_conversions: { 'mmol/L': 38.67 },
      cadence: 'episodic',
      direction: 'lower_is_better',
      conventional_high: '99.0000',
      default_optimal_high: '80.0000',
      aliases: ['LDL-C'],
      influenced_by: null,
      description: null,
      active: true,
    },
  ],
  health_medication: [
    {
      id: u(40),
      key: 'fish-oil',
      name: 'Fish Oil',
      kind: 'supplement',
      affects_biomarkers: ['ldl-cholesterol'],
      label_serving_count: '2.0000',
      label_serving_unit: 'softgels',
      why_taken: null,
      active: true,
    },
  ],
  health_medication_ingredient: [
    {
      id: u(41),
      medication: u(40),
      name: 'EPA',
      amount: '650.0000',
      unit: 'mg',
      category: 'fatty_acid',
      is_active_ingredient: true,
    },
  ],
  health_test: [
    {
      id: u(50),
      person: u(1),
      collection_date: '2026-07-10',
      collection_time: '09:44:00',
      test_name: 'Annual panel',
      performing_lab: u(12),
      ordering_provider: u(11),
      accession_number: 'X0001',
      specimen_type: 'serum',
      fasting: true,
      source_type: 'clinical_lab',
      status: 'final',
      notes: null,
    },
  ],
  health_result: [
    {
      id: u(60),
      test: u(50),
      biomarker: u(30),
      person: u(1),
      collection_date: '2026-07-10',
      value_numeric: '157.0000',
      unit: 'mg/dL',
      value_canonical: '157.0000',
      canonical_unit: 'mg/dL',
      ref_high: '99.0000',
      ref_text: '<100',
      lab_flag: 'high',
      in_lab_range: false,
      is_calculated: true,
    },
  ],
  health_biomarker_target: [],
  health_medication_course: [
    {
      id: u(70),
      person: u(1),
      medication: u(40),
      started_on: '2026-07-01',
      ended_on: '2026-08-31',
      daily_dose: '1125.0000',
      dose_unit: 'mg',
      status: 'superseded',
      is_as_needed: false,
    },
    {
      id: u(71),
      person: u(1),
      medication: u(40),
      started_on: '2026-09-01',
      daily_dose: '2250.0000',
      dose_unit: 'mg',
      status: 'active',
      is_as_needed: false,
    },
  ],
  health_vision_prescription: [
    {
      id: u(80),
      person: u(2),
      eye: 'left',
      exam_date: '2026-07-22',
      rx_type: 'spectacles',
      sphere: '-1.2500',
      cylinder: '-0.7500',
      axis: 175,
      prism_horizontal: '1.0000',
      base_horizontal: 'In',
      provider: u(10),
    },
  ],
  health_note: [
    {
      id: u(90),
      person: u(1),
      noted_on: '2026-07-12',
      note_type: 'question_for_doctor',
      body: 'Ask about the LDL',
      test: u(50),
      status: 'open',
      tags: ['lipids'],
    },
  ],
  health_document: [
    {
      id: u(100),
      person: u(1),
      file: u(101),
      document_type: 'lab_report',
      document_date: '2026-07-10',
      title: 'Annual panel',
      source_document: 'panel.pdf',
      test: u(50),
      is_primary: true,
    },
    {
      id: u(102),
      person: u(2),
      file: u(103),
      document_type: 'eye_exam',
      document_date: '2026-07-22',
      vision_prescription: u(80),
    },
  ],
};
const withStamps = Object.fromEntries(
  Object.entries(EXPORT).map(([t, rows]) => [t, rows.map((r) => ({ ...stamp, ...r }))]),
);

let owner: Ctx, sam: Ctx, dir: string;
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  sam = await addMember(owner, 'Sam', 'adult');
  dir = await mkdtemp(join(tmpdir(), 'coralbase-'));
  for (const [t, rows] of Object.entries(withStamps))
    // Half the tables as the export tool answers, half as the bare list.
    await writeFile(
      join(dir, `${t}.json`),
      JSON.stringify(t.length % 2 ? { table: t, content: JSON.stringify(rows, null, 2) } : rows),
    );
  await writeFile(join(dir, 'mapping.json'), JSON.stringify({ people: { pat: 'Olive', sam: 'Sam' } }));
  await mkdir(join(dir, 'files'));
  await writeFile(join(dir, 'files', `${u(101)}.pdf`), '%PDF-1.4\n%%EOF\n');
});
const importAs = (ctx: Ctx) =>
  withScope({ kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId }, async () => {
    const { data, mapping, files } = await readExport(dir);
    return importCoralbaseHealth(ctx, data, mapping, files);
  });

describe('importing from Coralbase', () => {
  it('brings every record over with its id, and makes contacts for the providers', async () => {
    const r = await importAs(owner);
    expect(r.added).toEqual({
      providers: 4,
      healthLoinc: 1,
      healthBiomarkers: 1,
      healthMedications: 1,
      healthMedicationIngredients: 1,
      healthTests: 1,
      healthResults: 1,
      healthMedicationCourses: 2,
      healthVisionPrescriptions: 1,
      healthNotes: 1,
      healthDocuments: 1,
    });
    expect(r.contactsMade).toBe(3);
    expect(r.problems).toEqual([`The file for document ${u(102)} isn't in the export: skipped.`]);
    const run = (name: string, input: unknown = {}): Promise<any> => runAction(registry, owner, name, input);
    const t = await run('health.get_test', { id: u(50) });
    expect([t.performingLab, t.orderingProvider, t.collectedTime]).toEqual(['Acme Lab', 'Jo Rivera', '09:44:00']);
    expect(t.results.map((x: any) => [x.value, x.status])).toEqual([[157, 'out_of_range']]);
    expect(t.documents.map((d: any) => d.name)).toEqual(['panel.pdf']);
    const g = await run('health.get_biomarker', { key: 'ldl-cholesterol' });
    expect(g.courses.map((c: any) => c.dailyDose)).toEqual([1125, 2250]);
    expect(g.loinc.longCommonName).toBe('LDL cholesterol (calc)');
    const sam = (await run('health.people')).find((p: any) => p.name === 'Sam');
    expect(sam.biologicalSex).toBe('female');
    expect((await run('health.list_vision', { memberId: sam.id }))[0]).toMatchObject({
      baseHorizontal: 'in',
      sphere: -1.25,
    });
    // The doctor works at the clinic, whose address and phone are on its contact.
    const jo = await run('contacts.get', { key: 'jo-rivera' });
    expect(jo.jobs?.[0]?.organizationName ?? jo.employment?.[0]?.organizationName ?? JSON.stringify(jo)).toMatch(
      /Shore Medical/,
    );
    const shore = await run('contacts.get', { key: 'shore-medical' });
    expect(JSON.stringify(shore)).toMatch(/Folly Beach/);
  });
  it('adds nothing twice', async () => {
    const r = await importAs(owner);
    expect(r.added).toEqual({});
    expect(r.contactsMade).toBe(0);
    expect(r.kept['healthResults']).toBe(1);
  });
  it('adds nothing twice when what it brought is hidden from whoever runs it again', async () => {
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().updateTable('healthTests').set({ visibility: 'only_me' }).where('id', '=', u(50)).execute(),
    );
    const r = await importAs(sam);
    expect(r.added).toEqual({});
    expect(r.kept['healthResults']).toBe(1);
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().updateTable('healthTests').set({ visibility: 'person_and_adults' }).where('id', '=', u(50)).execute(),
    );
  });
  it('never brings back what was deleted, for good too, and keeps a note as private as its draw', async () => {
    const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
    const notes = () => system(() => db().selectFrom('healthNotes').select(['id', 'visibility']).execute());
    const [note] = await notes();
    await system(() => db().deleteFrom('healthNotes').where('id', '=', note!.id).execute());
    expect((await importAs(owner)).added).toEqual({});
    expect(await notes()).toEqual([]);
    // One that never came yet, on a draw since made private, is private too.
    await system(async () => {
      await db().deleteFrom('healthImportedRecords').where('recordId', '=', note!.id).execute();
      await db().updateTable('healthTests').set({ visibility: 'adults' }).where('id', '=', u(50)).execute();
    });
    expect((await importAs(owner)).added).toEqual({ healthNotes: 1 });
    expect((await notes())[0]!.visibility).toBe('adults');
    // On a draw that was deleted it has no place, and whoever runs this is told.
    await system(async () => {
      await db().deleteFrom('healthNotes').where('id', '=', note!.id).execute();
      await db().deleteFrom('healthImportedRecords').where('recordId', '=', note!.id).execute();
      await db().updateTable('healthTests').set({ deletedAt: new Date() }).where('id', '=', u(50)).execute();
    });
    const r = await importAs(owner);
    expect(r.added).toEqual({});
    expect(r.kept['healthNotes']).toBeUndefined();
    expect(r.problems).toContain(`Note ${note!.id} belongs to a record that can't take it here: left out.`);
    await system(() => db().updateTable('healthTests').set({ deletedAt: null }).where('id', '=', u(50)).execute());
    await system(() =>
      db().updateTable('healthTests').set({ visibility: 'person_and_adults' }).where('id', '=', u(50)).execute(),
    );
  });
  it('refuses a person the mapping names who isn’t here, and keeps nothing', async () => {
    await writeFile(join(dir, 'mapping.json'), JSON.stringify({ people: { pat: 'Olive', sam: 'Nobody' } }));
    await expect(importAs(owner)).rejects.toMatchObject({ status: 400 });
    await writeFile(join(dir, 'mapping.json'), JSON.stringify({ people: { pat: 'Olive', sam: 'Sam' } }));
    const n = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().selectFrom('healthTests').select('id').execute(),
    );
    expect(n.length).toBe(1);
  });
});

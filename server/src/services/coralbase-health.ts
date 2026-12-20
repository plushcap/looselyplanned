/**
 * Brings health records over from a Coralbase "Health Care" export: one JSON file per table, as Coralbase's export
 * writes it, and the documents' files by their Coralbase file id. Every record keeps its Coralbase id, so a second run
 * adds only what the first didn't, and anything here traces back to its source.
 *
 * People are matched to members by the names a mapping gives. Labs, clinics and doctors become contacts as well
 * (found again by their Coralbase id), unless the mapping names a contact that already is one.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { registry } from '../actions/registry.ts';
import type { Ctx } from '../core/context.ts';
import { seal } from '../core/crypto.ts';
import { invalid } from '../core/errors.ts';
import { db, onRollback } from '../db/db.ts';
import { discard, prepareUpload, store } from './files.ts';

type Row = Record<string, unknown>;
const TABLES = [
  'core_person',
  'health_provider',
  'health_loinc',
  'health_biomarker',
  'health_medication',
  'health_medication_ingredient',
  'health_test',
  'health_result',
  'health_biomarker_target',
  'health_medication_course',
  'health_vision_prescription',
  'health_note',
  'health_document',
] as const;
type Table = (typeof TABLES)[number];
export type Export = Record<Table, Row[]>;

export const mappingSchema = z.strictObject({
  /** Coralbase person key → the member's name here. */
  people: z.record(z.string(), z.string().min(1)),
  /** Coralbase provider key → the key of a contact here that already is that provider. */
  contacts: z.record(z.string(), z.string().min(1)).optional(),
});
export type Mapping = z.infer<typeof mappingSchema>;

/** Reads an export folder: <table>.json for each table, mapping.json, and files/<file id>. */
export async function readExport(dir: string): Promise<{ data: Export; mapping: Mapping; files: Map<string, Buffer> }> {
  const data = {} as Export;
  for (const t of TABLES) {
    const raw: unknown = JSON.parse(await readFile(join(dir, `${t}.json`), 'utf8').catch(() => '[]'));
    // Coralbase's export answers { content: "<json>" }; a saved content is the array itself.
    const rows =
      raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Row)['content'] === 'string'
        ? (JSON.parse((raw as { content: string }).content) as unknown)
        : raw;
    if (!Array.isArray(rows)) throw invalid(`${t}.json holds no list of rows.`);
    data[t] = rows as Row[];
  }
  const mapping = mappingSchema.parse(JSON.parse(await readFile(join(dir, 'mapping.json'), 'utf8')));
  const files = new Map<string, Buffer>();
  for (const f of await readdir(join(dir, 'files')).catch(() => [] as string[]))
    files.set(f.replace(/\.[a-z0-9]+$/i, ''), await readFile(join(dir, 'files', f)));
  return { data, mapping, files };
}

const camel = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
/** A Coralbase row as columns here: renamed, references to the person resolved, empty values left to their defaults. */
function columns(row: Row, rename: Record<string, string>, people: Map<string, string>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (['tenant_id', 'updated_at', 'deleted_at', 'created_by', 'updated_by', 'version'].includes(k)) continue;
    if (v === null || v === undefined) continue;
    if (k === 'person') {
      const m = people.get(v as string);
      if (!m) throw invalid(`A record belongs to a person the mapping doesn't name (${String(v)}).`);
      out['memberId'] = m;
      continue;
    }
    if (k in rename) {
      if (rename[k]) out[rename[k]] = v;
      continue;
    }
    out[camel(k)] = Array.isArray(v) || typeof v !== 'object' ? v : JSON.stringify(v);
  }
  return out;
}
const RENAME: Partial<Record<Table, Record<string, string>>> = {
  health_provider: {
    organization: '',
    address: '',
    city: '',
    state: '',
    postal_code: '',
    phone: '',
  },
  health_medication_ingredient: { medication: 'medicationId', biomarker: 'biomarkerId' },
  health_test: {
    collection_date: 'collectedOn',
    collection_time: 'collectedTime',
    order_date: 'orderedOn',
    reported_date: 'reportedOn',
    test_name: 'name',
    performing_lab: 'performingLabId',
    ordering_provider: 'orderingProviderId',
  },
  health_result: { test: 'testId', biomarker: 'biomarkerId', collection_date: '' },
  health_biomarker_target: { biomarker: 'biomarkerId', effective_from: 'startsOn', effective_to: 'endsOn' },
  health_medication_course: { medication: 'medicationId', prescriber: 'prescriberId', prescribed_date: 'prescribedOn' },
  health_vision_prescription: { exam_date: 'examinedOn', provider: 'providerId' },
  health_note: {
    biomarker: 'biomarkerId',
    test: 'testId',
    result: 'resultId',
    medication: 'medicationId',
    medication_course: 'medicationCourseId',
    vision_prescription: 'visionPrescriptionId',
    provider: 'providerId',
  },
  health_document: {
    file: '',
    document_date: 'datedOn',
    test: 'testId',
    vision_prescription: 'visionPrescriptionId',
    medication_course: 'medicationCourseId',
  },
};
const TARGET = {
  health_loinc: 'healthLoinc',
  health_biomarker: 'healthBiomarkers',
  health_medication: 'healthMedications',
  health_medication_ingredient: 'healthMedicationIngredients',
  health_test: 'healthTests',
  health_result: 'healthResults',
  health_biomarker_target: 'healthBiomarkerTargets',
  health_medication_course: 'healthMedicationCourses',
  health_vision_prescription: 'healthVisionPrescriptions',
  health_note: 'healthNotes',
} as const;

export interface ImportReport {
  added: Record<string, number>;
  kept: Record<string, number>;
  contactsMade: number;
  problems: string[];
}

/**
 * Imports inside the caller's transaction, as the person the context is: row-level security applies as it does in
 * the app, so it brings over only what that person may keep. One failure undoes the whole import.
 */
export async function importCoralbaseHealth(
  ctx: Ctx,
  data: Export,
  mapping: Mapping,
  files: Map<string, Buffer>,
): Promise<ImportReport> {
  const report: ImportReport = { added: {}, kept: {}, contactsMade: 0, problems: [] };
  const count = (t: string, added: boolean) => {
    const into = added ? report.added : report.kept;
    into[t] = (into[t] ?? 0) + 1;
  };
  const call = async (name: string, input: unknown): Promise<{ id: string }> => {
    const a = registry[name]!;
    return (await a.run(ctx, a.input.parse(input))) as { id: string };
  };

  // People.
  const members = await db().selectFrom('members').select(['id', 'name']).where('deletedAt', 'is', null).execute();
  const people = new Map<string, string>();
  for (const p of data.core_person) {
    const wanted = mapping.people[p['key'] as string];
    if (!wanted) continue;
    const m = members.filter((x) => x.name.toLowerCase() === wanted.toLowerCase());
    if (m.length !== 1)
      throw invalid(`The mapping names ${wanted}, who is ${m.length ? 'more than one' : 'no'} member here.`);
    people.set(p['id'] as string, m[0]!.id);
    const sex = p['biological_sex'];
    if (typeof sex === 'string')
      await db()
        .insertInto('memberProfiles')
        .values({ memberId: m[0]!.id, biologicalSex: sex })
        .onConflict((oc) =>
          oc.column('memberId').doUpdateSet({ biologicalSex: sex }).where('memberProfiles.biologicalSex', 'is', null),
        )
        .execute();
  }

  // Providers, and the contacts that hold their address and phone.
  const orgByName = new Map<string, string>();
  const contactFor = async (p: Row): Promise<string | null> => {
    const kind = p['kind'] as string;
    if (kind === 'device' || kind === 'self') return null;
    const mapped = mapping.contacts?.[p['key'] as string];
    if (mapped) {
      const c = await db()
        .selectFrom('contacts')
        .select('id')
        .where('key', '=', mapped)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!c) throw invalid(`The mapping names a contact, ${mapped}, that isn't here.`);
      return c.id;
    }
    const known = await db()
      .selectFrom('contacts')
      .select('id')
      .where('source', '=', 'import')
      .where('sourceRef', '=', `coralbase:${p['id'] as string}`)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (known) return known.id;
    const name = p['name'] as string;
    const person = kind === 'physician';
    const parts = name.replace(/^dr\.?\s+/i, '').split(/\s+/);
    const c = await call('contacts.create', {
      kind: person ? 'person' : 'organization',
      ...(person
        ? { prefix: 'Dr.', firstName: parts.slice(0, -1).join(' ') || null, lastName: parts.at(-1) ?? name }
        : { displayName: name }),
      tags: ['medical'],
      source: 'import',
      sourceRef: `coralbase:${p['id'] as string}`,
      ...(p['phone'] ? { methods: [{ kind: 'phone', value: p['phone'], label: 'Office' }] } : {}),
    });
    report.contactsMade++;
    if (p['address'] || p['city'])
      await call('contacts.add_address', {
        contactId: c.id,
        label: 'Office',
        street: (p['address'] as string | null) ?? '',
        city: (p['city'] as string | null) ?? '',
        region: (p['state'] as string | null) ?? '',
        postalCode: (p['postal_code'] as string | null) ?? '',
        country: 'US',
        isPrimary: true,
      });
    return c.id;
  };
  // Organizations first, so a doctor can be put at their practice.
  const providers = [...data.health_provider].sort(
    (a, b) => Number(a['kind'] === 'physician') - Number(b['kind'] === 'physician'),
  );
  for (const p of providers) {
    const exists = await db()
      .selectFrom('healthProviders')
      .select(['id', 'contactId'])
      .where('id', '=', p['id'] as string)
      .executeTakeFirst();
    if (exists) {
      count('providers', false);
      if (exists.contactId && p['kind'] !== 'physician')
        orgByName.set((p['name'] as string).toLowerCase(), exists.contactId);
      continue;
    }
    const contactId = await contactFor(p);
    if (contactId && p['kind'] !== 'physician') orgByName.set((p['name'] as string).toLowerCase(), contactId);
    const org = typeof p['organization'] === 'string' ? orgByName.get(p['organization'].toLowerCase()) : undefined;
    if (contactId && p['kind'] === 'physician' && org && !mapping.contacts?.[p['key'] as string])
      await call('contacts.add_job', { contactId, organizationId: org, isCurrent: true });
    else if (p['kind'] === 'physician' && p['organization'] && !org)
      report.problems.push(
        `${p['name'] as string} works at ${p['organization'] as string}, which isn't a provider: not linked.`,
      );
    await db()
      .insertInto('healthProviders')
      .values({ ...columns(p, RENAME.health_provider!, people), contactId } as never)
      .execute();
    count('providers', true);
  }

  // Catalogues, then each person's records, in the order their references need.
  for (const t of Object.keys(TARGET) as (keyof typeof TARGET)[]) {
    for (const row of data[t]) {
      const values = columns(row, RENAME[t] ?? {}, people);
      if (t === 'health_vision_prescription')
        for (const k of ['baseHorizontal', 'baseVertical'])
          if (typeof values[k] === 'string') values[k] = (values[k] as string).toLowerCase();
      if (t === 'health_result') {
        const test = data.health_test.find((x) => x['id'] === row['test']);
        if (test && test['collection_date'] !== row['collection_date'])
          report.problems.push(`Result ${row['id'] as string} is dated apart from its draw: the draw's date is kept.`);
      }
      const added = await db()
        .insertInto(TARGET[t])
        .values(values as never)
        .onConflict((oc) => oc.column('id').doNothing())
        .returning('id')
        .executeTakeFirst();
      count(TARGET[t], !!added);
    }
  }

  // Documents, with their files sealed as any other.
  for (const row of data.health_document) {
    if (
      await db()
        .selectFrom('healthDocuments')
        .select('id')
        .where('id', '=', row['id'] as string)
        .executeTakeFirst()
    ) {
      count('healthDocuments', false);
      continue;
    }
    const plain = files.get(row['file'] as string);
    if (!plain) {
      report.problems.push(`The file for document ${row['id'] as string} isn't in the export: skipped.`);
      continue;
    }
    const { bytes, mime } = await prepareUpload(plain);
    const { storageKey, key } = await store(bytes);
    onRollback(() => discard(storageKey));
    const documentId = row['id'] as string;
    const name =
      (row['source_document'] as string | null) ??
      `${(row['title'] as string | null) ?? 'Document'}${mime === 'application/pdf' ? '.pdf' : ''}`;
    await db()
      .insertInto('healthDocuments')
      .values({
        ...columns(row, RENAME.health_document!, people),
        id: documentId,
        name: name.slice(0, 200),
        mime,
        sizeBytes: bytes.length,
        storageKey,
        keySealed: seal(key, `health_documents.key:${documentId}`),
      } as never)
      .execute();
    count('healthDocuments', true);
  }
  return report;
}

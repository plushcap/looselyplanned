import { randomUUID } from 'node:crypto';
import {
  BIOMARKER_CATEGORIES,
  BIOMARKER_DOMAINS,
  CONDITION_STATUSES,
  COURSE_STATUSES,
  DIRECTIONS,
  FITNESS_DOMAINS,
  HEALTH_DOCUMENT_TYPES,
  MEDICATION_KINDS,
  NOTE_STATUSES,
  NOTE_TYPES,
  PROVIDER_KINDS,
  ROUTES,
  RX_TYPES,
  SOURCE_TYPES,
  SPECIMEN_TYPES,
  addDays,
  isFitness,
  judge,
  inUnit,
  resultIn,
  sameUnit,
  type Range,
} from '@lp/shared';
import { sql, type ExpressionBuilder, type RawBuilder } from 'kysely';
import { z } from 'zod';
import {
  action,
  asksPerson,
  asksToShare,
  drops,
  byId,
  date,
  given,
  id,
  like,
  name,
  page,
  text,
  type Asks,
} from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import type { DB } from '../db/schema.generated.ts';
import { load, prepareUpload, store, type Upload } from '../services/files.ts';
import { ensureFolder, healthPersonOf, holdFolders } from '../services/folders.ts';
import { insertContact, slugify } from './contacts.ts';
import { holdContacts, providersInUse } from '../services/providers.ts';
import { keptFromPerson } from '../services/readers.ts';

// ── Inputs ────────────────────────────────────────────────────────────────────────────

export const visibility = z.enum(['everyone', 'adults', 'person_and_adults', 'only_me']);
export type Visibility = z.infer<typeof visibility>;
export const key = z
  .string()
  .regex(/^[a-z0-9]+([_-][a-z0-9]+)*$/, 'Use lowercase letters, numbers and hyphens.')
  .max(80);
export const opt = (max: number) => z.string().trim().max(max).nullable().optional();
export const notes = z.string().max(10_000).optional();
const decimal = z.number().finite().min(-1e9).max(1e9);
const optNum = decimal.nullable().optional();
const list = (max: number, each = 200) => z.array(z.string().trim().min(1).max(each)).max(max).optional();
const comparator = z.enum(['lt', 'lte', 'gt', 'gte', 'eq']);
const route = z.enum(ROUTES);
/** The values of a shared label map, for z.enum. */
export const keys = <T extends Record<string, string>>(o: T) =>
  Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];
export const person = { memberId: id.optional().describe('Whose health. Leave it out for your own.') };

/** numeric arrives as text, so it keeps every digit; the app works in numbers. */
export const num = (v: string | number | null | undefined): number | null =>
  v === null || v === undefined || v === '' ? null : Number(v);

// ── Who and what ──────────────────────────────────────────────────────────────────────

/**
 * Whether the caller works with this person's health: their own, anyone's for an adult in the app, and otherwise (an
 * agent, or a Teen) that of whoever gave it to them on their page in Family. The policies hold the same.
 */
async function requireReach(ctx: Ctx, memberId: string): Promise<void> {
  if (memberId === ctx.memberId || (!ctx.agent && ctx.access.health !== 'own')) return;
  const { rows } = await sql<{ given: boolean }>`select given_health(${memberId}) as given`.execute(db());
  if (rows[0]?.given) return;
  throw forbidden(
    ctx.agent
      ? `This agent may not work with that person’s health. Their page in Family can allow ${ctx.memberName}.`
      : 'You see only your own health, and that of people who gave you access on their page in Family.',
  );
}
/** The person a call is about: the caller unless named. */
export async function personOf(ctx: Ctx, memberId: string | undefined): Promise<string> {
  const who = memberId ?? ctx.memberId;
  await requireReach(ctx, who);
  if (
    !(await db()
      .selectFrom('members')
      .select('id')
      .where('id', '=', who)
      .where('deletedAt', 'is', null)
      .executeTakeFirst())
  )
    throw notFound('person');
  return who;
}

export type Record_ =
  | 'healthTests'
  | 'healthBiomarkerTargets'
  | 'healthMedicationCourses'
  | 'healthVisionPrescriptions'
  | 'healthConditions'
  | 'healthNotes'
  | 'healthDocuments'
  | 'healthVisits'
  | 'healthCareTeam'
  | 'healthInsurance';
const TABLE: Record<Record_, string> = {
  healthTests: 'health_tests',
  healthBiomarkerTargets: 'health_biomarker_targets',
  healthMedicationCourses: 'health_medication_courses',
  healthVisionPrescriptions: 'health_vision_prescriptions',
  healthConditions: 'health_conditions',
  healthNotes: 'health_notes',
  healthDocuments: 'health_documents',
  healthVisits: 'health_visits',
  healthCareTeam: 'health_care_team',
  healthInsurance: 'health_insurance',
};
const SOFT = new Set<Record_>([
  'healthTests',
  'healthMedicationCourses',
  'healthVisionPrescriptions',
  'healthConditions',
  'healthNotes',
  'healthDocuments',
  'healthVisits',
  'healthInsurance',
]);
/** A record as it is now: who sees it, whose it is, and who added it. A target doesn't say that. */
export interface Stored {
  memberId: string;
  visibility: Visibility;
  createdBy: string | null;
}
/** One of a person's records, as far as the caller sees it. */
export async function recordOf(t: Record_, rid: string): Promise<Stored> {
  const row = (
    await sql<Stored>`select member_id as "memberId", visibility,
      ${t === 'healthBiomarkerTargets' ? sql`null::uuid` : sql`created_by`} as "createdBy" from ${sql.table(TABLE[t])}
      where id = ${rid}${SOFT.has(t) ? sql` and deleted_at is null` : sql``}`.execute(db())
  ).rows[0];
  if (!row) throw notFound('record');
  return row;
}
/** Making a private record seen by others is its person's to decide, as it is everywhere. */
export const shares =
  (t: Record_) =>
  async (
    ctx: Ctx,
    i: Targets & { id?: string | undefined; visibility?: Visibility | undefined; records?: FileRecord[] | undefined },
  ): Promise<Asks | null> => {
    if (!i.id) return null;
    const was = await recordOf(t, i.id),
      // What it is put on may hide it too.
      to = await (i.records ? privateWithAll(i.records, i.visibility, was) : privateWith(i, i.visibility, was));
    if (!to) return null;
    if (isWider(was.visibility, to)) return drops('Hides this record, with what is on it, from people who see it now.');
    if (!asksToShare(ctx)) return null;
    // Any wider than it is, whoever's it is: what the adults keep from someone is theirs to show, not an agent's.
    return isWider(to, was.visibility) ? asksPerson('Shows this record to more people than see it now.') : null;
  };
export const ownRecord =
  (t: Record_) =>
  async (ctx: Ctx, i: { id?: string | undefined; memberId?: string | undefined }): Promise<boolean> =>
    (i.id ? (await recordOf(t, i.id)).memberId : (i.memberId ?? ctx.memberId)) === ctx.memberId;
/** "Only me" is the person's own: nobody else makes one of their records private to themselves. */
export function checkPrivate(ctx: Ctx, memberId: string, vis: Visibility | undefined): void {
  if (vis === 'only_me' && memberId !== ctx.memberId)
    throw forbidden('Only the person it belongs to can make a record private to themselves.');
}
export async function softDelete(t: Record_, rid: string): Promise<void> {
  await recordOf(t, rid);
  // An insurance card is held before its photo, in the order adding one takes them, so the two never wait on each other.
  if (t === 'healthDocuments')
    await db()
      .selectFrom('healthInsurance')
      .select('id')
      .where((eb) => eb.or([eb('frontDocumentId', '=', rid), eb('backDocumentId', '=', rid)]))
      .forUpdate()
      .execute();
  // The policies leave out, without a word, a record the caller sees but may not change.
  const done = await sql`update ${sql.table(TABLE[t])} set deleted_at = now() where id = ${rid}`.execute(db());
  if (!done.numAffectedRows) throw notFound('record');
  // A health file goes from Documents with its record.
  if (t === 'healthDocuments') {
    await db()
      .updateTable('documents')
      .set({ deletedAt: new Date() })
      .where('healthDocumentId', '=', rid)
      .where('deletedAt', 'is', null)
      .execute();
    // An insurance card lets go of a photo that is gone.
    for (const side of ['frontDocumentId', 'backDocumentId'] as const)
      await db()
        .updateTable('healthInsurance')
        .set({ [side]: null })
        .where(side, '=', rid)
        .execute();
  }
}
/** Whether a health file is the photo of an insurance card. Whoever sees one sees the other. */
const isCardPhoto = async (did: string): Promise<boolean> =>
  !!(await db()
    .selectFrom('healthInsurance')
    .select('id')
    .where((eb) => eb.or([eb('frontDocumentId', '=', did), eb('backDocumentId', '=', did)]))
    .executeTakeFirst());
/** The photo shows the member number, so an agent never opens or changes it, whichever way it asks. */
export async function refuseCardPhoto(ctx: Ctx, did: string): Promise<void> {
  if (ctx.agent && (await isCardPhoto(did)))
    throw forbidden('Agents can never open or change the photos of an insurance card.');
}

/** A provider's name beside a record, as far as the caller sees providers. */
export const providerName = (column: string) =>
  sql<string | null>`(select p.name from health_providers p where p.id = ${sql.ref(column)})`;

/** Keys are unique among a catalogue's living rows: a second "Dr. Lane" gets dr-lane-2. */
export async function freeKey(table: 'healthProviders' | 'healthMedications', called: string): Promise<string> {
  const base = slugify(called, 76);
  const taken = new Set(
    (
      await db()
        .selectFrom(table as 'healthProviders')
        .select('key')
        .where('deletedAt', 'is', null)
        .where((eb) => eb.or([eb('key', '=', base), eb('key', 'like', `${base.replace(/[\\%_]/g, '\\$&')}-%`)]))
        .execute()
    ).map((r) => r.key),
  );
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}
/** A contact that can be a provider. A private one can't: Health's providers are the household's, so its name would show to
 * everyone with Health. */
async function sharedContact(contactId: string) {
  await holdContacts([contactId], 'use');
  const c = await db()
    .selectFrom('contacts')
    .select(['id', 'displayName', 'kind', 'visibility', 'status'])
    .where('id', '=', contactId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!c) throw notFound('contact');
  if (c.status === 'merged') throw invalid('This contact was merged into another. Choose that one.');
  if (c.visibility !== 'everyone')
    throw invalid(
      'This contact is private. Share it in Contacts first, since everyone with health access sees the doctors.',
    );
  return c;
}
/** The provider row for a contact, made the first time the contact becomes someone's doctor. */
export async function providerForContact(contactId: string): Promise<string> {
  const c = await sharedContact(contactId);
  const had = await db()
    .selectFrom('healthProviders')
    .select('id')
    .where('contactId', '=', contactId)
    .where('deletedAt', 'is', null)
    .orderBy('active', 'desc')
    .orderBy('createdAt')
    .executeTakeFirst();
  if (had) return had.id;
  const made = await db()
    .insertInto('healthProviders')
    .values({
      key: await freeKey('healthProviders', c.displayName),
      name: c.displayName.slice(0, 200),
      kind: c.kind === 'organization' ? 'clinic' : 'physician',
      contactId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return made.id;
}

/**
 * Whether the caller may add a shared contact on the way, by the rules contacts.create goes by. A Teen's agent adds one
 * only in a call an adult has approved.
 */
const addsContacts = (ctx: Ctx) =>
  ctx.access.shared_contacts === 'all' &&
  (!ctx.agent ||
    ((ctx.role !== 'teen' || ctx.approved?.adult === true) && ctx.agent.scopes.includes('shared_contacts:write')));
/** "Dr. Jo Rivera, MD" as a contact keeps a name. */
function personParts(called: string) {
  const [main = '', ...after] = called.trim().split(',');
  const words = main
    .replace(/^dr\.?\s+/i, '')
    .trim()
    .split(/\s+/);
  return {
    prefix: /^dr\.?\s/i.test(main) ? 'Dr.' : null,
    firstName: words.slice(0, -1).join(' ').slice(0, 80) || null,
    lastName: words.at(-1)?.slice(0, 80) || null,
    suffix: after.join(',').trim().slice(0, 20) || null,
  };
}
/** The shared contact of a doctor, clinic or lab known only by name, or a new one, for those who may add one. */
export async function medicalContact(ctx: Ctx, called: string, kind: 'person' | 'organization'): Promise<string> {
  // Two people adding the same new place at once make it once.
  await sql`select pg_advisory_xact_lock(hashtext('lp-medical-contact'))`.execute(db());
  const bare = kind === 'person' ? called.replace(/^dr\.?\s+/i, '') : called;
  const had = await db()
    .selectFrom('contacts')
    .select('id')
    .where('deletedAt', 'is', null)
    .where('visibility', '=', 'everyone')
    .where('status', '=', 'active')
    .where('kind', '=', kind)
    .where(sql<boolean>`lower(display_name) in (lower(${called}), lower(${bare}))`)
    .orderBy('createdAt')
    .executeTakeFirst();
  if (had) return had.id;
  if (!addsContacts(ctx))
    throw forbidden(`${called} isn’t in shared Contacts yet. Choose one that is, or ask someone who can add it.`);
  if (called.length > 120) throw invalid('Give a name of 120 characters or fewer.');
  const medical = await db().selectFrom('contactTags').select('key').where('key', '=', 'medical').execute();
  const made = await insertContact({
    kind,
    displayName: called,
    ...(kind === 'person' ? personParts(called) : {}),
    tags: medical.map((t) => t.key),
  });
  return made.id;
}
/** A device, or the person themselves: the only providers that are nobody's contact. */
const noContact = (kind: string) => kind === 'device' || kind === 'self';

// ── Ranges ────────────────────────────────────────────────────────────────────────────

interface Marker {
  id: string;
  direction: string;
  conventionalLow: string | null;
  conventionalHigh: string | null;
  defaultOptimalLow: string | null;
  defaultOptimalHigh: string | null;
}
interface Target {
  biomarkerId: string;
  optimalLow: string | null;
  optimalHigh: string | null;
  startsOn: string;
  endsOn: string | null;
}
const range = (low: string | number | null, high: string | number | null): Range => ({
  low: num(low),
  high: num(high),
});
const targetOn = (targets: Target[], biomarkerId: string, on: string): Range | null => {
  const t = targets.find((x) => x.biomarkerId === biomarkerId && x.startsOn <= on && (!x.endsOn || x.endsOn >= on));
  return t ? range(t.optimalLow, t.optimalHigh) : null;
};
/**
 * A result judged by the ranges in force on its day. The lab's printed range is in the result's own unit, and every
 * other range in the marker's: a value that can't be turned into that isn't held against those.
 */
function judged(
  r: {
    valueNumeric: string | null;
    valueCanonical: string | null;
    unit: string | null;
    canonicalUnit: string | null;
    markerUnit: string | null;
    comparator: string | null;
    refLow: string | null;
    refHigh: string | null;
    collectedOn: string;
  },
  m: Marker,
  targets: Target[],
) {
  const raw = num(r.valueNumeric),
    canonical = resultIn({ ...r, value: raw, valueCanonical: num(r.valueCanonical) }, r.markerUnit);
  const cmp = (r.comparator as 'lt' | null) ?? null;
  const lab = judge(raw, cmp, { lab: range(r.refLow, r.refHigh) });
  const best = judge(canonical, cmp, {
    target: targetOn(targets, m.id, r.collectedOn),
    optimal: range(m.defaultOptimalLow, m.defaultOptimalHigh),
    conventional: range(m.conventionalLow, m.conventionalHigh),
  });
  const inLab = lab.inLab ?? best.inLab;
  const status =
    inLab === false ? 'out_of_range' : best.inOptimal === true ? 'optimal' : inLab === true ? 'in_range' : best.status;
  return { status, inLabRange: inLab, inOptimalRange: best.inOptimal };
}
export const targetsOf = (memberId: string): Promise<Target[]> =>
  db()
    .selectFrom('healthBiomarkerTargets')
    .select(['biomarkerId', 'optimalLow', 'optimalHigh', 'startsOn', 'endsOn'])
    .where('memberId', '=', memberId)
    // Two may cover a day, each for other eyes. The more private one is what whoever sees both goes by.
    .orderBy(sql`privacy_rank(visibility)`)
    .orderBy('startsOn')
    .execute();

// ── Results, as they read ─────────────────────────────────────────────────────────────

const resultColumns = [
  'r.id',
  'r.testId',
  'r.biomarkerId',
  'r.panel',
  'r.valueNumeric',
  'r.valueText',
  'r.comparator',
  'r.unit',
  'r.valueCanonical',
  'r.canonicalUnit',
  'r.refLow',
  'r.refHigh',
  'r.refText',
  'r.labFlag',
  'r.isCalculated',
  'r.method',
  'r.resultStatus',
  'r.notes',
  'r.importKey',
  't.collectedOn',
] as const;
const markerColumns = [
  'b.domain',
  'b.key as biomarkerKey',
  'b.name as biomarkerName',
  'b.category',
  'b.canonicalUnit as markerUnit',
  'b.direction',
  'b.conventionalLow',
  'b.conventionalHigh',
  'b.defaultOptimalLow',
  'b.defaultOptimalHigh',
  'b.decimalPlaces',
] as const;
const takenResults = () =>
  db()
    .selectFrom('healthResults as r')
    .innerJoin('healthTests as t', 't.id', 'r.testId')
    .where('t.deletedAt', 'is', null);
/** The results of one draw or one marker. For all of a person's, resultsOf. */
export const resultsQuery = () =>
  takenResults()
    .innerJoin('healthBiomarkers as b', 'b.id', 'r.biomarkerId')
    .select([...resultColumns, ...markerColumns]);
type ResultRow = Awaited<ReturnType<ReturnType<typeof resultsQuery>['execute']>>[number];
export const shapeResult = (r: ResultRow, targets: Target[]) => ({
  id: r.id,
  testId: r.testId,
  biomarkerId: r.biomarkerId,
  biomarkerKey: r.biomarkerKey,
  biomarkerName: r.biomarkerName,
  category: r.category,
  panel: r.panel,
  collectedOn: r.collectedOn,
  value: num(r.valueNumeric),
  valueText: r.valueText,
  comparator: r.comparator,
  unit: r.unit,
  valueCanonical: num(r.valueCanonical),
  canonicalUnit: r.canonicalUnit,
  refLow: num(r.refLow),
  refHigh: num(r.refHigh),
  refText: r.refText,
  labFlag: r.labFlag,
  isCalculated: r.isCalculated,
  method: r.method,
  resultStatus: r.resultStatus,
  notes: r.notes,
  importKey: r.importKey,
  decimalPlaces: r.decimalPlaces,
  ...judged(
    r,
    {
      id: r.biomarkerId,
      direction: r.direction,
      conventionalLow: r.conventionalLow,
      conventionalHigh: r.conventionalHigh,
      defaultOptimalLow: r.defaultOptimalLow,
      defaultOptimalHigh: r.defaultOptimalHigh,
    },
    targets,
  ),
});

/**
 * A person's results of many markers, with each marker's own columns. The markers are read apart: joined, the planner
 * goes through all of a person's results again for every marker, which takes seconds for a few years of a tracker's.
 */
async function withMarkers<T extends { biomarkerId: string }>(rows: T[]) {
  const markers = new Map(
    (await db().selectFrom('healthBiomarkers as b').select('b.id').select(markerColumns).execute()).map(
      ({ id: markerId, ...m }) => [markerId, m],
    ),
  );
  return rows.flatMap((r) => (markers.has(r.biomarkerId) ? [{ ...r, ...markers.get(r.biomarkerId)! }] : []));
}
/** The latest result of every marker a person has, judged. */
export async function latestResults(memberId: string) {
  const targets = await targetsOf(memberId);
  const rows = await takenResults()
    .select([...resultColumns, 't.sourceType', 't.importKey as testImportKey'])
    .where('r.memberId', '=', memberId)
    .orderBy('r.biomarkerId')
    .orderBy('t.collectedOn', 'desc')
    .orderBy('r.id', 'desc')
    .distinctOn('r.biomarkerId')
    .execute();
  return (await withMarkers(rows))
    .sort((a, b) => (a.biomarkerId < b.biomarkerId ? -1 : 1))
    .map((r) => ({
      ...shapeResult(r, targets),
      fromTracker: r.sourceType === 'device' && r.testImportKey !== null && isFitness(r.domain),
    }));
}
/** The most results of a marker a list gives with it. The marker's own page has them all. */
const HISTORY = 200;
/** What a result says, as it is sent or as it was kept. */
interface Measured {
  value?: number | null | undefined;
  unit?: string | null | undefined;
  valueCanonical?: number | null | undefined;
  canonicalUnit?: string | null | undefined;
}
/**
 * A result as it is kept in its marker's unit, by the marker's own conversions where it is in another. One with no unit
 * is in the marker's of the day it was saved, which is written down, as the household may change it, and stays the unit
 * of what it is corrected to. One that was there and says the same as before stays as it was converted then.
 */
export function canonicalOf(
  r: Measured,
  m: { id: string; canonicalUnit: string | null; unitConversions: unknown },
  there?: { biomarkerId: string; valueNumeric: string | null; valueCanonical: string | null } & Pick<
    Measured,
    'unit' | 'canonicalUnit'
  >,
): { valueCanonical?: number | null; canonicalUnit?: string | null | undefined } {
  const was = there && { value: num(there.valueNumeric), canonical: num(there.valueCanonical) };
  if (r.valueCanonical !== undefined) {
    if (r.valueCanonical === null) return { canonicalUnit: null };
    // The same as is there stays in the unit that is there.
    if (
      there?.canonicalUnit &&
      r.valueCanonical === was!.canonical &&
      (!r.canonicalUnit || (r.canonicalUnit === there.canonicalUnit && m.id === there.biomarkerId))
    )
      return { canonicalUnit: there!.canonicalUnit };
    // It is the value in the marker's unit: another way to write that unit is no other unit.
    const sent = r.canonicalUnit || m.canonicalUnit;
    return { canonicalUnit: inUnit(r.valueCanonical, sent, m.canonicalUnit) === null ? m.canonicalUnit : sent };
  }
  const value = r.value === undefined ? was?.value : r.value,
    unit = (r.unit === undefined ? there?.unit : r.unit)?.trim() || null,
    itsOwn = there && m.id === there.biomarkerId,
    same = itsOwn && value === was!.value && unit === (there.unit || null),
    // The unit it was converted to says nothing without the value: what is there keeps its own.
    asItWas = { canonicalUnit: undefined };
  if (same && was!.canonical !== null) return asItWas;
  const kept = !unit && itsOwn && !there.unit && was!.canonical !== null ? there.canonicalUnit : null;
  if (kept && typeof value === 'number') return { valueCanonical: value, canonicalUnit: kept };
  const by = !unit || unit === m.canonicalUnit ? 1 : (m.unitConversions as Record<string, unknown>)[unit];
  return m.canonicalUnit && typeof value === 'number' && typeof by === 'number' && Number.isFinite(by)
    ? { valueCanonical: by === 1 ? value : Math.round(value * by * 1e6) / 1e6, canonicalUnit: m.canonicalUnit }
    : same || !was
      ? asItWas
      : // What it was converted to was of what it said before.
        { valueCanonical: null, canonicalUnit: null };
}
/**
 * What says no unit, of a marker that had none, is in the one it is given, and stays so when that changes. Everyone's,
 * whoever may see them: the marker is the household's.
 */
export const settleUnitless = (biomarkerId: string, canonicalUnit: string): Promise<unknown> =>
  elevate('system', () =>
    db()
      .updateTable('healthResults')
      .set((eb) => ({ valueCanonical: eb.fn.coalesce('valueCanonical', 'valueNumeric'), canonicalUnit }))
      .where('biomarkerId', '=', biomarkerId)
      .where(
        sql<boolean>`case when value_canonical is null then value_numeric is not null and coalesce(unit, '') = ''
          else coalesce(canonical_unit, '') = '' end`,
      )
      .execute(),
  );
/**
 * A marker's own conversions lead to the unit it has, so a new one without new conversions leaves it with none: they
 * would give a number in the unit it had.
 */
export const staleConversions = (
  there: { canonicalUnit: string | null },
  v: { canonicalUnit?: string | null | undefined; unitConversions?: unknown },
): boolean =>
  v.canonicalUnit !== undefined &&
  v.unitConversions === undefined &&
  !!there.canonicalUnit &&
  !(v.canonicalUnit && sameUnit(there.canonicalUnit, v.canonicalUnit));
/** What a marker without a unit is shown in: that of its newest result with one. */
const newestUnit = (
  oldestFirst: readonly Pick<ResultRow, 'unit' | 'valueCanonical' | 'canonicalUnit'>[],
): string | null =>
  oldestFirst.map((r) => (r.valueCanonical !== null && r.canonicalUnit) || r.unit).findLast(Boolean) || null;
/** For `not in`, which the planner looks up once: a join would go through a person's results again for every marker. */
const fitnessMarkers = (eb: ExpressionBuilder<DB, never>) =>
  eb.selectFrom('healthBiomarkers').select('id').where('domain', 'in', FITNESS_DOMAINS);
const bodyMarkers = (eb: ExpressionBuilder<DB, never>) =>
  eb.selectFrom('healthBiomarkers').select('id').where('domain', '=', 'body_composition');
type OnTests = ExpressionBuilder<DB & { t: DB['healthTests'] }, 't'>;
/** Not from a tracker's import, which marks each day it saves. */
const notImported = (eb: OnTests) => eb.or([eb('t.sourceType', '!=', 'device'), eb('t.importKey', 'is', null)]);
/**
 * Leaves out the days a tracker's import saved as draws: imported, from a device, with nothing on them but fitness
 * markers. One somebody added by hand, such as a cuff's reading, stays.
 */
const notTrackerDay = (memberId: string) => (eb: OnTests) => {
  const onResults = eb.selectFrom('healthResults as d').select('d.testId').where('d.memberId', '=', memberId);
  return eb.or([
    notImported(eb),
    eb('t.id', 'not in', onResults),
    eb('t.id', 'in', onResults.where('d.biomarkerId', 'not in', fitnessMarkers)),
  ]);
};
/**
 * A weigh-in typed in or imported: nothing on it but what a scale measures, and no visit, lab or doctor it is from. Its results are looked up a draw at a time,
 * since few are left once the days a tracker saved are out: all of a person's results at once is far slower.
 */
const isWeighIn = (eb: OnTests) => {
  const onIt = eb.selectFrom('healthResults as d').select('d.id').whereRef('d.testId', '=', 't.id');
  return eb.and([
    notImported(eb),
    eb('t.sourceType', '!=', 'in_office'),
    eb('t.visitId', 'is', null),
    eb('t.performingLabId', 'is', null),
    eb('t.orderingProviderId', 'is', null),
    eb.exists(onIt),
    eb.not(eb.exists(onIt.where('d.biomarkerId', 'not in', bodyMarkers))),
  ]);
};
/** What a lab or a doctor found: neither a tracker's day nor a weigh-in, which are on Fitness. */
const isDraw = (memberId: string) => (eb: OnTests) => eb.and([notTrackerDay(memberId)(eb), eb.not(isWeighIn(eb))]);

// ── What a note or a file hangs on ───────────────────────────────────────────────────

/** The person's records a note or a file can belong to, by the column that points at each. */
const HANGS_ON = {
  testId: 'healthTests',
  medicationCourseId: 'healthMedicationCourses',
  visionPrescriptionId: 'healthVisionPrescriptions',
  visitId: 'healthVisits',
} as const;
type HangsOnColumn = keyof typeof HANGS_ON;
const HANGS_ON_COLUMNS = Object.keys(HANGS_ON) as HangsOnColumn[];
const recordRefs = {
  testId: id.nullable().optional(),
  medicationCourseId: id.nullable().optional(),
  visionPrescriptionId: id.nullable().optional(),
  visitId: id.nullable().optional(),
};
/** Where a draw, a course or a prescription was taken, prescribed or examined. */
const visitRef = { visitId: recordRefs.visitId.describe('The visit where it was taken, prescribed or examined') };

// ── Documents ─────────────────────────────────────────────────────────────────────────

/** What a health file can be about: any number of its person's draws, visits, courses and eye prescriptions. */
const FILE_RECORD = {
  test: 'testId',
  visit: 'visitId',
  course: 'medicationCourseId',
  vision: 'visionPrescriptionId',
} as const satisfies Record<string, HangsOnColumn>;
type FileRecordType = keyof typeof FILE_RECORD;
const fileRecord = z.strictObject({ type: z.enum(keys(FILE_RECORD) as [FileRecordType]), id });
export type FileRecord = z.infer<typeof fileRecord>;
const fileRecords = z
  .array(fileRecord)
  .max(50)
  .describe('The draws, visits, medication courses and eye prescriptions it is about. On a change, the whole list');
const docMeta = {
  documentType: z.enum(keys(HEALTH_DOCUMENT_TYPES)),
  datedOn: date.nullable().optional(),
  title: opt(200),
  panelName: opt(100),
  sourceDocument: opt(300),
  records: fileRecords.optional(),
  isPrimary: z.boolean().optional(),
  notes,
  visibility: visibility.optional(),
};
export const healthDocumentInput = z.strictObject({
  ...person,
  name: name(200),
  folderId: id.optional().describe('A folder in the person’s Health folder in Documents. Leave it out for theirs'),
  ...docMeta,
});
const fileTarget = (r: FileRecord): Targets => ({ [FILE_RECORD[r.type]]: r.id });
/** Each record once, each the person's own: a file is never about someone else's record. */
async function checkFileRecords(memberId: string, records: FileRecord[]): Promise<FileRecord[]> {
  const unique = [...new Map(records.map((r) => [`${r.type}:${r.id}`, r])).values()];
  for (const r of unique)
    if ((await recordOf(HANGS_ON[FILE_RECORD[r.type]], r.id)).memberId !== memberId)
      throw invalid('A file is about its own person’s records only.');
  return unique;
}
/** A file on any "Only me" record is "Only me" too, and on any for adults it is for adults. */
async function privateWithAll(
  records: FileRecord[],
  vis: Visibility | undefined,
  stored?: Stored,
): Promise<Visibility | undefined> {
  let on: Visibility | null = null;
  // In the order that hiding a visit goes through what was made at it: two never wait for each other.
  const at = (r: FileRecord) => ['visit', 'test', 'course', 'vision'].indexOf(r.type);
  for (const r of records.toSorted((a, b) => at(a) - at(b) || (a.id < b.id ? -1 : 1))) {
    const v = await hangsOn(fileTarget(r));
    on = v && on ? narrower(v, on) : (v ?? on);
  }
  return asPrivateAs(on, vis, stored);
}
/**
 * The records of a file that this person sees, leaving out deleted ones, which decide nothing any more.
 * Links to records hidden from them stay as they are.
 */
async function storedFileRecords(did: string): Promise<FileRecord[]> {
  const rows = await db()
    .selectFrom('healthDocumentLinks')
    .select(['testId', 'visitId', 'medicationCourseId', 'visionPrescriptionId'])
    .where('healthDocumentId', '=', did)
    .execute();
  const records = rows.flatMap((row) =>
    (Object.keys(FILE_RECORD) as FileRecordType[])
      .filter((t) => row[FILE_RECORD[t]])
      .map((t) => ({ type: t, id: row[FILE_RECORD[t]]! })),
  );
  const live: FileRecord[] = [];
  for (const r of records)
    if (await recordOf(HANGS_ON[FILE_RECORD[r.type]], r.id).then(Boolean, () => false)) live.push(r);
  return live;
}
/** Link a file to these records, besides any it has. */
async function linkFileRecords(did: string, memberId: string, records: FileRecord[]): Promise<void> {
  if (!records.length) return;
  await db()
    .insertInto('healthDocumentLinks')
    .values(records.map((r) => ({ healthDocumentId: did, memberId, [FILE_RECORD[r.type]]: r.id })))
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/**
 * Every health file is stored this way: re-encoded, under a key of its own, in Documents, in the person's Health folder
 * or one of theirs below it. Its Health row comes first, since the file shows and changes by that row's rules.
 */
export async function insertHealthFile(
  values: Record<string, unknown> & { memberId: string; visibility?: Visibility | undefined },
  file: Upload & { name: string; folderId?: string | undefined },
  documentId: string = randomUUID(),
  records: FileRecord[] = [],
): Promise<{ id: string }> {
  if (file.folderId) await holdFolders();
  const folderId = file.folderId ?? (await ensureFolder({ type: 'health', id: values.memberId }));
  if (file.folderId && (await healthPersonOf(file.folderId)) !== values.memberId)
    throw invalid('Choose a folder in this person’s Health folder.');
  const { bytes, mime } = file;
  const { storageKey, key: fileKey } = await store(bytes);
  await db()
    .insertInto('healthDocuments')
    .values({ ...values, id: documentId } as never)
    .execute();
  await db()
    .insertInto('documents')
    .values({
      id: documentId,
      folderId,
      healthDocumentId: documentId,
      name: file.name,
      kind: 'health',
      mime,
      sizeBytes: bytes.length,
      storageKey,
      keySealed: seal(fileKey, `documents.key:${documentId}`),
      visibility: values.visibility ?? 'person_and_adults',
    })
    .execute();
  await linkFileRecords(documentId, values.memberId, records);
  return { id: documentId };
}
/** The web app's upload, health.upload_document and an upload to a Health folder in Documents alike. */
export async function addHealthDocument(
  ctx: Ctx,
  i: z.infer<typeof healthDocumentInput>,
  file: Upload,
): Promise<{ id: string }> {
  requireAccess(ctx, 'health', 'change');
  const memberId = await personOf(ctx, i.memberId);
  const records = await checkFileRecords(memberId, i.records ?? []);
  const visibility = await privateWithAll(records, i.visibility);
  checkPrivate(ctx, memberId, visibility);
  const { memberId: _m, name: fileName, folderId, records: _r, ...meta } = i;
  return insertHealthFile(
    { ...given({ ...meta, visibility }), memberId },
    { ...file, name: fileName, folderId },
    undefined,
    records,
  );
}
/** A file as Health's rules let the caller see it; larger than maxBytes is refused before it is read. */
export async function readHealthDocument(
  ctx: Ctx,
  documentId: string,
  maxBytes = Infinity,
): Promise<{ name: string; mime: string; bytes: Buffer }> {
  requireAccess(ctx, 'health', 'some');
  await refuseCardPhoto(ctx, documentId);
  const d = await db()
    .selectFrom('healthDocuments as h')
    .innerJoin('documents as f', 'f.healthDocumentId', 'h.id')
    .select(['f.id', 'f.name', 'f.mime', 'f.sizeBytes', 'f.storageKey', 'f.keySealed'])
    .where('h.id', '=', documentId)
    .where('h.deletedAt', 'is', null)
    .where('f.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!d) throw notFound('document');
  if (d.sizeBytes > maxBytes) throw invalid('That file is too large to read this way. Open it in the app.');
  return {
    name: d.name,
    mime: d.mime,
    bytes: await load(d.storageKey, openSealed(d.keySealed, `documents.key:${d.id}`)),
  };
}
/** Rename a health file, or move it within its person's Health folder. The caller may change its record. */
export async function refileHealthFile(
  did: string,
  to: { name?: string | undefined; folderId?: string | undefined },
): Promise<void> {
  if (to.folderId) await holdFolders();
  const { memberId } = await recordOf('healthDocuments', did);
  if (to.folderId && (await healthPersonOf(to.folderId)) !== memberId)
    throw invalid('A health file stays in its person’s Health folder.');
  const moved = await db()
    .updateTable('documents')
    .set(given(to))
    .where('healthDocumentId', '=', did)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!moved.numUpdatedRows) throw notFound('document');
}
/** Whether the caller may change what is in this person's Health folder: what Health lets them change. */
export async function requireHealthChange(ctx: Ctx, memberId: string): Promise<void> {
  requireAccess(ctx, 'health', 'change');
  await requireReach(ctx, memberId);
}
/** A person's health files as Health shows them: what Health knows of each, and the file's name, type and size. */
export const healthFiles = () =>
  db()
    .selectFrom('healthDocuments as h')
    .innerJoin('documents as f', 'f.healthDocumentId', 'h.id')
    .select([
      'h.id',
      'h.memberId',
      'h.documentType',
      'h.datedOn',
      'h.title',
      'h.panelName',
      'h.sourceDocument',
      'h.isPrimary',
      'h.notes',
      'f.name',
      'f.mime',
      'f.sizeBytes',
      'f.folderId',
      'h.visibility',
      'h.createdAt',
    ])
    .where('h.deletedAt', 'is', null)
    .where('f.deletedAt', 'is', null);
/** Files linked to one record, for healthFiles().where(...). */
const LINK_COLUMN = {
  testId: 'test_id',
  visitId: 'visit_id',
  medicationCourseId: 'medication_course_id',
  visionPrescriptionId: 'vision_prescription_id',
} as const satisfies Record<HangsOnColumn, string>;
export const filesOn = (column: HangsOnColumn, rid: string) =>
  sql<boolean>`h.id in (select l.health_document_id from health_document_links l where ${sql.ref(`l.${LINK_COLUMN[column]}`)} = ${rid})`;
/** A record as a list of files names it. A vaccine is a course, shown on a page of its own. */
type NamedRecord = FileRecord & { on: string | null; label: string | null; vaccine: boolean };
/** Each file with the records it is about that this person sees, named so a list can show them. */
export async function withFileRecords<T extends { id: string }>(
  files: T[],
): Promise<(T & { records: NamedRecord[] })[]> {
  const ids = [...files.map((f) => f.id), sql<string>`null`];
  const { rows } = await sql<{
    documentId: string;
    type: FileRecordType;
    id: string;
    on: string | null;
    label: string | null;
    vaccine: boolean;
  }>`
    select l.health_document_id as "documentId", 'test' as type, x.id, x.collected_on::text as "on", x.name as label, false as vaccine
      from health_document_links l join health_tests x on x.id = l.test_id where x.deleted_at is null and l.health_document_id in (${sql.join(ids)})
    union all select l.health_document_id, 'visit', x.id, x.visit_on::text, coalesce(x.reason, x.kind), false
      from health_document_links l join health_visits x on x.id = l.visit_id where x.deleted_at is null and l.health_document_id in (${sql.join(ids)})
    union all select l.health_document_id, 'course', x.id, x.started_on::text, m.name, m.kind is not distinct from 'vaccine'
      from health_document_links l join health_medication_courses x on x.id = l.medication_course_id
      left join health_medications m on m.id = x.medication_id where x.deleted_at is null and l.health_document_id in (${sql.join(ids)})
    union all select l.health_document_id, 'vision', x.id, x.examined_on::text, x.eye, false
      from health_document_links l join health_vision_prescriptions x on x.id = l.vision_prescription_id where x.deleted_at is null and l.health_document_id in (${sql.join(ids)})
    order by 4, 2`.execute(db());
  const by = new Map<string, NamedRecord[]>();
  for (const { documentId, ...r } of rows) by.set(documentId, [...(by.get(documentId) ?? []), r]);
  return files.map((f) => ({ ...f, records: by.get(f.id) ?? [] }));
}

// ── The actions ───────────────────────────────────────────────────────────────────────

export const testFields = {
  collectedOn: date,
  collectedTime: z.iso.time().nullable().optional(),
  orderedOn: date.nullable().optional(),
  reportedOn: date.nullable().optional(),
  name: opt(200),
  performingLabId: id.nullable().optional(),
  orderingProviderId: id.nullable().optional(),
  accessionNumber: opt(80),
  labRefNumber: opt(80),
  requisitionNumber: opt(80),
  specimenType: z.enum(SPECIMEN_TYPES).nullable().optional(),
  fasting: z.boolean().nullable().optional(),
  sourceType: z.enum(keys(SOURCE_TYPES)).optional(),
  status: z.enum(['final', 'preliminary', 'corrected', 'amended']).nullable().optional(),
  sourceDocument: opt(300),
  sourceUrl: z
    .url({ protocol: /^https$/ })
    .max(2000)
    .nullable()
    .optional(),
  ...visitRef,
  notes,
  visibility: visibility.optional(),
};
export const resultFields = {
  biomarkerId: id,
  panel: opt(200),
  value: optNum,
  valueText: opt(500),
  comparator: comparator.nullable().optional(),
  unit: opt(40),
  valueCanonical: optNum,
  canonicalUnit: opt(40),
  refLow: optNum,
  refHigh: optNum,
  refText: opt(300),
  labFlag: z.enum(['normal', 'high', 'low', 'critical_high', 'critical_low', 'abnormal']).nullable().optional(),
  isCalculated: z.boolean().optional(),
  method: opt(200),
  resultStatus: z.enum(['final', 'preliminary', 'corrected']).nullable().optional(),
  notes,
};
export const biomarkerFields = {
  key: key.optional(),
  name: name(200),
  shortCode: opt(40),
  aliases: list(100),
  loincCode: z
    .string()
    .regex(/^[0-9]{1,7}-[0-9]$/)
    .nullable()
    .optional(),
  domain: z.enum(keys(BIOMARKER_DOMAINS)),
  category: z.enum(keys(BIOMARKER_CATEGORIES)),
  defaultPanel: opt(200),
  valueType: z.enum(['numeric', 'qualitative', 'ratio', 'calculated']).optional(),
  canonicalUnit: opt(40),
  unitConversions: z.record(z.string().max(40), decimal.positive()).optional(),
  decimalPlaces: z.number().int().min(0).max(6).nullable().optional(),
  direction: z.enum(keys(DIRECTIONS)).optional(),
  conventionalLow: optNum,
  conventionalHigh: optNum,
  defaultOptimalLow: optNum,
  defaultOptimalHigh: optNum,
  optimalSource: opt(500),
  rangeNotes: z.string().max(20_000).optional(),
  description: z.string().max(20_000).optional(),
  whyItMatters: z.string().max(20_000).optional(),
  influencedBy: list(50),
  sortOrder: z.number().int().nullable().optional(),
  active: z.boolean().optional(),
};
const courseFields = {
  medicationId: id,
  startedOn: date,
  endedOn: date.nullable().optional(),
  status: z.enum(keys(COURSE_STATUSES)).optional(),
  doseAmount: decimal.min(0).nullable().optional(),
  doseUnit: opt(20),
  doseFormCount: decimal.positive().nullable().optional(),
  frequency: opt(120),
  dailyDose: decimal.min(0).nullable().optional(),
  route: route.nullable().optional(),
  timing: opt(200),
  indication: opt(500),
  prescriberId: id.nullable().optional(),
  prescribedOn: date.nullable().optional(),
  expiresOn: date.nullable().optional(),
  refillsAuthorized: z.number().int().min(0).max(99).nullable().optional(),
  pharmacy: opt(200),
  rxNumber: opt(60),
  ndcCode: z
    .string()
    .regex(/^[0-9]{4,5}-[0-9]{3,4}-[0-9]{1,2}$/)
    .nullable()
    .optional(),
  quantityDispensed: decimal.min(0).nullable().optional(),
  quantityUnit: opt(20),
  daysSupply: z.number().int().min(0).max(3650).nullable().optional(),
  isAsNeeded: z.boolean().optional(),
  isSelfReported: z.boolean().optional(),
  stopReason: opt(500),
  sourceDocument: opt(300),
  ...visitRef,
  notes,
  visibility: visibility.optional(),
};
const visionFields = {
  eye: z.enum(['right', 'left']),
  examinedOn: date,
  expiresOn: date.nullable().optional(),
  rxType: z.enum(keys(RX_TYPES)).optional(),
  purpose: opt(120),
  sphere: z.number().min(-30).max(30).nullable().optional(),
  cylinder: z.number().min(-15).max(15).nullable().optional(),
  axis: z.number().int().min(1).max(180).nullable().optional(),
  addPower: z.number().min(0).max(5).nullable().optional(),
  addPower2: z.number().min(0).max(5).nullable().optional(),
  prismHorizontal: z.number().min(0).max(30).nullable().optional(),
  baseHorizontal: z.enum(['in', 'out']).nullable().optional(),
  prismVertical: z.number().min(0).max(30).nullable().optional(),
  baseVertical: z.enum(['up', 'down']).nullable().optional(),
  pdDistance: z.number().min(10).max(90).nullable().optional(),
  pdNear: z.number().min(10).max(90).nullable().optional(),
  providerId: id.nullable().optional(),
  prescriberName: opt(200),
  prescriberLicense: opt(60),
  instructions: z.string().max(10_000).optional(),
  sourceDocument: opt(300),
  ...visitRef,
  notes,
  visibility: visibility.optional(),
};
export const noteTargets = {
  ...recordRefs,
  biomarkerId: id.nullable().optional(),
  resultId: id.nullable().optional(),
  medicationId: id.nullable().optional(),
  providerId: id.nullable().optional(),
};
export const noteFields = {
  notedOn: date,
  noteType: z.enum(keys(NOTE_TYPES)).optional(),
  title: opt(200),
  body: z.string().trim().min(1, 'Write the note.').max(20_000),
  ...noteTargets,
  status: z.enum(keys(NOTE_STATUSES)).optional(),
  followUpOn: date.nullable().optional(),
  tags: list(20, 40),
  sourceDocument: opt(300),
  isSelfReported: z.boolean().optional(),
  visibility: visibility.optional(),
};
const conditionFields = {
  name: name(200),
  status: z.enum(keys(CONDITION_STATUSES)).optional(),
  diagnosedOn: date.nullable().optional(),
  resolvedOn: date.nullable().optional(),
  icd10Code: z
    .string()
    .regex(/^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/)
    .nullable()
    .optional(),
  providerId: id.nullable().optional(),
  notes,
  visibility: visibility.optional(),
};
const targetFields = {
  biomarkerId: id,
  optimalLow: optNum,
  optimalHigh: optNum,
  direction: z.enum(keys(DIRECTIONS)).nullable().optional(),
  startsOn: date,
  endsOn: date.nullable().optional(),
  source: opt(300),
  rationale: z.string().max(10_000).optional(),
  notes,
  visibility: visibility.optional(),
};
export const partial = <T extends z.ZodRawShape>(shape: T) => z.object(shape).partial().shape;

/** The records made at a visit, as against the notes and files on it, which keep their own link to it. */
const MADE_AT_VISIT = new Set<Record_>(['healthTests', 'healthMedicationCourses', 'healthVisionPrescriptions']);

/** Saves one of a person's records: a new one when no id is given, else only the fields sent. */
export async function saveRecord(
  ctx: Ctx,
  t: Record_,
  i: { id?: string | undefined; memberId?: string | undefined; visibility?: Visibility | undefined },
  values: Record<string, unknown>,
): Promise<{ id: string }> {
  const set = given(values),
    rec = i.id ? await recordOf(t, i.id) : undefined;
  let vis = i.visibility;
  // A record is tied only to a visit the writer sees, and shows no wider than a private one, whether the visit is
  // given now or was before; the key keeps it to the same person's.
  let visitId = set['visitId'];
  if (visitId === undefined && i.id && vis && MADE_AT_VISIT.has(t))
    visitId = (
      await db()
        .selectFrom(t as 'healthTests')
        .select('visitId')
        .where('id', '=', i.id)
        .executeTakeFirst()
    )?.visitId;
  if (t !== 'healthVisits' && typeof visitId === 'string') {
    vis = await privateWith({ visitId }, vis, rec);
    if (vis) set['visibility'] = vis;
  }
  if (i.id && rec) {
    if (i.memberId && i.memberId !== rec.memberId) throw invalid('A record stays with the person it belongs to.');
    checkPrivate(ctx, rec.memberId, vis);
    const twins = await twinsOf(t, i.id);
    if (Object.keys(set).length)
      await db()
        .updateTable(t)
        .set(set as never)
        .where('id', '=', i.id)
        .execute();
    if (isHidden(vis)) await keepHangersPrivate(t, i.id, vis);
    await onlyOnce(t, i.id, twins);
    return { id: i.id };
  }
  const memberId = await personOf(ctx, i.memberId);
  checkPrivate(ctx, memberId, vis);
  const made = await db()
    .insertInto(t)
    .values({ ...set, memberId } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  await onlyOnce(t, made.id);
  return made;
}
/** What makes two of these the same, where a person has one of each. */
const SAME: Partial<Record<Record_, RawBuilder<unknown>>> = {
  healthCareTeam: sql`o.provider_id = n.provider_id`,
  healthBiomarkerTargets: sql`o.biomarker_id = n.biomarker_id
    and daterange(o.starts_on, o.ends_on, '[]') && daterange(n.starts_on, n.ends_on, '[]')`,
  healthTests: sql`o.accession_number = n.accession_number and o.deleted_at is null`,
};
/**
 * One shared with its person and the adults, and one shared with everyone, are the same to whoever sees both, so they
 * don't add a second. Someone who sees only one of them isn't refused, which would tell them of the other.
 */
export async function onlyOnce(t: Record_, rid: string, before: string[] = []): Promise<void> {
  if ((await twinsOf(t, rid)).some((o) => !before.includes(o)))
    throw conflict(t === 'healthBiomarkerTargets' ? 'That overlaps one already there.' : 'That is already there.');
}
/** The others that are the same as this one, as far as the writer sees them. A change may add none to them. */
export async function twinsOf(t: Record_, rid: string): Promise<string[]> {
  const same = SAME[t];
  if (!same) return [];
  const { rows } = await sql<{ id: string }>`select o.id from ${sql.table(TABLE[t])} n join ${sql.table(TABLE[t])} o
    on o.member_id = n.member_id and o.id <> n.id and ${same}
    where n.id = ${rid} and privacy_rank(n.visibility) > 2 and privacy_rank(o.visibility) > 2`.execute(db());
  return rows.map((o) => o.id);
}

/** The visibility of the two that fewer people see. */
const NARROW: Visibility[] = ['only_me', 'adults', 'person_and_adults', 'everyone'];
export const narrower = (a: Visibility, b: Visibility): Visibility => (NARROW.indexOf(a) <= NARROW.indexOf(b) ? a : b);
/** Whether one lets more people see something than the other. */
export const isWider = (to: Visibility, from: Visibility): boolean => narrower(to, from) !== to;
/** Kept from someone: for its person alone, or for the adults. */
export const isHidden = (v: string | undefined): v is 'only_me' | 'adults' => v === 'only_me' || v === 'adults';

export type Targets = Partial<Record<HangsOnColumn | 'resultId', string | null | undefined>>;
/**
 * A record that something is being put on, held until that is saved: hiding it waits, and then finds that too. One to
 * `change` is held against others who change it, so what is read of it is what it was.
 */
export async function heldRecord(t: Record_, rid: string, to: 'use' | 'change' = 'use'): Promise<Stored> {
  await recordOf(t, rid);
  await elevate('system', () =>
    db()
      .selectFrom(t as 'healthTests')
      .select('id')
      .where('id', '=', rid)
      .$if(to === 'use', (q) => q.forShare())
      .$if(to === 'change', (q) => q.forNoKeyUpdate())
      .execute(),
  );
  return recordOf(t, rid);
}
/** The visibility of the person's record a note or a file hangs on, if it hangs on one. */
export async function hangsOn(t: Targets): Promise<Visibility | null> {
  if (t.resultId) {
    const r = await db().selectFrom('healthResults').select('testId').where('id', '=', t.resultId).executeTakeFirst();
    if (!r) throw notFound('result');
    return (await heldRecord('healthTests', r.testId)).visibility;
  }
  const column = HANGS_ON_COLUMNS.find((k) => t[k]);
  return column ? (await heldRecord(HANGS_ON[column], t[column]!)).visibility : null;
}
/**
 * What hangs on an "Only me" record is "Only me" too, and on one for adults it is for adults at most: a report or a note
 * never shows more than its draw does. `stored` is who sees it now, which stays where nothing else was asked.
 */
export const privateWith = async (
  t: Targets,
  vis: Visibility | undefined,
  stored?: Stored,
): Promise<Visibility | undefined> => asPrivateAs(await hangsOn(t), vis, stored);
async function asPrivateAs(
  on: Visibility | null,
  vis: Visibility | undefined,
  stored: Stored | undefined,
): Promise<Visibility | undefined> {
  if (on === 'adults') {
    // What its person wrote stays theirs to read, so it can't go where they wouldn't see it.
    if (stored && !isHidden(stored.visibility) && stored.createdBy === stored.memberId) {
      if (await elevate('system', () => keptFromPerson(stored.memberId)))
        throw invalid('Its person added this, and wouldn’t see it any more on a record kept for the adults.');
    }
    return narrower(vis ?? stored?.visibility ?? 'adults', 'adults');
  }
  if (on !== 'only_me') return vis;
  if (vis && vis !== 'only_me') throw invalid('It belongs to a private record, so it stays private.');
  return 'only_me';
}
/**
 * A record made private takes the notes and files on it along, and a visit the records made at it too. Every one, those
 * an adult added that the person can't see included: the person has just changed the record, so it is theirs to make
 * private. What adults kept from its person lets go of it instead, so making something private never shows them that.
 * One kept for adults takes along what more people see, and lets go of what its person wrote, which stays theirs to read.
 * Nothing read here is returned.
 */
async function keepHangersPrivate(t: Record_, rid: string, to: 'only_me' | 'adults'): Promise<void> {
  if (!HANGS_ON_COLUMNS.some((k) => HANGS_ON[k] === t)) return;
  await elevate('system', async () => {
    const rec = await db()
      .selectFrom(t as 'healthTests')
      .select('memberId')
      .where('id', '=', rid)
      .executeTakeFirstOrThrow();
    await hangersPrivate(t, rid, {
      to,
      person: rec.memberId,
      kept: await keptFromPerson(rec.memberId),
    });
  });
}
/** keepHangersPrivate's work, already in the system scope: one elevate for all of it, never one inside another. */
async function hangersPrivate(
  t: Record_,
  rid: string,
  o: { to: 'only_me' | 'adults'; person: string; kept: boolean },
): Promise<void> {
  const column = HANGS_ON_COLUMNS.find((k) => HANGS_ON[k] === t);
  if (!column) return;
  // Kept from its person, or theirs to go on reading: either way it lets go of the record rather than change hands.
  // A deleted one stays as it was: only whoever could see it is told that it was deleted.
  const letsGo = o.to === 'only_me' ? sql<boolean>`visibility = 'adults'` : sql<boolean>`created_by = ${o.person}`,
    wider = sql<boolean>`deleted_at is null and privacy_rank(visibility) > privacy_rank(${o.to}::item_visibility)`;
  if (t === 'healthVisits')
    for (const made of ['healthTests', 'healthMedicationCourses', 'healthVisionPrescriptions'] as const) {
      if (o.kept)
        await db().updateTable(made).set({ visitId: null }).where('visitId', '=', rid).where(letsGo).execute();
      // One by one in this order, in which a file put on several of them holds them too: two never wait for each other.
      const rows = await db()
        .selectFrom(made)
        .select('id')
        .where('visitId', '=', rid)
        .where(wider)
        .orderBy('id')
        .forNoKeyUpdate()
        .execute();
      for (const r of rows) {
        await db().updateTable(made).set({ visibility: o.to }).where('id', '=', r.id).execute();
        await hangersPrivate(made, r.id, o);
      }
    }
  if (o.kept)
    await db()
      .deleteFrom('healthDocumentLinks')
      .where(column, '=', rid)
      .where('healthDocumentId', 'in', (eb) => eb.selectFrom('healthDocuments').select('id').where(letsGo))
      .execute();
  await db()
    .updateTable('healthDocuments')
    .set({ visibility: o.to })
    .where('id', 'in', (eb) => eb.selectFrom('healthDocumentLinks').select('healthDocumentId').where(column, '=', rid))
    .where(wider)
    .execute();
  const onIt = (eb: ExpressionBuilder<DB, 'healthNotes'>) =>
    eb.or([
      eb(column, '=', rid),
      ...(column === 'testId'
        ? [eb('resultId', 'in', eb.selectFrom('healthResults').select('id').where('testId', '=', rid))]
        : []),
    ]);
  if (o.kept)
    await db()
      .updateTable('healthNotes')
      .set({ [column]: null, ...(column === 'testId' ? { resultId: null } : {}) } as never)
      .where(onIt)
      .where(letsGo)
      .execute();
  await db().updateTable('healthNotes').set({ visibility: o.to }).where(onIt).where(wider).execute();
}
/** A note's or a file's record, the one it is given or else the one it has. */
async function storedTargets(rid: string): Promise<Targets> {
  return (
    (await db()
      .selectFrom('healthNotes')
      .select([...HANGS_ON_COLUMNS, 'resultId'])
      .where('id', '=', rid)
      .executeTakeFirst()) ?? {}
  );
}

export const health = {
  'health.people': action({
    summary: 'The people whose health you can see',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    // The same rule the policies keep, so the list can never offer someone whose records it can't show.
    run: () =>
      db()
        .selectFrom('members as m')
        .leftJoin('memberProfiles as p', 'p.memberId', 'm.id')
        .select(['m.id', 'm.name', 'm.role', 'p.birthDate', 'p.biologicalSex'])
        .where('m.deletedAt', 'is', null)
        .where(sql<boolean>`can_see_health(m.id, 'person_and_adults')`)
        .orderBy('m.createdAt')
        .execute(),
  }),
  'health.summary': action({
    summary:
      'One person’s health at a glance: recent draws, lab and doctor’s results out of range, what they take, open questions. What a tracker measures is in health.daily',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId),
        now = await today();
      const [latest, tests, courses, questions, conditions, vision] = await Promise.all([
        // A tracker's own days are on Fitness, not among what a lab or a doctor found.
        latestResults(memberId).then((all) => all.filter((r) => !r.fromTracker)),
        db()
          .selectFrom('healthTests as t')
          .select(['t.id', 't.collectedOn', 't.name'])
          .where('t.memberId', '=', memberId)
          .where('t.deletedAt', 'is', null)
          .where(isDraw(memberId))
          .orderBy('t.collectedOn', 'desc')
          .limit(5)
          .execute(),
        activeCourses(memberId, now),
        openQuestions(memberId, 'newest', 20),
        conditionsOf(memberId),
        db()
          .selectFrom('healthVisionPrescriptions')
          .select(['examinedOn', 'expiresOn'])
          .where('memberId', '=', memberId)
          .where('deletedAt', 'is', null)
          .orderBy('examinedOn', 'desc')
          .limit(1)
          .executeTakeFirst(),
      ]);
      const count = (s: string) => latest.filter((r) => r.status === s).length;
      return {
        memberId,
        recentTests: tests,
        markers: latest.length,
        outOfRange: latest.filter((r) => r.status === 'out_of_range'),
        counts: { optimal: count('optimal'), inRange: count('in_range'), outOfRange: count('out_of_range') },
        courses,
        questions,
        conditions,
        vision: vision ?? null,
      };
    },
  }),

  // ── Draws and results ──
  'health.list_tests': action({
    summary: 'A person’s lab draws and other collections, newest first, with how many results each has',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      ...page,
      bloodWork: z
        .boolean()
        .optional()
        .describe('Leave out the days a tracker’s import saved, and weigh-ins, which hold only fitness data'),
      weighIns: z
        .boolean()
        .optional()
        .describe('Only weigh-ins: nothing on them but body composition, and no visit, lab or doctor they are from'),
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      return db()
        .selectFrom('healthTests as t')
        .select((eb) => [
          't.id',
          't.collectedOn',
          't.name',
          't.sourceType',
          't.fasting',
          't.visibility',
          providerName('t.performingLabId').as('performingLab'),
          providerName('t.orderingProviderId').as('orderingProvider'),
          eb
            .selectFrom('healthResults as r')
            .select(eb.fn.countAll<string>().as('n'))
            .whereRef('r.testId', '=', 't.id')
            .as('results'),
          eb
            .selectFrom('healthDocumentLinks as l')
            .innerJoin('healthDocuments as d', 'd.id', 'l.healthDocumentId')
            .select(eb.fn.countAll<string>().as('n'))
            .whereRef('l.testId', '=', 't.id')
            .where('d.deletedAt', 'is', null)
            .as('documents'),
        ])
        .where('t.memberId', '=', memberId)
        .where('t.deletedAt', 'is', null)
        .$if(!!i.bloodWork, (q) => q.where(isDraw(memberId)))
        .$if(!!i.weighIns, (q) => q.where(isWeighIn))
        .orderBy('t.collectedOn', 'desc')
        .orderBy('t.id', 'desc')
        .limit(i.limit)
        .offset(i.offset)
        .execute()
        .then((rows) => rows.map((r) => ({ ...r, results: Number(r.results), documents: Number(r.documents) })));
    },
  }),
  'health.get_test': action({
    summary: 'One draw: its details, every result judged against its ranges, its documents and notes',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      const t = await db()
        .selectFrom('healthTests as t')
        .selectAll('t')
        .select([
          providerName('t.performingLabId').as('performingLab'),
          providerName('t.orderingProviderId').as('orderingProvider'),
        ])
        .select((eb) => isWeighIn(eb).$castTo<boolean>().as('weighIn'))
        .where('t.id', '=', i.id)
        .where('t.deletedAt', 'is', null)
        .executeTakeFirst();
      if (!t) throw notFound('test');
      const targets = await targetsOf(t.memberId);
      const [results, documents, notesOf] = await Promise.all([
        resultsQuery()
          .where('r.testId', '=', t.id)
          .orderBy('r.panel')
          .orderBy('b.sortOrder')
          .orderBy('b.name')
          .execute(),
        healthFiles().where(filesOn('testId', t.id)).execute().then(withFileRecords),
        db()
          .selectFrom('healthNotes')
          .select(['id', 'notedOn', 'noteType', 'title', 'body', 'status'])
          .where('testId', '=', t.id)
          .where('deletedAt', 'is', null)
          .execute(),
      ]);
      return {
        ...t,
        results: results.map((r) => shapeResult(r, targets)),
        documents,
        noteList: notesOf,
      };
    },
  }),
  'health.save_test': action({
    summary: 'Add a draw or collection, or change one. Results are added with health.save_result',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(testFields) }),
    ownOnly: ownRecord('healthTests'),
    consent: shares('healthTests'),
    run: async (ctx, { id: tid, memberId, ...v }) => {
      if (!tid && !v.collectedOn) throw invalid('Give the day it was collected.');
      return saveRecord(ctx, 'healthTests', { id: tid, memberId, visibility: v.visibility }, v);
    },
  }),
  'health.delete_test': action({
    summary: 'Delete a draw and its results',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthTests'),
    consent: async (_ctx, i) => {
      const results = await db().selectFrom('healthResults').select('id').where('testId', '=', i.id).execute();
      return results.length
        ? drops(
            'Deletes every result of it too.',
            results.map((r) => r.id),
          )
        : null;
    },
    run: (_ctx, i) => softDelete('healthTests', i.id),
  }),
  'health.save_result': action({
    summary: 'Add one result to a draw, or change one. The value is as printed; value_canonical in the marker’s unit',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), testId: id.optional(), ...partial(resultFields) }),
    ownOnly: async (ctx, i) => {
      // A change goes by the result's own draw, never by a draw the call names.
      const testId = i.id
        ? (await db().selectFrom('healthResults').select('testId').where('id', '=', i.id).executeTakeFirst())?.testId
        : i.testId;
      return !!testId && (await recordOf('healthTests', testId)).memberId === ctx.memberId;
    },
    run: async (_ctx, { id: rid, testId, value, ...v }) => {
      const values = { ...v, valueNumeric: value },
        kept = async (biomarkerId: string, there?: Parameters<typeof canonicalOf>[2]) => {
          const m = await db()
            .selectFrom('healthBiomarkers')
            .select(['id', 'canonicalUnit', 'unitConversions'])
            .where('id', '=', biomarkerId)
            .executeTakeFirst();
          return m ? canonicalOf({ ...v, value }, m, there) : {};
        };
      if (rid) {
        const r = await db()
          .selectFrom('healthResults')
          .select(['testId', 'biomarkerId', 'valueNumeric', 'unit', 'valueCanonical', 'canonicalUnit'])
          .where('id', '=', rid)
          .executeTakeFirst();
        if (!r) throw notFound('result');
        if (testId && testId !== r.testId) throw invalid('A result stays on its draw.');
        const set = given({ ...values, ...(await kept(v.biomarkerId ?? r.biomarkerId, r)) });
        if (Object.keys(set).length)
          await db()
            .updateTable('healthResults')
            .set(set as never)
            .where('id', '=', rid)
            .execute();
        return { id: rid };
      }
      if (!testId || !v.biomarkerId) throw invalid('Give the draw and the marker.');
      const t = await recordOf('healthTests', testId);
      return db()
        .insertInto('healthResults')
        .values({ ...given({ ...values, ...(await kept(v.biomarkerId)) }), testId, memberId: t.memberId } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'health.delete_result': action({
    summary: 'Delete one result',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: async (ctx, i) => {
      const r = await db().selectFrom('healthResults').select('memberId').where('id', '=', i.id).executeTakeFirst();
      return r?.memberId === ctx.memberId;
    },
    run: async (_ctx, i) => {
      const gone = await db()
        .deleteFrom('healthResults')
        .where('id', '=', i.id)
        .returning(['memberId', 'importKey', 'testId'])
        .executeTakeFirst();
      if (!gone) throw notFound('result');
      const { visibility } = await recordOf('healthTests', gone.testId);
      // An imported result stays deleted: the next import of its key skips it.
      if (gone.importKey)
        await elevate('system', () =>
          db()
            .insertInto('healthDeletedImportKeys')
            .values({
              kind: 'result',
              memberId: gone.memberId,
              importKey: gone.importKey!,
              testId: gone.testId,
              visibility,
            })
            .execute(),
        );
    },
  }),

  // ── Markers and trends ──
  'health.list_biomarkers': action({
    summary: 'The markers that can be measured, with a person’s latest result of each they have',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      search: text(200).optional(),
      measuredOnly: z.boolean().optional().describe('Only markers this person has a result for'),
      bloodWork: z
        .boolean()
        .optional()
        .describe(
          'Only blood, urine and other lab markers, not fitness ones, each with its history: every result, oldest first',
        ),
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      let q = db()
        .selectFrom('healthBiomarkers')
        .select([
          'id',
          'key',
          'name',
          'shortCode',
          'category',
          'domain',
          'canonicalUnit',
          'direction',
          'defaultOptimalLow',
          'defaultOptimalHigh',
          'conventionalLow',
          'conventionalHigh',
          'active',
        ])
        .where('deletedAt', 'is', null);
      if (i.search)
        q = q.where((eb) =>
          eb.or([
            eb('name', 'ilike', like(i.search!)),
            eb('key', 'ilike', like(i.search!)),
            eb('shortCode', 'ilike', like(i.search!)),
          ]),
        );
      if (i.bloodWork) q = q.where('domain', 'not in', FITNESS_DOMAINS);
      const now = await today();
      const [markers, targets, latest, counts, results] = await Promise.all([
        q.orderBy('category').orderBy('sortOrder').orderBy('name').execute(),
        targetsOf(memberId),
        latestResults(memberId),
        db()
          .selectFrom('healthResults as r')
          .innerJoin('healthTests as t', 't.id', 'r.testId')
          .select(['r.biomarkerId', (eb) => eb.fn.countAll<string>().as('n')])
          .where('r.memberId', '=', memberId)
          .where('t.deletedAt', 'is', null)
          .groupBy('r.biomarkerId')
          .execute(),
        i.bloodWork
          ? takenResults()
              .select(resultColumns)
              .where('r.memberId', '=', memberId)
              .where('r.biomarkerId', 'not in', fitnessMarkers)
              .orderBy('t.collectedOn')
              .orderBy('r.id')
              .execute()
              .then(withMarkers)
          : [],
      ]);
      const byMarker = new Map(latest.map((r) => [r.biomarkerId, r]));
      const n = new Map(counts.map((c) => [c.biomarkerId, Number(c.n)]));
      const history = Map.groupBy(results, (r) => r.biomarkerId);
      return markers
        .filter((m) => !i.measuredOnly || byMarker.has(m.id))
        .map((m) => ({
          ...m,
          defaultOptimalLow: num(m.defaultOptimalLow),
          defaultOptimalHigh: num(m.defaultOptimalHigh),
          conventionalLow: num(m.conventionalLow),
          conventionalHigh: num(m.conventionalHigh),
          // The range to aim for today: the person's own target, or the marker's usual one.
          optimal: targetOn(targets, m.id, now) ?? range(m.defaultOptimalLow, m.defaultOptimalHigh),
          results: n.get(m.id) ?? 0,
          latest: byMarker.get(m.id) ?? null,
          ...(i.bloodWork && {
            history: (history.get(m.id) ?? []).slice(-HISTORY).map((r, _n, all) => {
              const s = shapeResult(r, targets);
              return {
                on: r.collectedOn,
                value: resultIn(s, m.canonicalUnit || newestUnit(all)),
                comparator: s.comparator,
                status: s.status,
              };
            }),
          }),
        }));
    },
  }),
  'health.get_biomarker': action({
    summary: 'One marker over time for a person: every result, the ranges, targets, and what they took that moves it',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, id: id.optional(), key: key.optional() }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      if (!i.id === !i.key) throw invalid('Give the marker’s id or its key.');
      const m = await db()
        .selectFrom('healthBiomarkers')
        .selectAll()
        .where(i.id ? 'id' : 'key', '=', (i.id ?? i.key)!)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!m) throw notFound('marker');
      const targets = await db()
        .selectFrom('healthBiomarkerTargets')
        .select([
          'id',
          'biomarkerId',
          'optimalLow',
          'optimalHigh',
          'direction',
          'startsOn',
          'endsOn',
          'source',
          'rationale',
          'visibility',
        ])
        .where('memberId', '=', memberId)
        .where('biomarkerId', '=', m.id)
        // As targetsOf has them, so the first that covers a day is the one that counts.
        .orderBy(sql`privacy_rank(visibility)`)
        .orderBy('startsOn')
        .execute();
      const results = (
        await resultsQuery()
          .where('r.memberId', '=', memberId)
          .where('r.biomarkerId', '=', m.id)
          .orderBy('t.collectedOn')
          .orderBy('r.id')
          .execute()
      ).map((r) => shapeResult(r, targets));
      const loinc = m.loincCode
        ? await db().selectFrom('healthLoinc').selectAll().where('code', '=', m.loincCode).executeTakeFirst()
        : undefined;
      // What they took that is said to move it: by the medication's list, or an ingredient that shows up in it.
      const courses = await db()
        .selectFrom('healthMedicationCourses as c')
        .innerJoin('healthMedications as med', 'med.id', 'c.medicationId')
        .select([
          'c.id',
          'c.medicationId',
          'med.name',
          'c.startedOn',
          'c.endedOn',
          'c.status',
          'c.dailyDose',
          'c.doseUnit',
          'c.isAsNeeded',
        ])
        .where('c.memberId', '=', memberId)
        .where('c.deletedAt', 'is', null)
        .where('med.kind', '!=', 'vaccine')
        .where((eb) =>
          eb.or([
            eb(eb.val(m.key), '=', eb.fn.any('med.affectsBiomarkers')),
            eb.exists(
              eb
                .selectFrom('healthMedicationIngredients as g')
                .select('g.id')
                .whereRef('g.medicationId', '=', 'med.id')
                .where('g.biomarkerId', '=', m.id),
            ),
          ]),
        )
        .orderBy('c.startedOn')
        .execute();
      const notesOf = await db()
        .selectFrom('healthNotes')
        .select(['id', 'notedOn', 'noteType', 'title', 'body', 'status'])
        .where('memberId', '=', memberId)
        .where('deletedAt', 'is', null)
        .where((eb) =>
          eb.or([
            eb('biomarkerId', '=', m.id),
            eb(
              'resultId',
              'in',
              eb
                .selectFrom('healthResults')
                .select('id')
                .where('memberId', '=', memberId)
                .where('biomarkerId', '=', m.id),
            ),
          ]),
        )
        .orderBy('notedOn')
        .execute();
      return {
        biomarker: {
          ...m,
          conventionalLow: num(m.conventionalLow),
          conventionalHigh: num(m.conventionalHigh),
          defaultOptimalLow: num(m.defaultOptimalLow),
          defaultOptimalHigh: num(m.defaultOptimalHigh),
        },
        loinc: loinc ?? null,
        targets: targets.map((t) => ({ ...t, optimalLow: num(t.optimalLow), optimalHigh: num(t.optimalHigh) })),
        results,
        courses: courses.map((c) => ({ ...c, dailyDose: num(c.dailyDose) })),
        notes: notesOf,
      };
    },
  }),
  'health.save_biomarker': action({
    summary: 'Add a marker to the catalogue, or change one. Ranges are in its canonical unit',
    area: 'health',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...partial(biomarkerFields) }),
    run: async (_ctx, { id: bid, unitConversions, ...v }) => {
      const values = {
        ...v,
        // Cleared in the form, it is blank: no unit.
        canonicalUnit: v.canonicalUnit === '' ? null : v.canonicalUnit,
        ...(unitConversions ? { unitConversions: JSON.stringify(unitConversions) } : {}),
      };
      if (bid) {
        const there = await db()
          .selectFrom('healthBiomarkers')
          .select('canonicalUnit')
          .where('id', '=', bid)
          .where('deletedAt', 'is', null)
          .executeTakeFirst();
        if (!there) throw notFound('marker');
        const set = given({
          ...values,
          ...(staleConversions(there, { ...v, unitConversions }) && { unitConversions: '{}' }),
        });
        if (Object.keys(set).length)
          await db()
            .updateTable('healthBiomarkers')
            .set(set as never)
            .where('id', '=', bid)
            .execute();
        if (!there.canonicalUnit && v.canonicalUnit) await settleUnitless(bid, v.canonicalUnit);
        return { id: bid };
      }
      if (!v.name || !v.domain || !v.category) throw invalid('Give the marker’s name, domain and category.');
      return db()
        .insertInto('healthBiomarkers')
        .values({ ...given(values), key: v.key ?? slugify(v.name, 80) } as never)
        .returning(['id', 'key'])
        .executeTakeFirstOrThrow();
    },
  }),
  'health.save_target': action({
    summary: 'Set a person’s own optimal range for a marker from a day on, or change one',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(targetFields) }),
    ownOnly: ownRecord('healthBiomarkerTargets'),
    consent: shares('healthBiomarkerTargets'),
    run: (ctx, { id: tid, memberId, ...v }) => {
      if (!tid && (!v.biomarkerId || !v.startsOn)) throw invalid('Give the marker and the day it starts.');
      return saveRecord(ctx, 'healthBiomarkerTargets', { id: tid, memberId, visibility: v.visibility }, v);
    },
  }),
  'health.delete_target': action({
    summary: 'Delete a target',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthBiomarkerTargets'),
    run: async (_ctx, i) => {
      await recordOf('healthBiomarkerTargets', i.id);
      await db().deleteFrom('healthBiomarkerTargets').where('id', '=', i.id).execute();
    },
  }),

  // ── Providers ──
  'health.list_providers': action({
    summary: 'Labs, doctors, clinics, programs and devices',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ includeInactive: z.boolean().optional() }),
    run: async (_ctx, i) => {
      let q = db()
        .selectFrom('healthProviders as p')
        .leftJoin('contacts as c', (j) => j.onRef('c.id', '=', 'p.contactId').on('c.deletedAt', 'is', null))
        .select([
          'p.id',
          'p.key',
          'p.name',
          'p.kind',
          // Only a contact the caller can see: another's private contact stays unnamed and unlinked.
          'c.id as contactId',
          'c.displayName as contactName',
          'p.cliaNumber',
          'p.aliases',
          'p.notes',
          'p.active',
        ])
        .where('p.deletedAt', 'is', null);
      if (!i.includeInactive) q = q.where('p.active', '=', true);
      return q.orderBy('p.name').execute();
    },
  }),
  'health.save_provider': action({
    summary:
      'Add a lab, doctor, clinic, program or device, or change one. All but a device are shared contacts: give the contact, or a name to add one. Their name, phone, address and links are changed on the contact',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      key: key.optional(),
      name: name(200).optional(),
      kind: z.enum(keys(PROVIDER_KINDS)).optional(),
      contactId: id.nullable().optional(),
      cliaNumber: opt(20),
      aliases: list(50),
      notes,
      active: z.boolean().optional(),
    }),
    run: async (ctx, { id: pid, ...v }) => {
      if (!pid && !v.contactId) {
        if (!v.name || !v.kind) throw invalid('Give the provider’s name and kind.');
        if (noContact(v.kind))
          return db()
            .insertInto('healthProviders')
            .values({ ...given(v), name: v.name, kind: v.kind, key: v.key ?? slugify(v.name, 80) })
            .returning(['id', 'key'])
            .executeTakeFirstOrThrow();
        v.contactId = await medicalContact(ctx, v.name, v.kind === 'physician' ? 'person' : 'organization');
      }
      // A contact Health already has is that provider, and is changed.
      const target = pid ?? (await providerForContact(v.contactId!));
      const p = await db()
        .selectFrom('healthProviders')
        .select(['id', 'key', 'name', 'kind', 'contactId', 'createdBy'])
        .where('id', '=', target)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!p) throw notFound('provider');
      if (ctx.access.health !== 'all' && p.createdBy !== ctx.memberId)
        throw forbidden('You can change only the providers you added.');
      const { contactId, name: called, ...set } = v;
      const link: { contactId?: string; name?: string } = {};
      if (noContact(v.kind ?? p.kind)) {
        if (p.contactId || contactId) throw invalid('A device isn’t a contact. Add it as a provider of its own.');
        if (called) link.name = called;
      } else {
        if (contactId === null) throw invalid('A doctor, clinic or lab is always a contact.');
        const other = contactId && contactId !== p.contactId ? contactId : null;
        if (other || !p.contactId) {
          const to =
            other ?? (await medicalContact(ctx, called ?? p.name, v.kind === 'physician' ? 'person' : 'organization'));
          const c = await sharedContact(to);
          const taken = await db()
            .selectFrom('healthProviders')
            .select('id')
            .where('contactId', '=', to)
            .where('deletedAt', 'is', null)
            .executeTakeFirst();
          if (taken) throw conflict('That contact is already another provider in Healthcare.');
          Object.assign(link, { contactId: to, name: c.displayName });
        } else if (called && called !== p.name && !v.contactId)
          throw invalid('A provider goes by its contact’s name. Change it there, with contacts.update.');
      }
      const changes = { ...given(set), ...link };
      if (Object.keys(changes).length)
        await db().updateTable('healthProviders').set(changes).where('id', '=', p.id).execute();
      return { id: p.id, key: v.key ?? p.key };
    },
  }),
  'health.delete_provider': action({
    summary:
      'Take a provider out of Healthcare. Its contact stays. One on anyone’s doctors or records can’t be deleted',
    area: 'health',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      if (await providersInUse([i.id]))
        throw conflict(
          'This provider is on someone’s doctors or health records. Take them off there first.',
          'DOCTOR_IN_USE',
        );
      if (
        !(await db()
          .updateTable('healthProviders')
          .set({ deletedAt: new Date() })
          .where('id', '=', i.id)
          .where('deletedAt', 'is', null)
          .returning('id')
          .executeTakeFirst())
      )
        throw notFound('provider');
    },
  }),

  // ── Medications ──
  'health.list_medications': action({
    summary: 'What a person takes and has taken: every course, with the catalogue of medications and supplements',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const [medications, courses] = await Promise.all([
        db()
          .selectFrom('healthMedications as m')
          .select((eb) => [
            'm.id',
            'm.key',
            'm.name',
            'm.kind',
            'm.drugClass',
            'm.defaultForm',
            'm.defaultDoseUnit',
            'm.active',
            eb
              .selectFrom('healthMedicationIngredients as g')
              .select(eb.fn.countAll<string>().as('n'))
              .whereRef('g.medicationId', '=', 'm.id')
              .as('ingredients'),
          ])
          .where('m.deletedAt', 'is', null)
          .orderBy('m.name')
          .execute(),
        coursesOf(memberId),
      ]);
      return {
        medications: medications.map((m) => ({ ...m, ingredients: Number(m.ingredients) })),
        courses,
        today: await today(),
      };
    },
  }),
  'health.get_medication': action({
    summary: 'One medication or supplement: what is in it, and a person’s courses of it',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, id }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const m = await db()
        .selectFrom('healthMedications')
        .selectAll()
        .where('id', '=', i.id)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!m) throw notFound('medication');
      const ingredients = await db()
        .selectFrom('healthMedicationIngredients as g')
        .leftJoin('healthBiomarkers as b', 'b.id', 'g.biomarkerId')
        .select([
          'g.id',
          'g.name',
          'g.chemicalForm',
          'g.biomarkerId',
          'b.name as biomarkerName',
          'g.amount',
          'g.unit',
          'g.percentDv',
          'g.category',
          'g.isActiveIngredient',
          'g.sortOrder',
          'g.notes',
        ])
        .where('g.medicationId', '=', m.id)
        .orderBy('g.sortOrder')
        .orderBy('g.name')
        .execute();
      return {
        ...m,
        labelServingCount: num(m.labelServingCount),
        ingredients: ingredients.map((g) => ({ ...g, amount: num(g.amount), percentDv: num(g.percentDv) })),
        courses: await coursesOf(memberId, { medicationId: m.id }),
      };
    },
  }),
  'health.save_medication': action({
    summary: 'Add a medication or supplement to the catalogue, or change one',
    area: 'health',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      key: key.optional(),
      name: name(200).optional(),
      kind: z.enum(keys(MEDICATION_KINDS)).optional(),
      brandNames: list(50),
      aliases: list(50),
      rxnormCode: z
        .string()
        .regex(/^[0-9]{1,10}$/)
        .nullable()
        .optional(),
      drugClass: opt(200),
      defaultRoute: route.nullable().optional(),
      defaultForm: opt(60),
      defaultDoseUnit: opt(20),
      affectsBiomarkers: list(50, 80),
      whyTaken: z.string().max(10_000).optional(),
      notes,
      labelServingCount: decimal.positive().nullable().optional(),
      labelServingUnit: opt(40),
      active: z.boolean().optional(),
    }),
    run: async (_ctx, { id: mid, ...v }) => {
      const values = v;
      if (mid) {
        const set = given(values);
        if (
          !(await db()
            .selectFrom('healthMedications')
            .select('id')
            .where('id', '=', mid)
            .where('deletedAt', 'is', null)
            .executeTakeFirst())
        )
          throw notFound('medication');
        if (Object.keys(set).length)
          await db()
            .updateTable('healthMedications')
            .set(set as never)
            .where('id', '=', mid)
            .execute();
        return { id: mid };
      }
      if (!v.name || !v.kind) throw invalid('Give its name and kind.');
      return db()
        .insertInto('healthMedications')
        .values({ ...given(values), key: v.key ?? slugify(v.name, 80) } as never)
        .returning(['id', 'key'])
        .executeTakeFirstOrThrow();
    },
  }),
  'health.save_ingredient': action({
    summary: 'Add or change one ingredient of a medication, per label serving',
    area: 'health',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      medicationId: id.optional(),
      name: name(200).optional(),
      chemicalForm: opt(200),
      biomarkerId: id.nullable().optional(),
      amount: decimal.min(0).optional(),
      unit: z.string().trim().min(1).max(20).optional(),
      percentDv: decimal.min(0).nullable().optional(),
      category: z
        .enum(['vitamin', 'mineral', 'fatty_acid', 'amino_acid', 'botanical', 'carotenoid', 'probiotic', 'other'])
        .nullable()
        .optional(),
      isActiveIngredient: z.boolean().optional(),
      sortOrder: z.number().int().nullable().optional(),
      notes,
    }),
    run: async (_ctx, { id: gid, ...v }) => {
      const values = v;
      if (gid) {
        const set = given(values);
        delete set['medicationId'];
        if (
          !(await db().selectFrom('healthMedicationIngredients').select('id').where('id', '=', gid).executeTakeFirst())
        )
          throw notFound('ingredient');
        if (Object.keys(set).length)
          await db()
            .updateTable('healthMedicationIngredients')
            .set(set as never)
            .where('id', '=', gid)
            .execute();
        return { id: gid };
      }
      if (!v.medicationId || !v.name || v.amount === undefined || !v.unit)
        throw invalid('Give the medication, the ingredient’s name, its amount and unit.');
      return db()
        .insertInto('healthMedicationIngredients')
        .values(given(values) as never)
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'health.delete_ingredient': action({
    summary: 'Remove an ingredient from a medication',
    area: 'health',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      if (
        !(await db()
          .deleteFrom('healthMedicationIngredients')
          .where('id', '=', i.id)
          .returning('id')
          .executeTakeFirst())
      )
        throw notFound('ingredient');
    },
  }),
  'health.save_course': action({
    summary: 'Record a course of taking something, or change one. To change the dose, use health.change_dose',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(courseFields) }),
    ownOnly: ownRecord('healthMedicationCourses'),
    consent: shares('healthMedicationCourses'),
    run: (ctx, { id: cid, memberId, ...v }) => {
      if (!cid && (!v.medicationId || !v.startedOn)) throw invalid('Give what it is and the day it started.');
      return saveRecord(ctx, 'healthMedicationCourses', { id: cid, memberId, visibility: v.visibility }, v);
    },
  }),
  'health.change_dose': action({
    summary: 'Change the dose of a course: it ends the day before, marked as replaced, and a new one starts that day',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      startsOn: date,
      doseAmount: decimal.min(0).nullable().optional(),
      doseUnit: opt(20),
      doseFormCount: decimal.positive().nullable().optional(),
      frequency: opt(120),
      dailyDose: decimal.min(0).nullable().optional(),
      timing: opt(200),
      notes,
    }),
    ownOnly: ownRecord('healthMedicationCourses'),
    run: async (_ctx, { id: cid, startsOn, ...dose }) => {
      const c = await db()
        .selectFrom('healthMedicationCourses')
        .selectAll()
        .where('id', '=', cid)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!c) throw notFound('course');
      if (!['active', 'paused', 'planned'].includes(c.status))
        throw invalid('Only a course being taken, paused or planned changes dose. Start a new one.');
      if (c.endedOn && c.endedOn < startsOn) throw invalid('That course had already ended. Start a new one.');
      if (startsOn <= c.startedOn) throw invalid('The new dose starts after the course did.');
      await db()
        .updateTable('healthMedicationCourses')
        .set({
          endedOn: addDays(startsOn, -1),
          // Only a dose being taken is superseded: a paused or planned one stays as it was, so it never counts as taken.
          status: c.status === 'active' ? 'superseded' : c.status,
          stopReason: 'Dose changed',
        })
        .where('id', '=', cid)
        .execute();
      const { id: _i, createdAt: _c, updatedAt: _u, createdBy: _b, deletedAt: _d, ...rest } = c;
      return db()
        .insertInto('healthMedicationCourses')
        .values({
          ...rest,
          ...given(dose),
          startedOn: startsOn,
          endedOn: c.endedOn,
          status: c.status,
          stopReason: c.endedOn ? c.stopReason : null,
          notes: dose.notes ?? '',
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'health.delete_course': action({
    summary: 'Delete a course',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthMedicationCourses'),
    run: (_ctx, i) => softDelete('healthMedicationCourses', i.id),
  }),

  // ── Eyes ──
  'health.list_vision': action({
    summary: 'A person’s glasses and contact lens prescriptions, newest exam first',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const rows = await db()
        .selectFrom('healthVisionPrescriptions as v')
        .selectAll('v')
        .select(providerName('v.providerId').as('provider'))
        .where('v.memberId', '=', memberId)
        .where('v.deletedAt', 'is', null)
        .orderBy('v.examinedOn', 'desc')
        .orderBy('v.eye', 'desc')
        .execute();
      const n = (k: keyof (typeof rows)[number]) => (r: (typeof rows)[number]) => num(r[k] as string | null);
      return rows.map((r) => ({
        ...r,
        sphere: n('sphere')(r),
        cylinder: n('cylinder')(r),
        addPower: n('addPower')(r),
        addPower2: n('addPower2')(r),
        prismHorizontal: n('prismHorizontal')(r),
        prismVertical: n('prismVertical')(r),
        pdDistance: n('pdDistance')(r),
        pdNear: n('pdNear')(r),
      }));
    },
  }),
  'health.save_vision': action({
    summary: 'Record one eye’s prescription from an exam, or change one',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(visionFields) }),
    ownOnly: ownRecord('healthVisionPrescriptions'),
    consent: shares('healthVisionPrescriptions'),
    run: (ctx, { id: vid, memberId, ...v }) => {
      if (!vid && (!v.eye || !v.examinedOn)) throw invalid('Give the eye and the day of the exam.');
      return saveRecord(ctx, 'healthVisionPrescriptions', { id: vid, memberId, visibility: v.visibility }, v);
    },
  }),
  'health.delete_vision': action({
    summary: 'Delete an eye prescription',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthVisionPrescriptions'),
    run: (_ctx, i) => softDelete('healthVisionPrescriptions', i.id),
  }),

  // ── Conditions ──
  'health.list_conditions': action({
    summary: 'A person’s conditions, active first',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      return db()
        .selectFrom('healthConditions as c')
        .selectAll('c')
        .select(providerName('c.providerId').as('provider'))
        .where('c.memberId', '=', memberId)
        .where('c.deletedAt', 'is', null)
        .orderBy(sql`c.status = 'resolved'`)
        .orderBy('c.name')
        .execute();
    },
  }),
  'health.save_condition': action({
    summary: 'Record a condition, or change one',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(conditionFields) }),
    ownOnly: ownRecord('healthConditions'),
    consent: shares('healthConditions'),
    run: (ctx, { id: cid, memberId, ...v }) => {
      if (!cid && !v.name) throw invalid('Give the condition’s name.');
      return saveRecord(ctx, 'healthConditions', { id: cid, memberId, visibility: v.visibility }, v);
    },
  }),
  'health.delete_condition': action({
    summary: 'Delete a condition',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthConditions'),
    run: (_ctx, i) => softDelete('healthConditions', i.id),
  }),

  // ── Notes ──
  'health.list_notes': action({
    summary:
      'A person’s health notes, newest first. Questions for the doctor that are still open make the next visit’s list',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      noteType: noteFields.noteType,
      status: noteFields.status,
      ...page,
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      let q = db()
        .selectFrom('healthNotes')
        .selectAll()
        .where('memberId', '=', memberId)
        .where('deletedAt', 'is', null);
      if (i.noteType) q = q.where('noteType', '=', i.noteType);
      if (i.status) q = q.where('status', '=', i.status);
      return q.orderBy('notedOn', 'desc').orderBy('id', 'desc').limit(i.limit).offset(i.offset).execute();
    },
  }),
  'health.save_note': action({
    summary:
      'Write a health note, or change one. It may be about one record: a marker, draw, result, medication, course, eye prescription or provider',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(noteFields) }),
    ownOnly: ownRecord('healthNotes'),
    consent: shares('healthNotes'),
    run: async (ctx, { id: nid, memberId, ...v }) => {
      const named = (Object.keys(noteTargets) as (keyof typeof noteTargets)[]).filter((k) => v[k]);
      if (named.length > 1) throw invalid('A note is about one record at most.');
      if (!nid && (!v.notedOn || !v.body)) throw invalid('Give the day the note is about, and the note.');
      const set: typeof v = { ...v };
      // Pointing it at one record lets go of any other.
      if (named.length) for (const k of Object.keys(noteTargets) as (keyof typeof noteTargets)[]) set[k] ??= null;
      set.visibility = await privateWith(
        named.length || !nid ? v : await storedTargets(nid),
        v.visibility,
        nid ? await recordOf('healthNotes', nid) : undefined,
      );
      return saveRecord(ctx, 'healthNotes', { id: nid, memberId, visibility: set.visibility }, set);
    },
  }),
  'health.delete_note': action({
    summary: 'Delete a health note',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthNotes'),
    run: (_ctx, i) => softDelete('healthNotes', i.id),
  }),

  // ── Documents ──
  'health.list_documents': action({
    summary: 'The reports and scans behind a person’s records, newest first',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, ...page }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      return (
        healthFiles()
          .where('h.memberId', '=', memberId)
          // An insurance card shows its own photos.
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('healthInsurance as c')
                  .select('c.id')
                  .where((w) =>
                    w.or([w('c.frontDocumentId', '=', w.ref('h.id')), w('c.backDocumentId', '=', w.ref('h.id'))]),
                  ),
              ),
            ),
          )
          .orderBy(sql`h.dated_on desc nulls last`)
          .orderBy('h.createdAt', 'desc')
          .limit(i.limit)
          .offset(i.offset)
          .execute()
          .then(withFileRecords)
      );
    },
  }),
  'health.list_file_records': action({
    summary: 'The draws, visits, medication courses and eye prescriptions of a person that a file can be about',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const { rows } = await sql<NamedRecord>`
        select 'test' as type, id, collected_on::text as "on", name as label, false as vaccine from health_tests where member_id = ${memberId} and deleted_at is null
        union all select 'visit', id, visit_on::text, coalesce(reason, kind), false from health_visits where member_id = ${memberId} and deleted_at is null
        union all select 'course', c.id, c.started_on::text, m.name, m.kind is not distinct from 'vaccine' from health_medication_courses c left join health_medications m on m.id = c.medication_id
          where c.member_id = ${memberId} and c.deleted_at is null
        union all select 'vision', id, examined_on::text, eye, false from health_vision_prescriptions where member_id = ${memberId} and deleted_at is null
        order by 3 desc, 1, 4 limit 500`.execute(db());
      return rows;
    },
  }),
  'health.upload_document': action({
    summary:
      'Add a report or scan to a person’s health records, optionally about their draws, visits, courses or eye prescriptions',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: healthDocumentInput.extend({ contentBase64: z.base64().max(14_000_000) }),
    ownOnly: (ctx, i) => (i.memberId ?? ctx.memberId) === ctx.memberId,
    prepare: (ctx, i) => prepareUpload(ctx, Buffer.from(i.contentBase64, 'base64')),
    run: (ctx, { contentBase64: _c, ...i }, file) => addHealthDocument(ctx, i, file),
  }),
  'health.download_document': action({
    summary: 'Read a health document (up to 10 MB)',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const f = await readHealthDocument(ctx, i.id, 10 * 1024 * 1024);
      return { name: f.name, mime: f.mime, contentBase64: f.bytes.toString('base64') };
    },
  }),
  'health.update_document': action({
    summary: 'Change what a health document is, its date, or the records it is about',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      name: name(200).optional(),
      folderId: id.optional().describe('Move it to another folder in the person’s Health folder in Documents'),
      ...partial(docMeta),
    }),
    ownOnly: ownRecord('healthDocuments'),
    consent: shares('healthDocuments'),
    run: async (ctx, { id: did, name: fileName, folderId, records, ...v }) => {
      const stored = await recordOf('healthDocuments', did),
        { memberId } = stored;
      await refuseCardPhoto(ctx, did);
      if ((v.visibility || v.documentType || records) && (await isCardPhoto(did)))
        throw invalid('This is the photo of an insurance card. Who sees it, and what it is, follow the card.');
      const chosen = records && (await checkFileRecords(memberId, records));
      if (folderId) await holdFolders();
      const set = given(v);
      const visibility = await privateWithAll(chosen ?? (await storedFileRecords(did)), v.visibility, stored);
      if (visibility) set.visibility = visibility;
      // The record before its file, as deleting it does.
      await saveRecord(ctx, 'healthDocuments', { id: did, visibility }, set);
      if (fileName || folderId) await refileHealthFile(did, { name: fileName, folderId });
      if (chosen) {
        // The list given is the whole list: what it leaves out lets go.
        const keep = await storedFileRecords(did);
        const key = (r: FileRecord) => `${r.type}:${r.id}`;
        const wanted = new Set(chosen.map(key));
        for (const r of keep.filter((x) => !wanted.has(key(x))))
          await db()
            .deleteFrom('healthDocumentLinks')
            .where('healthDocumentId', '=', did)
            .where(FILE_RECORD[r.type], '=', r.id)
            .execute();
        await linkFileRecords(did, memberId, chosen);
      }
    },
  }),
  'health.delete_document': action({
    summary: 'Delete a health document',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthDocuments'),
    run: async (ctx, i) => {
      await refuseCardPhoto(ctx, i.id);
      await softDelete('healthDocuments', i.id);
    },
  }),
};

// ── What several views share ─────────────────────────────────────────────────────────

/** The person's conditions that aren't resolved. */
export const conditionsOf = (memberId: string) =>
  db()
    .selectFrom('healthConditions')
    .select(['id', 'name', 'status', 'diagnosedOn'])
    .where('memberId', '=', memberId)
    .where('deletedAt', 'is', null)
    .where('status', '!=', 'resolved')
    .orderBy('name')
    .execute();
/** The questions the person means to ask at a visit and hasn't had answered. */
export const openQuestions = (memberId: string, order: 'oldest' | 'newest' = 'oldest', limit = 100) =>
  db()
    .selectFrom('healthNotes')
    .select(['id', 'notedOn', 'title', 'body', 'followUpOn', 'visibility'])
    .where('memberId', '=', memberId)
    .where('deletedAt', 'is', null)
    .where('noteType', '=', 'question_for_doctor')
    .where('status', '=', 'open')
    .orderBy('notedOn', order === 'oldest' ? 'asc' : 'desc')
    .orderBy('id')
    .limit(limit)
    .execute();

// ── Courses, as they read ─────────────────────────────────────────────────────────────

/** A person's courses: all of them, of one medicine or kind, from one visit, or those taken on a day. */
export async function coursesOf(
  memberId: string,
  only: { medicationId?: string; activeOn?: string; visitId?: string; kind?: 'vaccine' } = {},
) {
  let q = db()
    .selectFrom('healthMedicationCourses as c')
    .innerJoin('healthMedications as m', 'm.id', 'c.medicationId')
    .selectAll('c')
    .select(['m.name as medication', 'm.kind'])
    .select(providerName('c.prescriberId').as('prescriber'))
    .where('c.memberId', '=', memberId)
    .where('c.deletedAt', 'is', null);
  if (only.medicationId) q = q.where('c.medicationId', '=', only.medicationId);
  if (only.visitId) q = q.where('c.visitId', '=', only.visitId);
  if (only.kind) q = q.where('m.kind', '=', only.kind);
  // Taken on a day: an active course, or one whose dose changes later and is still taken until then.
  // A vaccine is given, never being taken.
  if (only.activeOn)
    q = q
      .where('m.kind', '!=', 'vaccine')
      .where('c.status', 'in', ['active', 'superseded'])
      .where('c.startedOn', '<=', only.activeOn)
      .where((eb) => eb.or([eb('c.endedOn', 'is', null), eb('c.endedOn', '>=', only.activeOn!)]));
  const rows = await q.orderBy('c.startedOn', 'desc').execute();
  return rows.map((c) => ({
    ...c,
    doseAmount: num(c.doseAmount),
    doseFormCount: num(c.doseFormCount),
    dailyDose: num(c.dailyDose),
    quantityDispensed: num(c.quantityDispensed),
  }));
}
/** What a person takes now. A course's status decides it, not a missing end date: an as-needed cream with no end may be stopped. */
export async function activeCourses(memberId: string, on: string) {
  return coursesOf(memberId, { activeOn: on });
}

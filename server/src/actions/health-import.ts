import { sql } from 'kysely';
import { z } from 'zod';
import { action, friendly, given } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { AppError, conflict, forbidden, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db } from '../db/db.ts';
import { slugify } from './contacts.ts';
import {
  biomarkerFields,
  canonicalOf,
  checkPrivate,
  isHidden,
  narrower,
  onlyOnce,
  twinsOf,
  noteFields,
  noteTargets,
  num,
  person,
  personOf,
  resultFields,
  settleUnitless,
  staleConversions,
  testFields,
  visibility,
  type Visibility,
} from './health.ts';

// Bulk imports, for a tracker's export or an agent reading a report: markers, then days (a draw with its results), then
// notes. Every record carries the sender's own stable name for it, its import key, so sending it again changes what
// differs and adds nothing. Each record is saved in a savepoint of its own, and one that can't be saved is answered with
// a code and a reason while the others are kept. An import never changes who sees a record already there, and never
// brings back one that was deleted.

const VISIBILITIES = visibility.options;
const importKey = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('Your own stable name for this record, such as garmin:2025-06-13:resting_hr. Sent again, it changes it.');
/** A list whose entries are each checked on their own, so one that doesn't fit is answered and the rest are still saved. */
const each = <T extends z.ZodType>(entry: T, max: number) =>
  z
    .array(
      z.union([entry, z.unknown().describe('An entry that doesn’t fit is answered with why; the rest are saved.')]),
    )
    .min(1)
    .max(max);

const markerRow = z.strictObject({ importKey, ...biomarkerFields });
const { visitId: _visit, ...testValues } = testFields;
const { biomarkerId: _marker, ...resultValues } = resultFields;
const resultRow = z.strictObject({
  importKey,
  biomarkerId: resultFields.biomarkerId.nullable().optional().describe('The marker’s id, when it is known'),
  biomarkerKey: z.string().trim().min(1).max(80).nullable().optional().describe('Else the marker’s key'),
  biomarker: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Else its LOINC code, key, name or one of its aliases, matched in that order'),
  ...resultValues,
});
const MAX_DAYS = 100,
  MAX_RESULTS = 2000;
const dayRow = z.strictObject({
  importKey,
  test: z.strictObject(testValues).describe('The draw or the day’s collection, with health_save_test’s fields'),
  results: z
    .array(z.union([resultRow, z.unknown()]))
    .max(500)
    .optional()
    .describe('Its results. One that doesn’t fit is answered with why; the rest are saved.'),
});
const noteKeys = new Set(Object.keys(noteTargets));
type NoteValues = Omit<typeof noteFields, keyof typeof noteTargets>;
const noteRow = z.strictObject({
  importKey,
  ...(Object.fromEntries(Object.entries(noteFields).filter(([k]) => !noteKeys.has(k))) as NoteValues),
});

// ── Answers ──────────────────────────────────────────────────────────────────────────

export type Status = 'created' | 'updated' | 'unchanged' | 'skipped' | 'failed';
export interface Problem {
  index: number;
  importKey: string | null;
  status: 'skipped' | 'failed';
  code: string;
  message: string;
  /** For a result: the index of its day. */
  day?: number;
}
class Tally {
  counts: Record<Status, number> = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  problems: Problem[] = [];
}
const keyOf = (raw: unknown): string | null => {
  const k = (raw as { importKey?: unknown } | null)?.importKey;
  return typeof k === 'string' ? k.slice(0, 200) : null;
};
const notParsed = (e: z.ZodError): AppError => {
  const issue = e.issues[0]!;
  return invalid(`${issue.path.join('.') || 'The entry'}: ${issue.message}`);
};
const deleted = () => new AppError(409, 'DELETED', 'It was deleted, so the import doesn’t bring it back.');
/** Whether an import key is one of a record deleted for good, as far as the caller could have seen it. */
const wasDeleted = async (memberId: string, kind: 'test' | 'result' | 'note', key: string): Promise<boolean> =>
  !!(await db()
    .selectFrom('healthDeletedImportKeys')
    .select('id')
    .where('memberId', '=', memberId)
    .where('kind', '=', kind)
    .where('importKey', '=', key)
    .executeTakeFirst());
/**
 * The record an import key stands for, of those the caller sees. One that more people see than the sender asked is left
 * as it is, and the sender told: what they meant for fewer never goes where the others would read it.
 */
function theOne<T extends { visibility: Visibility; deletedAt: Date | null }>(
  rows: T[],
  asked: Visibility | undefined,
): T | undefined {
  const live = rows.filter((r) => !r.deletedAt);
  if (rows.length && !live.length) throw deleted();
  // Of those no more people see than asked, the one for the same eyes first.
  const open = asked ? live.filter((r) => narrower(r.visibility, asked) === r.visibility) : live,
    fits = open.find((r) => r.visibility === asked) ?? open.find((r) => !isHidden(r.visibility)) ?? open[0];
  if (live.length && !fits)
    throw conflict(
      'It is already here, seen by more people than you asked, so nothing was changed. Change who sees it first, or leave visibility out.',
      'SEEN_BY_MORE',
    );
  return fits;
}

/**
 * One record's work in a savepoint of its own: whatever the database refuses rolls back only this record. A refusal a
 * person can act on is answered as it is; anything else is logged and answered with a generic reason.
 */
async function step<T>(name: string, work: () => Promise<T>): Promise<T | AppError> {
  await sql`savepoint ${sql.id(name)}`.execute(db());
  try {
    const out = await work();
    await sql`release savepoint ${sql.id(name)}`.execute(db());
    return out;
  } catch (error) {
    await sql`rollback to savepoint ${sql.id(name)}`.execute(db());
    const e = friendly(error);
    if (e instanceof AppError) return e;
    logger.error({ err: error }, 'A health import entry failed');
    return new AppError(500, 'INTERNAL', 'Something went wrong with this entry. It wasn’t saved.');
  }
}
function record(t: Tally, index: number, key: string | null, out: Status | AppError, day?: number): void {
  if (!(out instanceof AppError)) {
    t.counts[out]++;
    return;
  }
  const status = out.code === 'DELETED' ? 'skipped' : 'failed';
  t.counts[status]++;
  t.problems.push({
    index,
    importKey: key,
    status,
    code: out.code,
    message: out.message,
    ...(day === undefined ? {} : { day }),
  });
}

// ── Changing what is there ───────────────────────────────────────────────────────────

const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
/** Whether a stored value is the one sent: numeric arrives as text, a time with its seconds, json as an object. */
function same(column: string, stored: unknown, sent: unknown): boolean {
  if (typeof sent === 'number') return num(stored as string | null) === sent;
  if (column === 'collectedTime' && typeof sent === 'string' && typeof stored === 'string')
    return stored.slice(0, 8) === (sent.length === 5 ? `${sent}:00` : sent);
  if (sent !== null && typeof sent === 'object') return stable(stored) === stable(sent);
  return (stored ?? null) === (sent ?? null);
}
/** The fields sent that differ from the row. */
const changes = (row: Record<string, unknown>, sent: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(given(sent)).filter(([k, v]) => !same(k, row[k], v)));
type Upsertable = 'healthBiomarkers' | 'healthTests' | 'healthResults' | 'healthNotes';
/** Writes the changes. The policies leave out, without a word, a row the caller sees but may not change. */
async function change(t: Upsertable, rid: string, set: Record<string, unknown>): Promise<'updated' | 'unchanged'> {
  if (!Object.keys(set).length) return 'unchanged';
  const done = await db()
    .updateTable(t)
    .set(set as never)
    .where('id', '=', rid)
    .executeTakeFirst();
  if (!done.numUpdatedRows) throw forbidden('You can’t change that one.');
  return 'updated';
}

// ── Markers ──────────────────────────────────────────────────────────────────────────

interface Marker {
  id: string;
  key: string;
  name: string;
  loincCode: string | null;
  aliases: string[];
  canonicalUnit: string | null;
  unitConversions: unknown;
}
type ResultRow = z.output<typeof resultRow>;
const LOINC = /^[0-9]{1,7}-[0-9]$/;
/** Finds a result's marker by its id, else its key, else as imports match: LOINC, key, name, alias. Two that fit is an error. */
async function markerFinder(): Promise<(r: ResultRow) => Marker | AppError> {
  const all: Marker[] = await db()
    .selectFrom('healthBiomarkers')
    .select(['id', 'key', 'name', 'loincCode', 'aliases', 'canonicalUnit', 'unitConversions'])
    .where('deletedAt', 'is', null)
    .execute();
  const one = (hits: Marker[], q: string): Marker | AppError | null =>
    hits.length === 1
      ? hits[0]!
      : hits.length > 1
        ? invalid(`More than one marker fits “${q}”. Send its id or key.`, 'AMBIGUOUS_MARKER')
        : null;
  return (r) => {
    const byId = r.biomarkerId ? all.find((m) => m.id === r.biomarkerId) : undefined;
    if (byId) return byId;
    const byKey = r.biomarkerKey ? all.find((m) => m.key === r.biomarkerKey!.toLowerCase()) : undefined;
    if (byKey) return byKey;
    const q = r.biomarker;
    if (!q) return invalid('No marker has that id or key. Add it to the markers first.', 'UNKNOWN_MARKER');
    const lower = q.toLowerCase();
    return (
      (LOINC.test(q)
        ? one(
            all.filter((m) => m.loincCode === q),
            q,
          )
        : null) ??
      one(
        all.filter((m) => m.key === lower),
        q,
      ) ??
      one(
        all.filter((m) => m.name.toLowerCase() === lower),
        q,
      ) ??
      one(
        all.filter((m) => m.aliases.some((a) => a.toLowerCase() === lower)),
        q,
      ) ??
      invalid(`No marker is called “${q}”. Add it to the markers first.`, 'UNKNOWN_MARKER')
    );
  };
}
/** A marker by its import key, else the catalogue's marker with the same key, which becomes the import's; else a new one. */
async function importMarker(m: z.output<typeof markerRow>): Promise<Status> {
  const { importKey: k, ...sent } = m,
    values = { ...sent, canonicalUnit: sent.canonicalUnit === '' ? null : sent.canonicalUnit };
  const key = values.key ?? slugify(values.name, 80);
  const written = (s: Record<string, unknown>) =>
    'unitConversions' in s ? { ...s, unitConversions: JSON.stringify(s['unitConversions']) } : s;
  const there =
    (await db().selectFrom('healthBiomarkers').selectAll().where('importKey', '=', k).executeTakeFirst()) ??
    (await db()
      .selectFrom('healthBiomarkers')
      .selectAll()
      .where('key', '=', key)
      .where('deletedAt', 'is', null)
      .where('importKey', 'is', null)
      .executeTakeFirst());
  if (there?.deletedAt) throw deleted();
  if (there) {
    const set = changes(there, staleConversions(there, values) ? { ...values, unitConversions: {} } : values);
    await change('healthBiomarkers', there.id, written(there.importKey === k ? set : { ...set, importKey: k }));
    if (!there.canonicalUnit && values.canonicalUnit) await settleUnitless(there.id, values.canonicalUnit);
    return Object.keys(set).length || there.importKey !== k ? 'updated' : 'unchanged';
  }
  await db()
    .insertInto('healthBiomarkers')
    .values({ ...written(given(values)), key, importKey: k } as never)
    .execute();
  return 'created';
}

// ── Days ─────────────────────────────────────────────────────────────────────────────

type Day = z.output<typeof dayRow>;
/**
 * The day's draw: the one with its import key, else one already there for that day (by accession number, or the same
 * day, source and name) that no import has claimed, which it claims; else a new one.
 */
async function importTest(ctx: Ctx, memberId: string, d: Day): Promise<{ id: string; status: Status }> {
  const { visibility, ...fields } = d.test;
  const mine = theOne(
    await db()
      .selectFrom('healthTests')
      .selectAll()
      .where('memberId', '=', memberId)
      .where('importKey', '=', d.importKey)
      .orderBy('createdAt')
      .execute(),
    visibility,
  );
  if (!mine && (await wasDeleted(memberId, 'test', d.importKey))) throw deleted();
  const there =
    mine ??
    (await db()
      .selectFrom('healthTests')
      .selectAll()
      .where('memberId', '=', memberId)
      .where('deletedAt', 'is', null)
      .where('importKey', 'is', null)
      .$if(!!fields.accessionNumber, (q) => q.where('accessionNumber', '=', fields.accessionNumber!))
      .$if(!fields.accessionNumber, (q) =>
        q
          .where('collectedOn', '=', fields.collectedOn)
          .where('sourceType', '=', fields.sourceType ?? 'clinical_lab')
          .where('accessionNumber', 'is', null)
          .where(sql<boolean>`name is not distinct from ${fields.name?.trim() || null}`),
      )
      // Results asked to be seen by fewer people never go on a draw more people see.
      .$if(!!visibility, (q) =>
        q.where(
          'visibility',
          'in',
          VISIBILITIES.filter((v) => narrower(v, visibility!) === v),
        ),
      )
      .orderBy('createdAt')
      .orderBy('id')
      .executeTakeFirst());
  if (there) {
    const set = changes(there, fields),
      twins = await twinsOf('healthTests', there.id);
    await change('healthTests', there.id, mine ? set : { ...set, importKey: d.importKey });
    await onlyOnce('healthTests', there.id, twins);
    return { id: there.id, status: Object.keys(set).length || !mine ? 'updated' : 'unchanged' };
  }
  checkPrivate(ctx, memberId, visibility);
  const made = await db()
    .insertInto('healthTests')
    .values({ ...given(fields), ...(visibility ? { visibility } : {}), memberId, importKey: d.importKey } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  await onlyOnce('healthTests', made.id);
  return { id: made.id, status: 'created' };
}

async function importResult(memberId: string, testId: string, r: ResultRow, m: Marker): Promise<Status> {
  const { importKey: k, biomarkerId: _i, biomarkerKey: _k, biomarker: _q, value, ...v } = r;
  const there = await db()
    .selectFrom('healthResults as r')
    .innerJoin('healthTests as t', 't.id', 'r.testId')
    .selectAll('r')
    .select('t.deletedAt as testDeletedAt')
    .where('r.memberId', '=', memberId)
    .where('r.importKey', '=', k)
    // On a draw for other eyes it is another record, and says nothing here.
    .where(
      sql<boolean>`least(privacy_rank(t.visibility), 3)
        = (select least(privacy_rank(visibility), 3) from health_tests where id = ${testId})`,
    )
    .orderBy(sql`r.test_id = ${testId}`, 'desc')
    .executeTakeFirst();
  if (there?.testDeletedAt) throw deleted();
  // One in a unit of its own is converted again each time, as the marker's conversions may have been mended since.
  const again = r.valueCanonical === undefined && (r.unit ?? there?.unit)?.trim(),
    before = there && (again ? { ...there, valueCanonical: null } : there),
    values = { ...v, valueNumeric: value, ...canonicalOf(r, m, before), biomarkerId: m.id };
  if (there) {
    if (there.testId !== testId) throw conflict('That import key is a result on another draw.');
    return change('healthResults', there.id, changes(there, values));
  }
  if (await wasDeleted(memberId, 'result', k)) throw deleted();
  await db()
    .insertInto('healthResults')
    .values({ ...given(values), importKey: k, testId, memberId } as never)
    .execute();
  return 'created';
}

// ── Notes ────────────────────────────────────────────────────────────────────────────

async function importNote(ctx: Ctx, memberId: string, n: z.output<typeof noteRow>): Promise<Status> {
  const { importKey: k, visibility, ...fields } = n;
  const there = theOne(
    await db()
      .selectFrom('healthNotes')
      .selectAll()
      .where('memberId', '=', memberId)
      .where('importKey', '=', k)
      .orderBy('createdAt')
      .execute(),
    visibility,
  );
  if (!there && (await wasDeleted(memberId, 'note', k))) throw deleted();
  if (there) return change('healthNotes', there.id, changes(there, fields));
  checkPrivate(ctx, memberId, visibility);
  await db()
    .insertInto('healthNotes')
    .values({ ...given(fields), ...(visibility ? { visibility } : {}), memberId, importKey: k } as never)
    .execute();
  return 'created';
}

// ── The actions ──────────────────────────────────────────────────────────────────────

const own = (ctx: Ctx, i: { memberId?: string | undefined }) => (i.memberId ?? ctx.memberId) === ctx.memberId;
const answer = (t: Tally) => ({ ...t.counts, problems: t.problems });

export const healthImport = {
  'health.import_biomarkers': action({
    summary:
      'Add or change many markers at once, each named by an import key; a marker already there with the same key becomes that import’s. Load them before the days that use them',
    area: 'health',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ markers: each(markerRow, 500) }),
    run: async (_ctx, i) => {
      const t = new Tally();
      for (const [index, raw] of i.markers.entries()) {
        const p = markerRow.safeParse(raw);
        const out = p.success ? await step('import_marker', () => importMarker(p.data)) : notParsed(p.error);
        record(t, index, keyOf(raw), out);
      }
      return answer(t);
    },
  }),
  'health.import_results': action({
    summary:
      'Add or change many days of results at once: each day is a draw with its results nested in it, made when it isn’t there yet. Every draw and result has an import key, so sending it again changes only what differs; one that can’t be saved is answered with why, and the rest are kept',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ ...person, days: each(dayRow, MAX_DAYS) }),
    ownOnly: own,
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const total = i.days.reduce<number>((n, d) => {
        const r = (d as { results?: unknown } | null)?.results;
        return n + (Array.isArray(r) ? r.length : 0);
      }, 0);
      if (total > MAX_RESULTS) throw invalid(`Send at most ${MAX_RESULTS} results in one call.`);
      const marker = await markerFinder();
      const tests = new Tally(),
        results = new Tally(),
        days: { index: number; importKey: string | null; testId: string | null }[] = [];
      for (const [index, raw] of i.days.entries()) {
        const p = dayRow.safeParse(raw);
        const dayKey = keyOf(raw);
        const test = p.success ? await step('import_day', () => importTest(ctx, memberId, p.data)) : notParsed(p.error);
        record(tests, index, dayKey, test instanceof AppError ? test : test.status);
        days.push({ index, importKey: dayKey, testId: test instanceof AppError ? null : test.id });
        const seen = new Set<string>();
        for (const [n, rawResult] of (p.success ? (p.data.results ?? []) : []).entries()) {
          const key = keyOf(rawResult);
          // A day whose draw wasn't saved saves none of its results: each is answered with the day's reason.
          if (test instanceof AppError) {
            record(results, n, key, test, index);
            continue;
          }
          const r = resultRow.safeParse(rawResult);
          let out: Status | AppError;
          if (!r.success) out = notParsed(r.error);
          else if (seen.has(r.data.importKey))
            out = invalid('That import key is on an earlier result of this day.', 'DUPLICATE');
          else if ((r.data.value ?? null) === null && !r.data.valueText) out = invalid('Give a value or a text value.');
          else {
            seen.add(r.data.importKey);
            const m = marker(r.data);
            const row = r.data;
            out =
              m instanceof AppError ? m : await step('import_result', () => importResult(memberId, test.id, row, m));
          }
          record(results, n, key, out, index);
        }
      }
      return { memberId, tests: answer(tests), results: answer(results), days };
    },
  }),
  'health.import_notes': action({
    summary:
      'Add or change many health notes at once, each named by an import key, so sending it again changes only what differs; one that can’t be saved is answered with why, and the rest are kept',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ ...person, notes: each(noteRow, 1000) }),
    ownOnly: own,
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const t = new Tally();
      for (const [index, raw] of i.notes.entries()) {
        const p = noteRow.safeParse(raw);
        const out = p.success ? await step('import_note', () => importNote(ctx, memberId, p.data)) : notParsed(p.error);
        record(t, index, keyOf(raw), out);
      }
      return { memberId, ...answer(t) };
    },
  }),
};

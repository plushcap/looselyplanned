import { SOURCE_TYPES } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, date, friendly, given } from '../core/action.ts';
import { AppError, conflict, forbidden, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db } from '../db/db.ts';
import { checkPrivate, keys, num, opt, person, personOf, resultFields, visibility } from './health.ts';

// Many results in one call, from a tracker, a lab's export or an agent reading a report. Each row names itself with an
// external id, so a retry changes what it already made and adds nothing, and a row that can't be saved is answered with
// why while the others are kept.

const { biomarkerId: _byId, ...resultValues } = resultFields;
const row = z.strictObject({
  externalId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      'Your own name for this result, the same each time it is sent, such as garmin:2024-03-14:resting_hr. Sending it again changes that result instead of adding one.',
    ),
  collectedOn: date.describe('The day it was measured or collected'),
  biomarker: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('The marker: its id, LOINC code, key, name or one of its aliases, matched in that order'),
  testName: opt(200).describe('The draw it belongs to, such as "Annual panel". Leave it out for a day’s readings.'),
  accessionNumber: opt(80).describe('The lab’s accession number, when the report has one: it names the draw'),
  ...resultValues,
});
type Row = z.output<typeof row>;
const MAX_ROWS = 500;

export type Status = 'created' | 'updated' | 'unchanged' | 'skipped' | 'failed';
export interface Outcome {
  index: number;
  externalId: string | null;
  status: Status;
  resultId?: string;
  testId?: string;
  error?: { code: string; message: string };
}
const failed = (index: number, externalId: string | null, code: string, message: string): Outcome => ({
  index,
  externalId,
  status: 'failed',
  error: { code, message },
});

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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOINC = /^[0-9]{1,7}-[0-9]$/;
/** Finds a marker the way every import does: LOINC, then key, then name, then an alias. Two that fit is an error. */
async function markerFinder(): Promise<(q: string) => Marker | AppError> {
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
  return (q) => {
    const lower = q.toLowerCase();
    return (
      (UUID.test(q)
        ? one(
            all.filter((m) => m.id === lower),
            q,
          )
        : null) ??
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
/** The value in the marker's own unit, when the row didn't give it and the marker says how. */
function canonical(r: Row, m: Marker): { valueCanonical?: number | null; canonicalUnit?: string | null } {
  if (r.valueCanonical !== undefined || r.value === null || r.value === undefined || !m.canonicalUnit) return {};
  const unit = r.unit?.trim();
  if (!unit || unit === m.canonicalUnit) return { valueCanonical: r.value, canonicalUnit: m.canonicalUnit };
  const by = (m.unitConversions as Record<string, unknown>)[unit];
  return typeof by === 'number' && Number.isFinite(by)
    ? { valueCanonical: Math.round(r.value * by * 1e6) / 1e6, canonicalUnit: m.canonicalUnit }
    : {};
}
const same = (a: unknown, b: unknown): boolean =>
  typeof b === 'number' ? num(a as string | null) === b : (a ?? null) === (b ?? null);

// ── One row ──────────────────────────────────────────────────────────────────────────

interface Batch {
  memberId: string;
  sourceType: keyof typeof SOURCE_TYPES & string;
  visibility: z.output<typeof visibility> | undefined;
  /** The draws found or made so far, by the row's draw key. Only rows that were kept add to it. */
  tests: Map<string, string>;
}
const testKey = (r: Row): string =>
  r.accessionNumber ? `a:${r.collectedOn}:${r.accessionNumber}` : `d:${r.collectedOn}:${r.testName?.trim() ?? ''}`;

/** The draw a row belongs to: one with its accession number, else the day's draw from this source with its name. */
async function testFor(b: Batch, r: Row): Promise<{ id: string; made: boolean }> {
  const known = b.tests.get(testKey(r));
  if (known) return { id: known, made: false };
  const name = r.testName?.trim() || null;
  const found = await db()
    .selectFrom('healthTests')
    .select(['id', 'collectedOn'])
    .where('memberId', '=', b.memberId)
    .where('deletedAt', 'is', null)
    .$if(!!r.accessionNumber, (q) => q.where('accessionNumber', '=', r.accessionNumber!))
    .$if(!r.accessionNumber, (q) =>
      q
        .where('collectedOn', '=', r.collectedOn)
        .where('sourceType', '=', b.sourceType)
        .where('accessionNumber', 'is', null)
        .where(sql<boolean>`name is not distinct from ${name}`),
    )
    .orderBy('createdAt')
    .orderBy('id')
    .executeTakeFirst();
  if (found) {
    if (found.collectedOn !== r.collectedOn)
      throw conflict(`That accession number is on a draw from ${found.collectedOn}.`);
    return { id: found.id, made: false };
  }
  const made = await db()
    .insertInto('healthTests')
    .values({
      memberId: b.memberId,
      collectedOn: r.collectedOn,
      name,
      accessionNumber: r.accessionNumber || null,
      sourceType: b.sourceType,
      ...(b.visibility ? { visibility: b.visibility } : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { id: made.id, made: true };
}

async function importRow(b: Batch, index: number, r: Row, m: Marker): Promise<Outcome & { madeTest?: string }> {
  const { externalId, collectedOn: _on, biomarker: _q, testName: _n, accessionNumber: _a, value, ...v } = r;
  const values = given({ ...v, valueNumeric: value, ...canonical(r, m) });
  const base = { index, externalId };
  const existing = await db()
    .selectFrom('healthResults as r')
    .innerJoin('healthTests as t', 't.id', 'r.testId')
    .selectAll('r')
    .select(['t.collectedOn', 't.deletedAt as testDeletedAt'])
    .where('r.memberId', '=', b.memberId)
    .where('r.externalId', '=', externalId)
    .executeTakeFirst();
  if (existing) {
    const at = { ...base, resultId: existing.id, testId: existing.testId };
    if (existing.testDeletedAt)
      return {
        ...at,
        status: 'skipped',
        error: { code: 'DELETED', message: 'Its draw was deleted, so it isn’t brought back.' },
      };
    if (existing.collectedOn !== r.collectedOn || existing.biomarkerId !== m.id)
      throw conflict('That external id is already a result for another day or marker.');
    const changed = Object.fromEntries(
      Object.entries(values).filter(([k, x]) => !same(existing[k as keyof typeof existing], x)),
    );
    if (!Object.keys(changed).length) return { ...at, status: 'unchanged' };
    // The policies leave out, without a word, a result the caller sees but may not change.
    const done = await db()
      .updateTable('healthResults')
      .set(changed as never)
      .where('id', '=', existing.id)
      .executeTakeFirst();
    if (!done.numUpdatedRows) throw forbidden('You can’t change that result.');
    return { ...at, status: 'updated' };
  }
  const test = await testFor(b, r);
  const made = await db()
    .insertInto('healthResults')
    .values({ ...values, biomarkerId: m.id, externalId, testId: test.id, memberId: b.memberId } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  return {
    ...base,
    status: 'created',
    resultId: made.id,
    testId: test.id,
    ...(test.made ? { madeTest: test.id } : {}),
  };
}

// ── The action ───────────────────────────────────────────────────────────────────────

export const healthImport = {
  'health.import_results': action({
    summary:
      'Add many results at once, making each day’s draw when there is none yet. Each row has an external id, so sending it again changes it and adds nothing; a row that can’t be saved is answered with why and the rest are kept',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      sourceType: z.enum(keys(SOURCE_TYPES)).describe('Where the results came from: a device, a clinical lab, …'),
      visibility: visibility.optional().describe('Who sees the draws this makes. Draws already there keep theirs.'),
      rows: z
        .array(
          z.union([
            row,
            z.unknown().describe('A row that doesn’t fit is answered with why; the other rows are still saved.'),
          ]),
        )
        .min(1)
        .max(MAX_ROWS),
    }),
    ownOnly: (ctx, i) => (i.memberId ?? ctx.memberId) === ctx.memberId,
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      checkPrivate(ctx, memberId, i.visibility);
      const marker = await markerFinder();
      const batch: Batch = { memberId, sourceType: i.sourceType, visibility: i.visibility, tests: new Map() };
      const seen = new Set<string>(),
        outcomes: Outcome[] = [],
        testsMade: string[] = [];
      for (const [index, raw] of i.rows.entries()) {
        const parsed = row.safeParse(raw);
        if (!parsed.success) {
          const ext = (raw as { externalId?: unknown } | null)?.externalId;
          const issue = parsed.error.issues[0]!;
          outcomes.push(
            failed(
              index,
              typeof ext === 'string' ? ext.slice(0, 200) : null,
              'INVALID',
              `${issue.path.join('.') || 'The row'}: ${issue.message}`,
            ),
          );
          continue;
        }
        const r = parsed.data;
        if (seen.has(r.externalId)) {
          outcomes.push(
            failed(index, r.externalId, 'DUPLICATE', 'That external id is on an earlier row of this batch.'),
          );
          continue;
        }
        seen.add(r.externalId);
        if ((r.value ?? null) === null && !r.valueText) {
          outcomes.push(failed(index, r.externalId, 'INVALID', 'Give a value or a text value.'));
          continue;
        }
        const m = marker(r.biomarker);
        if (m instanceof AppError) {
          outcomes.push(failed(index, r.externalId, m.code, m.message));
          continue;
        }
        // Each row in a savepoint of its own, so a row the database refuses takes nothing else with it.
        await sql`savepoint import_row`.execute(db());
        try {
          const { madeTest, ...outcome } = await importRow(batch, index, r, m);
          await sql`release savepoint import_row`.execute(db());
          if (outcome.status === 'created' && outcome.testId) batch.tests.set(testKey(r), outcome.testId);
          if (madeTest) testsMade.push(madeTest);
          outcomes.push(outcome);
        } catch (error) {
          await sql`rollback to savepoint import_row`.execute(db());
          const e = friendly(error);
          if (e instanceof AppError) outcomes.push(failed(index, r.externalId, e.code, e.message));
          else {
            logger.error({ err: error, index }, 'A health import row failed');
            outcomes.push(
              failed(index, r.externalId, 'INTERNAL', 'Something went wrong with this row. It wasn’t saved.'),
            );
          }
        }
      }
      const count = (s: Status) => outcomes.filter((o) => o.status === s).length;
      return {
        memberId,
        created: count('created'),
        updated: count('updated'),
        unchanged: count('unchanged'),
        skipped: count('skipped'),
        failed: count('failed'),
        testsMade,
        rows: outcomes,
      };
    },
  }),
};

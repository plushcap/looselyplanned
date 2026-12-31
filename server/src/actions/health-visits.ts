import { CARE_ROLES, VISIT_KINDS, VISIT_STATUSES } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, id, name, page, text } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import {
  activeCourses,
  conditionsOf,
  coursesOf,
  filesOn,
  healthFiles,
  withFileRecords,
  keys,
  latestResults,
  notes,
  openQuestions,
  opt,
  ownRecord,
  partial,
  person,
  medicalContact,
  isHidden,
  narrower,
  personOf,
  providerForContact,
  providerName,
  heldRecord,
  recordOf,
  resultsQuery,
  saveRecord,
  shapeResult,
  shares,
  softDelete,
  targetsOf,
  visibility,
  type Visibility,
} from './health.ts';
import { dosesOf } from './health-vaccines.ts';
import { hiddenWork, mayChangeWork, releaseWork } from '../services/planning.ts';
import { insertTask, mayHaveTask, takeTasks } from './tasks.ts';
import { changeable } from './contacts.ts';
import { keptFromPerson, whoSeesHidden } from '../services/readers.ts';
import { holdContacts } from '../services/providers.ts';
import { practiceDetails, practiceJobs, practicesOf, visitsToPractices, type Practice } from '../services/practices.ts';

// Visits, the care team, and the reports a family hands to a doctor, a school or a sitter.

const visitFields = {
  visitOn: date,
  visitTime: z.iso.time().nullable().optional(),
  kind: z.enum(keys(VISIT_KINDS)).optional(),
  status: z.enum(keys(VISIT_STATUSES)).optional(),
  providerId: id.nullable().optional(),
  reason: opt(500),
  summary: z.string().max(20_000).optional(),
  followUpOn: date.nullable().optional().describe('When to go back. Setting it adds a task to book that visit'),
  visibility: visibility.optional(),
};
const careFields = {
  providerId: id,
  role: z.enum(keys(CARE_ROLES)).optional(),
  isPrimary: z.boolean().optional(),
  startedOn: date.nullable().optional(),
  endedOn: date.nullable().optional(),
  notes,
  visibility: visibility.optional(),
};

/** The contact behind a provider, when the caller sees it. */
const providerContact = (column: string) =>
  sql<
    string | null
  >`(select c.id from health_providers p join contacts c on c.id = p.contact_id and c.deleted_at is null
    where p.id = ${sql.ref(column)})`;
/** The place on the care team a visit of a kind suggests, for a doctor a visit brings onto it. */
const ROLE_FOR_VISIT: Record<string, keyof typeof CARE_ROLES> = {
  checkup: 'primary_care',
  sick: 'primary_care',
  telehealth: 'primary_care',
  specialist: 'specialist',
  dental: 'dentist',
  eye: 'eye_care',
  therapy: 'therapist',
};

/** A visit as the caller sees it, with its provider's name and contact. */
async function visitOf(visitId: string) {
  const v = await db()
    .selectFrom('healthVisits as v')
    .selectAll('v')
    .select(providerName('v.providerId').as('provider'))
    .select(providerContact('v.providerId').as('contactId'))
    .where('v.id', '=', visitId)
    .where('v.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!v) throw notFound('visit');
  return v;
}

/**
 * A follow-up day becomes a task to book the visit: private, so only its maker and the person it is for see it, and
 * named without the reason. Moving the day moves the open task, or makes a new one when the writer can't reach it;
 * clearing the day drops it. Someone who can't change tasks gets none.
 */
/** What its own person's follow-up is called. Anyone else's says whose it is. */
const OWN_FOLLOW_UP = 'Book a follow-up visit';
async function followUpTask(
  ctx: Ctx,
  v: { id: string; memberId: string; followUpOn: string | null | undefined; taskId: string | null; visibility: string },
): Promise<void> {
  if (v.followUpOn === undefined) return;
  if (!mayHaveTask(ctx)) return;
  // An agent's deletes wait for its person, so clearing the day as one lets go of the task and leaves it be. So does
  // someone who couldn't delete the work items that would go with it.
  if (v.taskId && (v.followUpOn || (!ctx.agent && (mayChangeWork(ctx) || !(await hiddenWork(v.taskId)))))) {
    const moved = await db()
      .updateTable('tasks')
      .set(
        v.followUpOn
          ? {
              dueOn: v.followUpOn,
              // A start someone gave it can't stay after a day moved to before it.
              startOn: sql<string | null>`case when start_on <= ${v.followUpOn}::date then start_on end`,
            }
          : { deletedAt: sql`now()` },
      )
      .where('id', '=', v.taskId)
      .where('completedAt', 'is', null)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (moved.numUpdatedRows > 0n && v.followUpOn) return;
    if (moved.numUpdatedRows > 0n) await releaseWork(v.taskId);
  }
  if (!v.followUpOn) {
    if (v.taskId) await db().updateTable('healthVisits').set({ taskId: null }).where('id', '=', v.id).execute();
    return;
  }
  const who = await db()
    .selectFrom('members')
    .select(['name', 'role'])
    .where('id', '=', v.memberId)
    .executeTakeFirstOrThrow();
  // A Kid books nothing, someone who keeps only their own tasks gives none away, and a visit kept from its person
  // tells them nothing: the task is the writer's then.
  const toPerson =
    who.role !== 'kid' &&
    ctx.access.tasks === 'all' &&
    (v.visibility === 'person_and_adults' || v.visibility === 'everyone');
  const assigneeId = toPerson ? v.memberId : ctx.memberId;
  const taskId = await insertTask(
    {
      title: assigneeId === v.memberId ? OWN_FOLLOW_UP : `${OWN_FOLLOW_UP} for ${who.name}`,
      dueOn: v.followUpOn,
      assigneeId,
    },
    { private: true, healthVisitId: v.id },
  );
  await db().updateTable('healthVisits').set({ taskId }).where('id', '=', v.id).execute();
}

async function recordOfVisit(id: string) {
  const v = await db()
    .selectFrom('healthVisits')
    .select(['id', 'memberId', 'taskId', 'visibility', 'followUpOn'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!v) throw notFound('visit');
  return v;
}
/**
 * The follow-up task after a visit was saved: on the day given. When the visit was just hidden, nobody it is hidden from
 * keeps one; where nobody has it then, the writer gets their own for the same day.
 */
async function settleFollowUp(
  ctx: Ctx,
  v: Awaited<ReturnType<typeof recordOfVisit>>,
  followUpOn: string | null | undefined,
  hidden: boolean,
): Promise<void> {
  const taken =
    hidden &&
    (await elevate('system', async () => {
      const { lost, kept } = await takeTasks(
        ctx,
        { healthVisitId: v.id },
        v.memberId,
        await whoSeesHidden('health', v),
      );
      if (lost) await db().updateTable('healthVisits').set({ taskId: kept }).where('id', '=', v.id).execute();
      // Someone else's now, it says whose visit it is for.
      if (kept)
        await sql`update tasks t set title = t.title || ' for ' || m.name from members m
          where t.id = ${kept} and m.id = ${v.memberId} and t.assignee_id <> m.id and t.title = ${OWN_FOLLOW_UP}`.execute(
          db(),
        );
      return lost && { taskId: kept };
    }));
  // The visit as saved has the day the task was for.
  await followUpTask(ctx, taken ? { ...v, ...taken } : { ...v, followUpOn });
}
/**
 * The doctors a visit brought onto the care team are seen no wider than the visit, unless another visit as open as the
 * entry names them too. One its person added stays theirs to see, and one kept for the adults stays the adults'.
 */
async function hideDoctorsWithVisit(v: { id: string; memberId: string; visibility: Visibility }): Promise<void> {
  await elevate('system', async () => {
    // More than one, when the visit's doctor was changed.
    const entries = await db()
      .selectFrom('healthCareTeam')
      .select(['id', 'providerId', 'visibility', 'createdBy'])
      .where('fromVisitId', '=', v.id)
      .where(sql<boolean>`privacy_rank(visibility) > privacy_rank(${v.visibility}::item_visibility)`)
      .execute();
    const kept = await keptFromPerson(v.memberId);
    for (const entry of entries) {
      // What its person added, or the adults kept from them, goes on without the visit.
      const other =
        kept && (v.visibility === 'adults' ? entry.createdBy === v.memberId : entry.visibility === 'adults')
          ? { id: null }
          : await db()
              .selectFrom('healthVisits')
              .select('id')
              .where('memberId', '=', v.memberId)
              .where('providerId', '=', entry.providerId)
              .where('id', '!=', v.id)
              .where('deletedAt', 'is', null)
              .where(sql<boolean>`privacy_rank(visibility) >= privacy_rank(${entry.visibility}::item_visibility)`)
              .executeTakeFirst();
      if (other) {
        await db().updateTable('healthCareTeam').set({ fromVisitId: other.id }).where('id', '=', entry.id).execute();
        continue;
      }
      // Those who see the visit may have the doctor there already: the two become one.
      const there = await db()
        .selectFrom('healthCareTeam')
        .select('id')
        .where('memberId', '=', v.memberId)
        .where('providerId', '=', entry.providerId)
        .where('id', '!=', entry.id)
        .where('visibility', '=', v.visibility)
        .executeTakeFirst();
      if (there) await sql`select merge_care_entries(${there.id}, ${entry.id})`.execute(db());
      else
        await db().updateTable('healthCareTeam').set({ visibility: v.visibility }).where('id', '=', entry.id).execute();
    }
  });
}

/** The day of the person's last done visit before this one, with the same provider when there was one. */
async function lastVisitBefore(memberId: string, on: string, providerId: string | null) {
  return (
    await db()
      .selectFrom('healthVisits')
      .select('visitOn')
      .where('memberId', '=', memberId)
      .where('deletedAt', 'is', null)
      .where('status', '=', 'done')
      .where('visitOn', '<', on)
      .orderBy(sql`provider_id is not distinct from ${providerId}`, 'desc')
      .orderBy('visitOn', 'desc')
      .limit(1)
      .executeTakeFirst()
  )?.visitOn;
}

/** What the person keeps in Family that a doctor or a sitter needs, as far as the caller sees it. Someone given only a
 * person's health may not see their Family page: `familyHidden` says so, so nobody reads a hidden allergy as none. */
const profileOf = (memberId: string) =>
  db()
    .selectFrom('members as m')
    .leftJoin('memberProfiles as p', 'p.memberId', 'm.id')
    .select(['m.id', 'm.name', 'p.birthDate', 'p.biologicalSex', 'p.allergies', 'p.emergencyContact'])
    .select(
      sql<boolean>`not (access_to('family') in ('all', 'view')
        or (m.id = current_member_id() and (access_to('family') = 'own' or is_person())))`.as('familyHidden'),
    )
    .where('m.id', '=', memberId)
    .executeTakeFirstOrThrow();
/** For a page that is printed: someone with two entries for a doctor, each for other eyes, has the more private one. */
const eachDoctorOnce = <T extends { providerId: string; visibility: Visibility }>(team: T[]): T[] =>
  team.filter(
    (t) =>
      !team.some(
        (o) => o !== t && o.providerId === t.providerId && narrower(o.visibility, t.visibility) !== t.visibility,
      ),
  );
/** A person's doctors, dentists and the rest, with how to reach each from their contact where the caller sees it, and
 * their last and next visit with that person among the visits the caller sees. "current" leaves out the ones whose
 * time with the person has ended (archived); "past" is only those. */
const careTeamOf = (memberId: string, now: string, which: 'current' | 'past' | 'all' = 'all') =>
  db()
    .selectFrom('healthCareTeam as t')
    .innerJoin('healthProviders as p', (j) => j.onRef('p.id', '=', 't.providerId').on('p.deletedAt', 'is', null))
    .leftJoin('contacts as k', (j) => j.onRef('k.id', '=', 'p.contactId').on('k.deletedAt', 'is', null))
    .leftJoin('contactDirectory as c', 'c.id', 'k.id')
    .select([
      't.id',
      't.memberId',
      't.providerId',
      't.role',
      't.isPrimary',
      't.startedOn',
      't.endedOn',
      't.notes',
      't.visibility',
      'p.name as provider',
      'p.kind as providerKind',
      // An archived contact is out of the directory, and still the doctor's.
      'k.id as contactId',
      'c.phone',
      'c.email',
      'c.website',
      'c.booking',
      'c.city',
      'c.employer',
      'c.jobTitle',
    ])
    .select((eb) => [
      eb.or([eb('t.endedOn', 'is', null), eb('t.endedOn', '>', now)]).as('current'),
      eb
        .selectFrom('healthVisits as v')
        .select((v) => v.fn.max('v.visitOn').as('d'))
        .whereRef('v.memberId', '=', 't.memberId')
        .whereRef('v.providerId', '=', 't.providerId')
        .where('v.deletedAt', 'is', null)
        .where('v.status', '=', 'done')
        .as('lastVisitOn'),
      eb
        .selectFrom('healthVisits as v')
        .select((v) => v.fn.min('v.visitOn').as('d'))
        .whereRef('v.memberId', '=', 't.memberId')
        .whereRef('v.providerId', '=', 't.providerId')
        .where('v.deletedAt', 'is', null)
        .where('v.status', '=', 'planned')
        .where('v.visitOn', '>=', now)
        .as('nextVisitOn'),
    ])
    .where('t.memberId', '=', memberId)
    .$if(which === 'current', (q) => q.where((eb) => eb.or([eb('t.endedOn', 'is', null), eb('t.endedOn', '>', now)])))
    .$if(which === 'past', (q) => q.where('t.endedOn', '<=', now))
    .orderBy(sql`t.ended_on is not null and t.ended_on <= ${now}`)
    .orderBy('t.isPrimary', 'desc')
    .orderBy('t.role')
    .orderBy('p.name')
    .execute();

/** What the person takes on a day, in the few fields a doctor or a sitter reads. */
const takingOn = async (memberId: string, on: string) =>
  (await activeCourses(memberId, on)).map((c) => ({
    id: c.id,
    medication: c.medication,
    kind: c.kind,
    doseAmount: c.doseAmount,
    doseUnit: c.doseUnit,
    dailyDose: c.dailyDose,
    frequency: c.frequency,
    isAsNeeded: c.isAsNeeded,
    startedOn: c.startedOn,
  }));

export const healthVisits = {
  // ── Visits ──
  'health.list_visits': action({
    summary: 'A person’s doctor visits, planned ones first and then the rest, newest first',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person, status: z.enum(keys(VISIT_STATUSES)).optional(), ...page }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      return db()
        .selectFrom('healthVisits as v')
        .select([
          'v.id',
          'v.memberId',
          'v.visitOn',
          'v.visitTime',
          'v.kind',
          'v.status',
          'v.providerId',
          'v.reason',
          'v.followUpOn',
          'v.visibility',
        ])
        .select(providerName('v.providerId').as('provider'))
        .where('v.memberId', '=', memberId)
        .where('v.deletedAt', 'is', null)
        .$if(!!i.status, (q) => q.where('v.status', '=', i.status!))
        .orderBy(sql`v.status = 'planned'`, 'desc')
        .orderBy(sql`case when v.status = 'planned' then v.visit_on end`)
        .orderBy('v.visitOn', 'desc')
        .orderBy('v.id', 'desc')
        .limit(i.limit)
        .offset(i.offset)
        .execute();
    },
  }),
  'health.get_visit': action({
    summary:
      'One visit: when, with whom and why, and what came of it: the draw taken, prescriptions, eye exam, notes and files',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      const v = await visitOf(i.id);
      const [tests, courses, vision, noteList, documents, task] = await Promise.all([
        db()
          .selectFrom('healthTests')
          .select(['id', 'collectedOn', 'name'])
          .where('visitId', '=', v.id)
          .where('deletedAt', 'is', null)
          .orderBy('collectedOn')
          .execute(),
        coursesOf(v.memberId, { visitId: v.id }),
        db()
          .selectFrom('healthVisionPrescriptions')
          .select(['id', 'eye', 'examinedOn', 'rxType'])
          .where('visitId', '=', v.id)
          .where('deletedAt', 'is', null)
          .orderBy('eye', 'desc')
          .execute(),
        db()
          .selectFrom('healthNotes')
          .select(['id', 'notedOn', 'noteType', 'title', 'body', 'status'])
          .where('visitId', '=', v.id)
          .where('deletedAt', 'is', null)
          .orderBy('notedOn')
          .orderBy('id')
          .execute(),
        healthFiles().where(filesOn('visitId', v.id)).execute().then(withFileRecords),
        v.taskId
          ? db()
              .selectFrom('tasks')
              .select(['id', 'title', 'dueOn', 'completedAt'])
              .where('id', '=', v.taskId)
              .where('deletedAt', 'is', null)
              .executeTakeFirst()
          : undefined,
      ]);
      return {
        ...v,
        tests,
        courses,
        vision,
        noteList,
        documents,
        task: task ?? null,
      };
    },
  }),
  'health.save_visit': action({
    summary:
      'Plan a visit, or change one. A doctor from Contacts not yet among the person’s doctors joins them. A follow-up day adds a private task to book the next visit',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      ...person,
      ...partial(visitFields),
      contactId: id.optional().describe('The doctor’s contact, in place of providerId'),
    }),
    ownOnly: ownRecord('healthVisits'),
    consent: shares('healthVisits'),
    run: async (ctx, { id: vid, memberId, contactId, ...v }) => {
      if (!vid && !v.visitOn) throw invalid('Give the day of the visit.');
      if (contactId) {
        if (v.providerId) throw invalid('Choose a contact or a provider, not both.');
        v.providerId = await providerForContact(contactId);
      }
      const was = vid && v.visibility && (await heldRecord('healthVisits', vid, 'change')).visibility;
      const { id: saved } = await saveRecord(ctx, 'healthVisits', { id: vid, memberId, visibility: v.visibility }, v);
      if (v.providerId) {
        // Seeing a doctor from Contacts makes them one of the person's doctors; one already there stays. An adults-only
        // visit adds none: the person would see on their doctors whom the adults kept from them.
        const stored = await db()
          .selectFrom('healthVisits as v')
          .innerJoin('healthProviders as p', 'p.id', 'v.providerId')
          .select(['v.memberId', 'v.providerId', 'v.kind', 'v.visibility'])
          .where('v.id', '=', saved)
          .where('p.contactId', 'is not', null)
          .where('p.deletedAt', 'is', null)
          .executeTakeFirst();
        const there =
          stored?.providerId &&
          (await db()
            .selectFrom('healthCareTeam')
            .select('id')
            .where('memberId', '=', stored.memberId)
            .where('providerId', '=', stored.providerId)
            .executeTakeFirst());
        if (stored?.providerId && !there && stored.visibility !== 'adults')
          await db()
            .insertInto('healthCareTeam')
            .values({
              memberId: stored.memberId,
              providerId: stored.providerId,
              role: ROLE_FOR_VISIT[stored.kind] ?? 'other',
              visibility: stored.visibility,
              fromVisitId: saved,
            })
            .onConflict((oc) => oc.doNothing())
            .execute();
      }
      const now = await recordOfVisit(saved),
        changed = !!was && was !== now.visibility;
      if (changed) await hideDoctorsWithVisit(now);
      await settleFollowUp(ctx, now, v.followUpOn, changed && isHidden(now.visibility));
      return { id: saved };
    },
  }),
  'health.complete_visit': action({
    summary:
      'Mark a visit done, with its summary and the doctor’s answer to each open question. Each answer is kept as a note on the visit and closes its question',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      summary: visitFields.summary,
      followUpOn: visitFields.followUpOn,
      answers: z
        .array(z.strictObject({ questionId: id, answer: z.string().trim().min(1).max(20_000) }))
        .max(50)
        .optional(),
    }),
    ownOnly: ownRecord('healthVisits'),
    run: async (ctx, i) => {
      const v = await visitOf(i.id);
      if (v.status === 'cancelled') throw invalid('That visit was cancelled. Plan it again first.');
      await saveRecord(
        ctx,
        'healthVisits',
        { id: v.id },
        { status: 'done', summary: i.summary, followUpOn: i.followUpOn },
      );
      const answers = i.answers ?? [];
      const questions = answers.length
        ? await db()
            .selectFrom('healthNotes')
            .select(['id', 'title', 'body', 'visibility'])
            .where(
              'id',
              'in',
              answers.map((a) => a.questionId),
            )
            .where('memberId', '=', v.memberId)
            .where('noteType', '=', 'question_for_doctor')
            .where('deletedAt', 'is', null)
            .execute()
        : [];
      for (const a of answers) {
        const q = questions.find((x) => x.id === a.questionId);
        if (!q) throw notFound('question');
        // An answer shows no wider than the visit, nor than its question.
        const vis = narrower(v.visibility, q.visibility as Visibility);
        await saveRecord(
          ctx,
          'healthNotes',
          { memberId: v.memberId, visibility: vis },
          {
            notedOn: v.visitOn,
            noteType: 'answer_from_doctor',
            title: (q.title ?? q.body).slice(0, 200),
            body: a.answer,
            status: 'resolved',
            visitId: v.id,
            visibility: vis,
          },
        );
        await db().updateTable('healthNotes').set({ status: 'answered' }).where('id', '=', q.id).execute();
      }
      await settleFollowUp(ctx, await recordOfVisit(v.id), i.followUpOn, false);
      return { id: v.id };
    },
  }),
  'health.delete_visit': action({
    summary: 'Delete a visit. What was recorded at it stays, no longer tied to it',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthVisits'),
    run: (_ctx, i) => softDelete('healthVisits', i.id),
  }),
  'health.prep_sheet': action({
    summary:
      'What to bring to a visit: the reason, open questions, what the person takes, conditions and allergies, and results and symptoms since their last visit. When familyHidden is true, the birth date, allergies and emergency contact are hidden from you, not missing: say so',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      const v = await visitOf(i.id);
      const [since, now] = [await lastVisitBefore(v.memberId, v.visitOn, v.providerId), await today()];
      const [profile, questions, courses, conditions, results, symptoms, targets] = await Promise.all([
        profileOf(v.memberId),
        openQuestions(v.memberId),
        takingOn(v.memberId, now),
        conditionsOf(v.memberId),
        resultsQuery()
          .where('r.memberId', '=', v.memberId)
          .$if(!!since, (q) => q.where('t.collectedOn', '>', since!))
          .where('t.collectedOn', '<=', v.visitOn)
          .orderBy('t.collectedOn', 'desc')
          .orderBy('b.category')
          .orderBy('b.name')
          .limit(200)
          .execute(),
        db()
          .selectFrom('healthNotes')
          .select(['id', 'notedOn', 'noteType', 'title', 'body'])
          .where('memberId', '=', v.memberId)
          .where('deletedAt', 'is', null)
          .where('noteType', 'in', ['symptom', 'side_effect'])
          .$if(!!since, (q) => q.where('notedOn', '>', since!))
          .where('notedOn', '<=', v.visitOn)
          .orderBy('notedOn', 'desc')
          .limit(50)
          .execute(),
        targetsOf(v.memberId),
      ]);
      return {
        visit: v,
        person: {
          name: profile.name,
          birthDate: profile.birthDate,
          allergies: profile.allergies,
          familyHidden: profile.familyHidden,
        },
        since: since ?? null,
        questions,
        courses,
        conditions,
        results: results.map((r) => shapeResult(r, targets)),
        symptoms,
      };
    },
  }),

  // ── Care team ──
  'health.list_care_team': action({
    summary:
      'A person’s doctors: their doctor, dentist, eye doctor and others, with phone, email, website, booking link, city, the practice they work at and their last and next visit. Archived ones, whose time with the person ended, come last',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      ...person,
      show: z.enum(['current', 'past', 'all']).default('all').describe('past: only the archived ones'),
    }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId),
        now = await today();
      const team = await careTeamOf(memberId, now, i.show);
      const at = (doctor: boolean) =>
        team.flatMap((t) => (t.contactId && (t.providerKind === 'physician') === doctor ? [t.contactId] : []));
      const practices = await practicesOf(at(true)),
        itself = await practiceDetails(at(false)),
        visits = await visitsToPractices(memberId, [...new Set([...practices.values()].map((p) => p.id))], now);
      // A practice on the team is its own. A doctor's comes with the visits that named only the practice.
      const practiceOf = (
        cid: string | null,
      ): (Practice & { specialty?: string; lastVisitOn?: string | null; nextVisitOn?: string | null }) | null => {
        const theirs = cid && practices.get(cid);
        return theirs ? { ...theirs, ...visits.get(theirs.id) } : (cid && itself.get(cid)) || null;
      };
      return team.map((t) => ({ ...t, practice: practiceOf(t.contactId) }));
    },
  }),
  'health.set_practice': action({
    summary:
      'Set the practice where a doctor sees patients, and their specialty there. The job at the practice before ends and stays in their history',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({
        contactId: id.describe('The doctor’s contact. Someone who isn’t a doctor in Healthcare yet becomes one.'),
        practiceId: id
          .nullable()
          .optional()
          .describe('The practice’s contact, an organization. null for none, which ends every one.'),
        practiceName: name()
          .optional()
          .describe('In place of practiceId: the practice by name. One not in shared Contacts yet is added.'),
        specialty: text(120).optional().describe('Such as "Family medicine". Left as it is when left out.'),
        keepOthers: z
          .boolean()
          .default(false)
          .describe('true adds this practice beside the ones they have, and ends none.'),
        main: z
          .boolean()
          .default(true)
          .describe('Whether it is the one shown as theirs. false leaves that as it is, for one who has a practice.'),
      })
      .refine((i) => i.practiceId === undefined || i.practiceName === undefined, {
        message: 'Give the practice’s contact or its name, not both.',
      })
      .refine((i) => i.main || i.keepOthers, { message: 'main: false goes with keepOthers: true.' }),
    run: async (ctx, i) => {
      const doctor = await changeable(ctx, i.contactId);
      if (doctor.kind !== 'person') throw invalid('A doctor is a person. This contact is an organization.');
      // One change of a doctor's practice at a time, so two never make the same job twice.
      await holdContacts([doctor.id], 'change');
      const known = await db()
        .selectFrom('healthProviders')
        .select('kind')
        .where('id', '=', await providerForContact(doctor.id))
        .executeTakeFirstOrThrow();
      if (known.kind !== 'physician')
        throw conflict(
          'Healthcare has this contact as something other than a doctor. Change that with health.save_provider.',
        );
      const jobs = await practiceJobs([doctor.id]),
        now = jobs[0];
      const to = i.practiceName ? await medicalContact(ctx, i.practiceName, 'organization') : i.practiceId;
      if (to) {
        const practice = await db().selectFrom('contacts').select('kind').where('id', '=', to).executeTakeFirst();
        if (!practice) throw notFound('practice');
        if (practice.kind !== 'organization') throw invalid('A practice is an organization. This contact is a person.');
        await providerForContact(to);
      }
      const target = to === undefined ? now?.organizationId : to;
      if (i.specialty !== undefined && !target)
        throw invalid('Choose the practice first. The specialty is kept with it.');
      const change = (jobIds: string[], set: { isCurrent?: boolean; isMainPractice?: boolean; jobTitle?: string }) =>
        jobIds.length ? db().updateTable('contactEmployment').set(set).where('id', 'in', jobIds).execute() : null;
      // None means none, however many they work at. A change leaves only the practice shown as theirs.
      if (!i.keepOthers && now && target !== now.organizationId)
        await change(
          jobs.filter((j) => !target || j.organizationId === now.organizationId).map((j) => j.id),
          { isCurrent: false, isMainPractice: false },
        );
      if (!target) return;
      const isMain = i.main || !now;
      if (isMain)
        await change(
          jobs.filter((j) => j.organizationId !== target).map((j) => j.id),
          { isMainPractice: false },
        );
      // Marked, so an older job at the place added never takes over.
      else await change([now!.id], { isMainPractice: true });
      // A job there may have been recorded before the place was a practice in Health, so all of theirs are looked at. One
      // that ended on no known day goes on, with its dates and details: that is how a change of practice ends one.
      const there = await db()
        .selectFrom('contactEmployment')
        .select('id')
        .where('contactId', '=', doctor.id)
        .where('organizationId', '=', target)
        .where((eb) => eb.or([eb('isCurrent', '=', true), eb('endedOn', 'is', null)]))
        .orderBy('isCurrent', 'desc')
        .orderBy('isMainPractice', 'desc')
        .orderBy('createdAt')
        .orderBy('id')
        .executeTakeFirst();
      if (there)
        await change([there.id], {
          isCurrent: true,
          ...(isMain && { isMainPractice: true }),
          ...(i.specialty !== undefined && { jobTitle: i.specialty }),
        });
      else
        await db()
          .insertInto('contactEmployment')
          .values({
            contactId: doctor.id,
            organizationId: target,
            jobTitle: i.specialty ?? now?.jobTitle ?? '',
            isMainPractice: isMain,
          })
          .execute();
    },
  }),
  'health.save_care_team': action({
    summary:
      'Add a doctor to a person’s care team, from their contact or a provider already in Healthcare, or change their place on it',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      ...person,
      ...partial(careFields),
      contactId: id.optional().describe('The doctor’s contact, in place of providerId. A shared contact only'),
    }),
    ownOnly: ownRecord('healthCareTeam'),
    consent: shares('healthCareTeam'),
    run: async (ctx, { id: tid, memberId, contactId, ...v }) => {
      if (contactId) {
        if (v.providerId) throw invalid('Choose a contact or a provider, not both.');
        v.providerId = await providerForContact(contactId);
      }
      if (!tid && !v.providerId) throw invalid('Choose the doctor.');
      // Someone who chose other eyes for them here decided that, so no visit does any more.
      const chose = tid && v.visibility && v.visibility !== (await recordOf('healthCareTeam', tid)).visibility;
      return saveRecord(
        ctx,
        'healthCareTeam',
        { id: tid, memberId, visibility: v.visibility },
        { ...v, ...(chose ? { fromVisitId: null } : {}) },
      );
    },
  }),
  'health.archive_care_team': action({
    summary:
      'Archive a doctor on a person’s care team when they no longer see them, from today or a given day; or bring an archived one back',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      archived: z.boolean().default(true).describe('false brings the doctor back'),
      endedOn: date.optional().describe('The last day with this doctor. Today when left out'),
    }),
    ownOnly: ownRecord('healthCareTeam'),
    run: async (ctx, i) => {
      const rec = await db().selectFrom('healthCareTeam').select('startedOn').where('id', '=', i.id).executeTakeFirst();
      if (!rec) throw notFound('care team entry');
      let endedOn: string | null = null;
      if (i.archived) {
        endedOn = i.endedOn ?? (await today());
        if (rec.startedOn && endedOn < rec.startedOn)
          throw invalid('The last day can’t come before the day they started.');
      }
      return saveRecord(ctx, 'healthCareTeam', { id: i.id }, { endedOn });
    },
  }),
  'health.remove_care_team': action({
    summary:
      'Delete a doctor from a person’s care team, for one added by mistake. To keep the history, archive them instead',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthCareTeam'),
    run: async (_ctx, i) => {
      await recordOf('healthCareTeam', i.id);
      await db().deleteFrom('healthCareTeam').where('id', '=', i.id).execute();
    },
  }),

  'health.doctor_to': action({
    summary:
      'Whom a contact is a doctor to in the household, among the people whose health the caller sees, with their recent visits to them',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ contactId: id }),
    run: async (_ctx, i) => {
      // The contact itself is read under its own rules: one the caller can't see has no doctors here either.
      const c = await db()
        .selectFrom('contacts')
        .select('id')
        .where('id', '=', i.contactId)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!c) throw notFound('contact');
      const providers = db()
        .selectFrom('healthProviders')
        .select('id')
        .where('contactId', '=', i.contactId)
        .where('deletedAt', 'is', null);
      const now = await today();
      const [team, visits] = await Promise.all([
        db()
          .selectFrom('healthCareTeam as t')
          .innerJoin('members as m', 'm.id', 't.memberId')
          .select([
            't.id',
            't.memberId',
            'm.name as person',
            't.role',
            't.isPrimary',
            't.startedOn',
            't.endedOn',
            't.notes',
            't.visibility',
          ])
          .select((eb) => eb.or([eb('t.endedOn', 'is', null), eb('t.endedOn', '>', now)]).as('current'))
          .where('t.providerId', 'in', providers)
          .where('m.deletedAt', 'is', null)
          .orderBy(sql`t.ended_on is not null and t.ended_on <= ${now}`)
          .orderBy('m.name')
          .execute(),
        db()
          .selectFrom('healthVisits as v')
          .innerJoin('members as m', 'm.id', 'v.memberId')
          .select(['v.id', 'v.memberId', 'm.name as person', 'v.visitOn', 'v.kind', 'v.status', 'v.reason'])
          .where('v.providerId', 'in', providers)
          .where('v.deletedAt', 'is', null)
          .where('m.deletedAt', 'is', null)
          .orderBy('v.visitOn', 'desc')
          .limit(20)
          .execute(),
      ]);
      return { team, visits };
    },
  }),

  // ── Reports ──
  'health.report_summary': action({
    summary:
      'A one-page health summary of a person for a new doctor: conditions, allergies, medicines, care team, latest results and recent visits. When familyHidden is true, the birth date, allergies and emergency contact are hidden from you, not missing: say so',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const now = await today();
      const [profile, conditions, courses, careTeam, results, visits] = await Promise.all([
        profileOf(memberId),
        conditionsOf(memberId),
        takingOn(memberId, now),
        careTeamOf(memberId, now, 'current'),
        latestResults(memberId),
        db()
          .selectFrom('healthVisits as v')
          .select(['v.id', 'v.visitOn', 'v.kind', 'v.reason'])
          .select(providerName('v.providerId').as('provider'))
          .where('v.memberId', '=', memberId)
          .where('v.deletedAt', 'is', null)
          .where('v.status', '=', 'done')
          .orderBy('v.visitOn', 'desc')
          .limit(10)
          .execute(),
      ]);
      return { today: now, person: profile, conditions, courses, careTeam: eachDoctorOnce(careTeam), results, visits };
    },
  }),
  'health.emergency_card': action({
    summary:
      'A wallet card for a person: birth date, allergies, conditions, medicines, their primary doctor’s phone and who to call. When familyHidden is true, the birth date, allergies and emergency contact are hidden from you, not missing: say so',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const now = await today();
      const [profile, conditions, courses, careTeam] = await Promise.all([
        profileOf(memberId),
        conditionsOf(memberId),
        takingOn(memberId, now),
        careTeamOf(memberId, now, 'current'),
      ]);
      // The care team comes primary first, so the first primary-care entry is the primary one when there is one.
      const doctor = careTeam.find((t) => t.role === 'primary_care') ?? (careTeam[0]?.isPrimary ? careTeam[0] : null);
      return {
        person: profile,
        conditions,
        courses,
        doctor: doctor && { name: doctor.provider, phone: doctor.phone },
      };
    },
  }),
  'health.vaccine_record': action({
    summary: 'Every vaccine a person has had, with dates, for school and camp forms',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const [profile, courses] = await Promise.all([profileOf(memberId), dosesOf(memberId)]);
      // What was given: a planned dose isn't on the record yet.
      const doses = courses
        .filter((c) => c.given)
        .map((c) => ({
          id: c.id,
          startedOn: c.startedOn,
          vaccine: c.medication,
          doseAmount: c.doseAmount,
          doseUnit: c.doseUnit,
          route: c.route,
          notes: c.notes,
          visitId: c.visitId,
          provider: c.prescriber,
        }))
        .sort((a, b) => a.vaccine.localeCompare(b.vaccine) || a.startedOn.localeCompare(b.startedOn));
      return {
        person: { name: profile.name, birthDate: profile.birthDate, familyHidden: profile.familyHidden },
        doses,
      };
    },
  }),
};

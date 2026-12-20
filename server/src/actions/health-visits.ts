import { CARE_ROLES, VISIT_KINDS, VISIT_STATUSES } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, id, page } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { invalid, notFound } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import {
  activeCourses,
  checkPrivate,
  documentColumns,
  keys,
  latestResults,
  notes,
  num,
  opt,
  ownRecord,
  partial,
  person,
  personOf,
  providerName,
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
import { insertTask } from './tasks.ts';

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

/** A visit as the caller sees it, with its provider's name. */
async function visitOf(visitId: string) {
  const v = await db()
    .selectFrom('healthVisits as v')
    .selectAll('v')
    .select(providerName('v.providerId').as('provider'))
    .where('v.id', '=', visitId)
    .where('v.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!v) throw notFound('visit');
  return v;
}

/**
 * A follow-up day becomes a task to book the visit: private, so only its maker and the person it is for see it, and
 * named without the reason. Moving the day moves the task while it is open. Someone who can't add tasks gets none.
 */
async function followUpTask(
  ctx: Ctx,
  v: { id: string; memberId: string; followUpOn: string | null; taskId: string | null },
): Promise<void> {
  if (!v.followUpOn) return;
  if (v.taskId) {
    await db()
      .updateTable('tasks')
      .set({ dueOn: v.followUpOn })
      .where('id', '=', v.taskId)
      .where('completedAt', 'is', null)
      .execute();
    return;
  }
  if (ctx.access.tasks === 'none' || (ctx.agent && !ctx.agent.scopes.includes('tasks:write'))) return;
  const who = await db()
    .selectFrom('members')
    .select(['name', 'role'])
    .where('id', '=', v.memberId)
    .executeTakeFirstOrThrow();
  // A Kid books nothing, and someone who keeps only their own tasks gives none away: the task is the writer's then.
  const assigneeId = who.role === 'kid' || ctx.access.tasks === 'own' ? ctx.memberId : v.memberId;
  const taskId = await insertTask(
    {
      title: assigneeId === v.memberId ? 'Book a follow-up visit' : `Book a follow-up visit for ${who.name}`,
      dueOn: v.followUpOn,
      assigneeId,
    },
    { private: true },
  );
  await db().updateTable('healthVisits').set({ taskId }).where('id', '=', v.id).execute();
}

/** The day of the person's last done visit before this one, with the same provider when it has one. */
async function lastVisitBefore(memberId: string, on: string, providerId: string | null, except: string) {
  const q = db()
    .selectFrom('healthVisits')
    .select('visitOn')
    .where('memberId', '=', memberId)
    .where('deletedAt', 'is', null)
    .where('status', '=', 'done')
    .where('visitOn', '<', on)
    .where('id', '!=', except)
    .orderBy('visitOn', 'desc')
    .limit(1);
  return (
    (providerId ? await q.where('providerId', '=', providerId).executeTakeFirst() : undefined) ??
    (await q.executeTakeFirst())
  )?.visitOn;
}

/** What the person keeps in Family that a doctor or a sitter needs, as far as the caller sees it. */
const profileOf = (memberId: string) =>
  db()
    .selectFrom('members as m')
    .leftJoin('memberProfiles as p', 'p.memberId', 'm.id')
    .select(['m.id', 'm.name', 'p.birthDate', 'p.biologicalSex', 'p.allergies', 'p.emergencyContact'])
    .where('m.id', '=', memberId)
    .executeTakeFirstOrThrow();
const conditionsOf = (memberId: string) =>
  db()
    .selectFrom('healthConditions')
    .select(['id', 'name', 'status', 'diagnosedOn'])
    .where('memberId', '=', memberId)
    .where('deletedAt', 'is', null)
    .where('status', '!=', 'resolved')
    .orderBy('name')
    .execute();
/** The people looking after someone now, with a phone from their contact where the caller sees it. */
const careTeamOf = (memberId: string, current = false) =>
  db()
    .selectFrom('healthCareTeam as t')
    .innerJoin('healthProviders as p', 'p.id', 't.providerId')
    .leftJoin('contactDirectory as c', 'c.id', 'p.contactId')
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
      'c.id as contactId',
      'c.phone',
    ])
    .where('t.memberId', '=', memberId)
    .$if(current, (q) => q.where('t.endedOn', 'is', null))
    .orderBy('t.isPrimary', 'desc')
    .orderBy('t.role')
    .orderBy('p.name')
    .execute();
const openQuestions = (memberId: string) =>
  db()
    .selectFrom('healthNotes')
    .select(['id', 'notedOn', 'title', 'body', 'visibility'])
    .where('memberId', '=', memberId)
    .where('deletedAt', 'is', null)
    .where('noteType', '=', 'question_for_doctor')
    .where('status', '=', 'open')
    .orderBy('notedOn')
    .execute();
const takingNow = async (memberId: string) =>
  (await activeCourses(memberId, await today())).map((c) => ({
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
        db()
          .selectFrom('healthMedicationCourses as c')
          .innerJoin('healthMedications as m', 'm.id', 'c.medicationId')
          .select([
            'c.id',
            'm.name as medication',
            'c.startedOn',
            'c.status',
            'c.doseAmount',
            'c.doseUnit',
            'c.dailyDose',
          ])
          .where('c.visitId', '=', v.id)
          .where('c.deletedAt', 'is', null)
          .orderBy('m.name')
          .execute(),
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
        db()
          .selectFrom('healthDocuments')
          .select(documentColumns)
          .where('visitId', '=', v.id)
          .where('deletedAt', 'is', null)
          .execute(),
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
        courses: courses.map((c) => ({ ...c, doseAmount: num(c.doseAmount), dailyDose: num(c.dailyDose) })),
        vision,
        noteList,
        documents,
        task: task ?? null,
      };
    },
  }),
  'health.save_visit': action({
    summary: 'Plan a visit, or change one. A follow-up day adds a private task to book the next visit',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(visitFields) }),
    ownOnly: ownRecord('healthVisits'),
    consent: shares('healthVisits'),
    run: async (ctx, { id: vid, memberId, ...v }) => {
      if (!vid && !v.visitOn) throw invalid('Give the day of the visit.');
      const { id: saved } = await saveRecord(ctx, 'healthVisits', { id: vid, memberId, visibility: v.visibility }, v);
      if (v.followUpOn) await followUpTask(ctx, await visitOf(saved));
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
      summary: z.string().max(20_000).optional(),
      followUpOn: date.nullable().optional(),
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
      for (const a of i.answers ?? []) {
        const q = await db()
          .selectFrom('healthNotes')
          .select(['id', 'title', 'body', 'visibility'])
          .where('id', '=', a.questionId)
          .where('memberId', '=', v.memberId)
          .where('noteType', '=', 'question_for_doctor')
          .where('deletedAt', 'is', null)
          .executeTakeFirst();
        if (!q) throw notFound('question');
        // An answer shows no wider than its question, nor than the visit.
        const vis: Visibility = v.visibility === 'only_me' ? 'only_me' : (q.visibility as Visibility);
        checkPrivate(ctx, v.memberId, vis);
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
      if (i.followUpOn) await followUpTask(ctx, await visitOf(v.id));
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
      'What to bring to a visit: the reason, open questions, what the person takes, conditions and allergies, and results and symptoms since their last visit',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (_ctx, i) => {
      const v = await visitOf(i.id);
      const since = await lastVisitBefore(v.memberId, v.visitOn, v.providerId, v.id);
      const [profile, questions, courses, conditions, results, symptoms, targets] = await Promise.all([
        profileOf(v.memberId),
        openQuestions(v.memberId),
        takingNow(v.memberId),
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
        person: { name: profile.name, birthDate: profile.birthDate, allergies: profile.allergies },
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
    summary: 'Who looks after a person: their doctor, dentist, eye doctor and others, with a phone number',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => careTeamOf(await personOf(ctx, i.memberId)),
  }),
  'health.save_care_team': action({
    summary: 'Add a provider to a person’s care team, or change their place on it',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...partial(careFields) }),
    ownOnly: ownRecord('healthCareTeam'),
    consent: shares('healthCareTeam'),
    run: (ctx, { id: tid, memberId, ...v }) => {
      if (!tid && !v.providerId) throw invalid('Choose the provider.');
      return saveRecord(ctx, 'healthCareTeam', { id: tid, memberId, visibility: v.visibility }, v);
    },
  }),
  'health.remove_care_team': action({
    summary: 'Take a provider off a person’s care team',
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

  // ── Reports ──
  'health.report_summary': action({
    summary:
      'A one-page health summary of a person for a new doctor: conditions, allergies, medicines, care team, latest results and recent visits',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const [profile, conditions, courses, careTeam, results, visits] = await Promise.all([
        profileOf(memberId),
        conditionsOf(memberId),
        takingNow(memberId),
        careTeamOf(memberId, true),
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
      return { today: await today(), person: profile, conditions, courses, careTeam, results, visits };
    },
  }),
  'health.emergency_card': action({
    summary:
      'A wallet card for a person: birth date, allergies, conditions, medicines, their primary doctor’s phone and who to call',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const [profile, conditions, courses, careTeam] = await Promise.all([
        profileOf(memberId),
        conditionsOf(memberId),
        takingNow(memberId),
        careTeamOf(memberId, true),
      ]);
      const doctor =
        careTeam.find((t) => t.role === 'primary_care' && t.isPrimary) ??
        careTeam.find((t) => t.role === 'primary_care') ??
        careTeam.find((t) => t.isPrimary) ??
        null;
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
      const [profile, doses] = await Promise.all([
        profileOf(memberId),
        db()
          .selectFrom('healthMedicationCourses as c')
          .innerJoin('healthMedications as m', 'm.id', 'c.medicationId')
          .select([
            'c.id',
            'c.startedOn',
            'm.name as vaccine',
            'c.doseAmount',
            'c.doseUnit',
            'c.route',
            'c.notes',
            'c.visitId',
          ])
          .select(providerName('c.prescriberId').as('provider'))
          .where('c.memberId', '=', memberId)
          .where('c.deletedAt', 'is', null)
          .where('m.kind', '=', 'vaccine')
          .orderBy('m.name')
          .orderBy('c.startedOn')
          .execute(),
      ]);
      return {
        person: { name: profile.name, birthDate: profile.birthDate },
        doses: doses.map((d) => ({ ...d, doseAmount: num(d.doseAmount) })),
      };
    },
  }),
};

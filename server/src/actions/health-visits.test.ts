import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// Visits and the care team: the same rules as every other health record, and the reports read only what the caller sees.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
let doctor: string, dentist: string;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tee', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
  doctor = (await run(owner, 'health.save_provider', { name: 'Dr. Lane', kind: 'physician' })).id;
  dentist = (await run(owner, 'health.save_provider', { name: 'Bright Smiles', kind: 'clinic' })).id;
});

describe('a visit', () => {
  it('goes from planned to done, keeping the answers to open questions as notes on it', async () => {
    const q = (
      await run(adult, 'health.save_note', {
        notedOn: '2026-04-01',
        noteType: 'question_for_doctor',
        body: 'Should I keep taking fish oil?',
      })
    ).id;
    const v = (
      await run(adult, 'health.save_visit', {
        visitOn: '2026-04-10',
        visitTime: '09:30',
        kind: 'checkup',
        providerId: doctor,
        reason: 'Yearly physical',
      })
    ).id;
    const prep = await run(adult, 'health.prep_sheet', { id: v });
    expect(prep.questions.map((x: any) => x.id)).toContain(q);
    expect(prep.visit.provider).toBe('Dr. Lane');

    // What was taken and written there hangs on the visit.
    const draw = (await run(adult, 'health.save_test', { collectedOn: '2026-04-10', visitId: v })).id;
    await run(adult, 'health.complete_visit', {
      id: v,
      summary: 'All well.',
      answers: [{ questionId: q, answer: 'Yes, at the same dose.' }],
    });
    const done = await run(adult, 'health.get_visit', { id: v });
    expect(done.status).toBe('done');
    expect(done.tests.map((t: any) => t.id)).toEqual([draw]);
    expect(done.noteList.map((n: any) => [n.noteType, n.body])).toEqual([
      ['answer_from_doctor', 'Yes, at the same dose.'],
    ]);
    const asked = await run(adult, 'health.list_notes', { noteType: 'question_for_doctor' });
    expect(asked.find((n: any) => n.id === q).status).toBe('answered');
  });

  it('keeps a doctor’s answer as narrow as the visit it was given at', async () => {
    const q = (
      await run(teen, 'health.save_note', { notedOn: '2026-04-02', noteType: 'question_for_doctor', body: 'Braces?' })
    ).id;
    const v = (
      await run(owner, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-04-12', visibility: 'adults' })
    ).id;
    await run(owner, 'health.complete_visit', { id: v, answers: [{ questionId: q, answer: 'Next year.' }] });
    const [answer] = (await run(owner, 'health.get_visit', { id: v })).noteList;
    const notes = await run(owner, 'health.list_notes', { memberId: teen.memberId });
    expect(notes.find((n: any) => n.id === answer.id).visibility).toBe('adults');
    expect((await run(teen, 'health.list_notes', {})).map((n: any) => n.id)).not.toContain(answer.id);
  });

  it('is on the calendar for whoever sees it, and not for anyone else', async () => {
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-05-02', kind: 'dental', providerId: dentist }))
      .id;
    const hidden = (await run(adult, 'health.save_visit', { visitOn: '2026-05-03', visibility: 'only_me' })).id;
    const on = async (ctx: Ctx) =>
      (await run(ctx, 'calendar.list', { from: '2026-05-01', to: '2026-05-31' })).items
        .filter((i: any) => i.kind === 'health')
        .map((i: any) => i.id);
    expect(await on(adult)).toEqual([v, hidden]);
    expect(await on(owner)).toEqual([v]);
    expect(await on(teen)).toEqual([]);
    expect(await on(kid)).toEqual([]);
  });

  it('adds a private task to book the follow-up, and moves it with the day', async () => {
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-06-01', followUpOn: '2026-09-01' })).id;
    const { task } = await run(adult, 'health.get_visit', { id: v });
    expect(task).toMatchObject({ title: 'Book a follow-up visit', dueOn: '2026-09-01' });
    await run(adult, 'health.save_visit', { id: v, followUpOn: '2026-10-01' });
    expect((await run(adult, 'health.get_visit', { id: v })).task.dueOn).toBe('2026-10-01');
    // Private: the owner, who sees the visit, doesn't see the task.
    await refused(run(owner, 'tasks.get', { id: task.id }), 404);
    // For a Kid the task is the adult's who saved it.
    const kids = (
      await run(owner, 'health.save_visit', { memberId: kid.memberId, visitOn: '2026-06-02', followUpOn: '2026-12-02' })
    ).id;
    const t = (await run(owner, 'health.get_visit', { id: kids })).task;
    expect(t.title).toBe('Book a follow-up visit for Kit');
    expect((await run(owner, 'tasks.get', { id: t.id })).assignee.id).toBe(owner.memberId);
    // Another adult, who can't see that task, gets one of their own when they move the day.
    await run(adult, 'health.save_visit', { id: kids, followUpOn: '2027-01-02' });
    const mine = (await run(adult, 'health.get_visit', { id: kids })).task;
    expect(mine).toMatchObject({ dueOn: '2027-01-02', title: 'Book a follow-up visit for Kit' });
    expect(mine.id).not.toBe(t.id);
    // Clearing the day drops the open task.
    await run(adult, 'health.save_visit', { id: kids, followUpOn: null });
    expect((await run(adult, 'health.get_visit', { id: kids })).task).toBeNull();
    await refused(run(adult, 'tasks.get', { id: mine.id }), 404);
    // Someone who only reads tasks still completes the visit, with no task.
    const viewer = { ...adult, access: { ...adult.access, tasks: 'view' } } as Ctx;
    const w = (await run(adult, 'health.save_visit', { visitOn: '2026-06-03' })).id;
    await run(viewer, 'health.complete_visit', { id: w, followUpOn: '2026-11-03' });
    expect(await run(adult, 'health.get_visit', { id: w })).toMatchObject({ status: 'done', task: null });
  });

  it('keeps a Teen to their own, an agent to its person’s, and Only me to the person', async () => {
    const mine = (await run(teen, 'health.save_visit', { visitOn: '2026-07-01' })).id;
    await refused(run(teen, 'health.save_visit', { memberId: adult.memberId, visitOn: '2026-07-02' }));
    const adults = (await run(adult, 'health.save_visit', { visitOn: '2026-07-03' })).id;
    await refused(run(teen, 'health.get_visit', { id: adults }), 404);
    expect((await run(owner, 'health.get_visit', { id: mine })).id).toBe(mine);
    await refused(run(owner, 'health.save_visit', { id: adults, visibility: 'only_me' }));
    const agent = await agentFor(adult);
    expect((await run(agent, 'health.get_visit', { id: adults })).id).toBe(adults);
    await refused(run(agent, 'health.list_visits', { memberId: teen.memberId }));
    await refused(run(agent, 'health.get_visit', { id: mine }), 404);
  });

  it('carries its privacy to the notes and files on it, and only ties records to a visit the writer sees', async () => {
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-08-01' })).id;
    const draw = (
      await run(owner, 'health.save_test', { memberId: adult.memberId, collectedOn: '2026-08-01', visitId: v })
    ).id;
    const n = (
      await run(owner, 'health.save_note', {
        memberId: adult.memberId,
        notedOn: '2026-08-01',
        body: 'Seen',
        visitId: v,
      })
    ).id;
    await run(adult, 'health.save_visit', { id: v, visibility: 'only_me' });
    await expect(run(adult, 'health.save_test', { id: draw, visibility: 'everyone' })).rejects.toMatchObject({
      status: 400,
    });
    expect((await run(owner, 'health.list_notes', { memberId: adult.memberId })).map((x: any) => x.id)).not.toContain(
      n,
    );
    // The draw taken at it goes private with it, and a new record on it can't be shared wider.
    expect((await run(owner, 'health.list_tests', { memberId: adult.memberId })).map((x: any) => x.id)).not.toContain(
      draw,
    );
    expect(
      (await run(adult, 'health.list_tests', { memberId: adult.memberId })).find((x: any) => x.id === draw)?.visibility,
    ).toBe('only_me');
    await expect(
      run(adult, 'health.save_test', { collectedOn: '2026-08-01', visitId: v, visibility: 'person_and_adults' }),
    ).rejects.toMatchObject({ status: 400 });
    await refused(
      run(owner, 'health.save_test', { memberId: adult.memberId, collectedOn: '2026-08-01', visitId: v }),
      404,
    );
    // Another person's visit can't hold this person's draw.
    const teens = (await run(owner, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-08-02' })).id;
    await expect(
      run(owner, 'health.save_test', { memberId: adult.memberId, collectedOn: '2026-08-02', visitId: teens }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('a Teen’s visit made private', () => {
  it('takes what the Teen sees along, and lets go of what adults kept from them', async () => {
    const v = (await run(teen, 'health.save_visit', { visitOn: '2026-04-20' })).id;
    const add = async (name: string, input: object) =>
      (await run(owner, name, { memberId: teen.memberId, visitId: v, ...input })).id;
    const kept = await add('health.save_test', { collectedOn: '2026-04-20', visibility: 'adults' });
    const shared = await add('health.save_test', { collectedOn: '2026-04-20' });
    const keptNote = await add('health.save_note', { notedOn: '2026-04-20', body: 'For adults', visibility: 'adults' });
    const sharedNote = await add('health.save_note', { notedOn: '2026-04-20', body: 'For all of us' });
    await run(teen, 'health.save_visit', { id: v, visibility: 'only_me' });

    const teenVisit = await run(teen, 'health.get_visit', { id: v });
    expect(teenVisit.tests.map((x: any) => x.id)).toEqual([shared]);
    expect(teenVisit.noteList.map((x: any) => x.id)).toEqual([sharedNote]);
    const ownerTests = await run(owner, 'health.list_tests', { memberId: teen.memberId });
    expect(ownerTests.map((x: any) => x.id)).toContain(kept);
    expect(ownerTests.map((x: any) => x.id)).not.toContain(shared);
    expect((await run(owner, 'health.get_test', { id: kept })).visitId).toBeNull();
    const ownerNotes = (await run(owner, 'health.list_notes', { memberId: teen.memberId })).map((x: any) => x.id);
    expect(ownerNotes).toContain(keptNote);
    expect(ownerNotes).not.toContain(sharedNote);
  });

  it('never gives a Teen a task for a visit kept from them', async () => {
    const v = (
      await run(owner, 'health.save_visit', {
        memberId: teen.memberId,
        visitOn: '2026-04-21',
        visibility: 'adults',
        followUpOn: '2026-08-01',
      })
    ).id;
    const { task } = await run(owner, 'health.get_visit', { id: v });
    expect(task.title).toBe('Book a follow-up visit for Tee');
    await refused(run(teen, 'tasks.get', { id: task.id }), 404);
  });
});

describe('the care team and the reports', () => {
  it('lists who looks after a person and puts the primary doctor on the emergency card', async () => {
    await run(owner, 'health.save_care_team', {
      memberId: kid.memberId,
      providerId: doctor,
      role: 'primary_care',
      isPrimary: true,
    });
    await run(owner, 'health.save_care_team', { memberId: kid.memberId, providerId: dentist, role: 'dentist' });
    await refused(run(owner, 'health.save_care_team', { memberId: kid.memberId, providerId: dentist }), 409);
    expect((await run(owner, 'health.list_care_team', { memberId: kid.memberId })).map((t: any) => t.provider)).toEqual(
      ['Dr. Lane', 'Bright Smiles'],
    );
    await run(owner, 'health.save_condition', { memberId: kid.memberId, name: 'Asthma' });
    const card = await run(owner, 'health.emergency_card', { memberId: kid.memberId });
    expect(card.person.name).toBe('Kit');
    expect(card.doctor.name).toBe('Dr. Lane');
    expect(card.conditions.map((c: any) => c.name)).toEqual(['Asthma']);
    const summary = await run(owner, 'health.report_summary', { memberId: kid.memberId });
    expect(summary.careTeam).toHaveLength(2);
    await refused(run(teen, 'health.emergency_card', { memberId: kid.memberId }));
    // A doctor someone has stays, in Health and in Contacts.
    const { contactId } = (await run(owner, 'health.list_providers')).find((p: any) => p.id === doctor);
    await expect(run(owner, 'health.delete_provider', { id: doctor })).rejects.toMatchObject({ code: 'DOCTOR_IN_USE' });
    await expect(run(owner, 'contacts.delete', { id: contactId })).rejects.toMatchObject({ code: 'DOCTOR_IN_USE' });
    expect((await run(owner, 'health.emergency_card', { memberId: kid.memberId })).doctor.name).toBe('Dr. Lane');
    // Taken off the person's doctors, they leave the card at once.
    const lane = (await run(owner, 'health.list_care_team', { memberId: kid.memberId }))[0].id;
    await run(owner, 'health.remove_care_team', { id: lane });
    expect((await run(owner, 'health.emergency_card', { memberId: kid.memberId })).doctor).toBeNull();
  });

  it('makes a doctor from a shared contact, once for the household, and archives one a person no longer sees', async () => {
    // Another doctor of the same name already holds the key, so the new one gets the next.
    await run(owner, 'health.save_provider', { name: 'Ana Rivera', kind: 'physician' });
    const rivera = (await run(owner, 'contacts.create', { displayName: 'Ana Rivera' })).id;
    await run(owner, 'contacts.add_method', { contactId: rivera, kind: 'phone', value: '+1 555 0100' });
    const clinic = (await run(owner, 'contacts.create', { displayName: 'Hillside Clinic', kind: 'organization' })).id;
    const mine = (await run(adult, 'contacts.create', { displayName: 'Dr. Private', visibility: 'only_me' })).id;

    const kids = (
      await run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: rivera, role: 'primary_care' })
    ).id;
    await run(teen, 'health.save_care_team', { contactId: rivera, role: 'primary_care' });
    await run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: clinic, role: 'specialist' });
    const providers = (await run(owner, 'health.list_providers')).filter((p: any) =>
      [rivera, clinic].includes(p.contactId),
    );
    expect(providers.map((p: any) => [p.key, p.kind])).toEqual([
      ['ana-rivera-2', 'physician'],
      ['hillside-clinic', 'clinic'],
    ]);
    // A private contact's name would show to everyone with Health; a provider and a contact together is unclear.
    await refused(run(adult, 'health.save_care_team', { contactId: mine }), 400);
    await refused(
      run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: rivera, providerId: dentist }),
      400,
    );
    await refused(run(kid, 'health.save_care_team', { contactId: rivera }));

    const v = (
      await run(owner, 'health.save_visit', {
        memberId: kid.memberId,
        visitOn: '2099-01-05',
        providerId: providers[0].id,
      })
    ).id;
    const team = await run(owner, 'health.list_care_team', { memberId: kid.memberId, show: 'current' });
    const ana = team.find((t: any) => t.id === kids);
    expect([ana.provider, ana.phone, ana.contactId, ana.nextVisitOn, ana.current]).toEqual([
      'Ana Rivera',
      '+1 555 0100',
      rivera,
      '2099-01-05',
      true,
    ]);
    await run(owner, 'health.delete_visit', { id: v });

    // Archived: off the current list and the emergency card, kept under past, and brought back as it was.
    await run(owner, 'health.save_care_team', { id: kids, startedOn: '2025-01-01' });
    await refused(run(owner, 'health.archive_care_team', { id: kids, endedOn: '2024-12-31' }), 400);
    await refused(run(teen, 'health.archive_care_team', { id: kids }), 404);
    await run(owner, 'health.archive_care_team', { id: kids });
    const now = (await run(owner, 'health.list_care_team', { memberId: kid.memberId, show: 'current' })).map(
      (t: any) => t.id,
    );
    expect(now).not.toContain(kids);
    const past = await run(owner, 'health.list_care_team', { memberId: kid.memberId, show: 'past' });
    expect(past.map((t: any) => [t.id, t.current, t.role])).toEqual([[kids, false, 'primary_care']]);
    const all = await run(owner, 'health.list_care_team', { memberId: kid.memberId });
    expect(all.at(-1).id).toBe(kids);
    expect((await run(owner, 'health.emergency_card', { memberId: kid.memberId })).doctor).toBeNull();
    await run(owner, 'health.archive_care_team', { id: kids, archived: false });
    expect((await run(owner, 'health.emergency_card', { memberId: kid.memberId })).doctor.name).toBe('Ana Rivera');
  });

  it('links a visit to a doctor by contact, and shows on the contact whom they look after', async () => {
    const shared = (await run(owner, 'contacts.create', { displayName: 'Lee Park' })).id;
    // A visit with a new doctor puts them on the person's care team, in the place its kind suggests.
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-03-02', kind: 'dental', contactId: shared })).id;
    expect((await run(adult, 'health.get_visit', { id: v })).contactId).toBe(shared);
    const team = await run(adult, 'health.list_care_team', {});
    expect(team.filter((t: any) => t.contactId === shared).map((t: any) => t.role)).toEqual(['dentist']);
    // A second visit leaves the team as it is.
    await run(adult, 'health.save_visit', { visitOn: '2026-09-02', kind: 'checkup', contactId: shared });
    expect((await run(adult, 'health.list_care_team', {})).filter((t: any) => t.contactId === shared)).toHaveLength(1);
    // Two people share the doctor.
    await run(teen, 'health.save_care_team', { contactId: shared, role: 'dentist' });
    const to = await run(owner, 'health.doctor_to', { contactId: shared });
    expect(to.team.map((t: any) => t.person).sort()).toEqual(['Ash', 'Tee']);
    expect(to.visits.map((x: any) => x.visitOn)).toEqual(['2026-09-02', '2026-03-02']);
    // A Teen sees only their own.
    const theirs = await run(teen, 'health.doctor_to', { contactId: shared });
    expect([theirs.team.map((t: any) => t.person), theirs.visits]).toEqual([['Tee'], []]);
    await refused(run(kid, 'health.doctor_to', { contactId: shared }));

    // A shared doctor picked by their provider joins the next person's doctors too.
    const provider = (await run(owner, 'health.list_providers')).find((p: any) => p.contactId === shared).id;
    await run(owner, 'health.save_visit', { visitOn: '2026-10-01', kind: 'eye', providerId: provider });
    expect(
      (await run(owner, 'health.list_care_team', {}))
        .filter((t: any) => t.contactId === shared)
        .map((t: any) => t.role),
    ).toEqual(['eye_care']);
    // An adults-only visit adds no doctor the person would see, so they can still add them themselves.
    const other = (await run(owner, 'contacts.create', { displayName: 'Quinn Ward' })).id;
    await run(owner, 'health.save_visit', {
      memberId: teen.memberId,
      visitOn: '2026-10-02',
      contactId: other,
      visibility: 'adults',
    });
    expect(
      (await run(owner, 'health.list_care_team', { memberId: teen.memberId })).map((t: any) => t.contactId),
    ).not.toContain(other);
    await run(teen, 'health.save_care_team', { contactId: other });
    // A doctor's contact stays shared: made private, its name would still show in Health.
    await refused(run(owner, 'contacts.update', { id: other, visibility: 'only_me' }), 409);
  });

  it('keeps every vaccine with its date', async () => {
    const mmr = (await run(owner, 'health.save_medication', { name: 'MMR', kind: 'vaccine' })).id;
    for (const on of ['2021-05-01', '2025-05-01'])
      await run(owner, 'health.save_course', {
        memberId: kid.memberId,
        medicationId: mmr,
        startedOn: on,
        endedOn: on,
        status: 'completed',
      });
    await run(owner, 'health.save_course', {
      memberId: kid.memberId,
      medicationId: mmr,
      startedOn: '2030-05-01',
      status: 'planned',
    });
    const r = await run(owner, 'health.vaccine_record', { memberId: kid.memberId });
    expect(r.doses.map((d: any) => [d.vaccine, d.startedOn])).toEqual([
      ['MMR', '2021-05-01'],
      ['MMR', '2025-05-01'],
    ]);
  });

  it('goes with a deleted visit a month on, leaving what was recorded at it', async () => {
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-02-01' })).id;
    const draw = (await run(adult, 'health.save_test', { collectedOn: '2026-02-01', visitId: v })).id;
    await run(adult, 'health.delete_visit', { id: v });
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db()
        .updateTable('healthVisits')
        .set({ deletedAt: new Date('2020-01-01') })
        .where('id', '=', v)
        .execute(),
    );
    const { retention } = await import('../services/jobs.ts');
    await retention(owner.householdId);
    const t = await run(adult, 'health.get_test', { id: draw });
    expect(t.visitId).toBe(null);
  });
});

describe('health someone gave access to', () => {
  const confirmed = (who: Ctx): Ctx =>
    ({ ...who, session: { id: '00000000-0000-7000-8000-000000000000', reauthenticatedAt: new Date() } }) as Ctx;
  const allow = (who: Ctx, member: Ctx, givenTo: Ctx, allowed = true) =>
    run(confirmed(who), 'members.set_health_access', { id: member.memberId, givenTo: givenTo.memberId, allowed });
  const off = () =>
    withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().deleteFrom('memberHealthAccess').execute(),
    );
  const everything = ['healthVisits', 'healthTests', 'healthNotes', 'healthConditions', 'healthDocuments'] as const;
  /** Whose records the policies show, whatever the code asks. */
  const seenBy = (c: Ctx) =>
    withScope(
      { kind: 'member', householdId: c.householdId, memberId: c.memberId, agentScopes: c.agent?.scopes },
      async () => {
        const rows = [];
        for (const t of everything) rows.push(...(await db().selectFrom(t).select('memberId').execute()));
        return new Set(rows.map((r) => r.memberId));
      },
    );
  beforeEach(off);
  afterAll(off);

  it('is refused until the person’s page allows that adult’s agent, and then only for that person', async () => {
    const agent = await agentFor(owner);
    for (const who of [kid, adult])
      await run(owner, 'health.save_visit', { memberId: who.memberId, visitOn: '2026-09-01' });
    const visit = (who: Ctx) => run(agent, 'health.save_visit', { memberId: who.memberId, visitOn: '2026-09-02' });
    await refused(visit(kid));
    expect((await seenBy(agent)).has(kid.memberId)).toBe(false);

    await allow(owner, kid, owner);
    await visit(kid);
    await refused(visit(adult));
    await refused(visit(teen));
    expect([...(await seenBy(agent))].filter((m) => m !== owner.memberId)).toEqual([kid.memberId]);
    expect((await run(agent, 'health.people')).map((p: any) => p.id).sort()).toEqual(
      [owner.memberId, kid.memberId].sort(),
    );
    // Another adult's agent waits to be chosen too, one by one.
    const others = await agentFor(adult);
    await refused(run(others, 'health.list_visits', { memberId: kid.memberId }));
    await allow(adult, kid, adult);
    await run(others, 'health.save_visit', { memberId: kid.memberId, visitOn: '2026-09-03' });
    await refused(allow(owner, teen, kid), 400);
    const teens = await agentFor(teen);
    await refused(run(teens, 'health.list_visits', { memberId: kid.memberId }));
    expect((await seenBy(teens)).has(kid.memberId)).toBe(false);

    await allow(owner, kid, owner, false);
    await refused(visit(kid));
    expect((await seenBy(agent)).has(kid.memberId)).toBe(false);
  });

  it('keeps all of that person’s health: visits, doctors, draws, notes, conditions and files', async () => {
    await allow(owner, kid, owner);
    const agent = await agentFor(owner),
      memberId = kid.memberId;
    const contactId = (await run(owner, 'contacts.create', { displayName: 'Dr. Reyes', kind: 'person' })).id;
    const v = (await run(agent, 'health.save_visit', { memberId, visitOn: '2026-09-10', contactId })).id;
    const draw = (await run(agent, 'health.save_test', { memberId, collectedOn: '2026-09-10', visitId: v })).id;
    await run(agent, 'health.save_note', { memberId, notedOn: '2026-09-10', body: 'Growing well', visitId: v });
    await run(agent, 'health.save_condition', { memberId, name: 'Hay fever' });
    const file = await run(agent, 'health.upload_document', {
      memberId,
      name: 'physical.pdf',
      documentType: 'other',
      records: [{ type: 'visit', id: v }],
      contentBase64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
    });
    await run(agent, 'health.complete_visit', { id: v, summary: 'All well.' });
    const got = await run(agent, 'health.get_visit', { id: v });
    expect(got).toMatchObject({ status: 'done', provider: 'Dr. Reyes' });
    expect([got.tests[0].id, got.noteList.length, got.documents[0].id]).toEqual([draw, 1, file.id]);
    expect((await run(agent, 'health.doctor_to', { contactId })).visits.map((x: any) => x.id)).toEqual([v]);
    expect((await run(agent, 'health.prep_sheet', { id: v })).conditions.map((c: any) => c.name)).toContain(
      'Hay fever',
    );
    expect((await run(owner, 'health.get_visit', { id: v })).summary).toBe('All well.');
    expect(await run(agent, 'health.delete_visit', { id: v })).toMatchObject({ status: 'pending_approval' });
  });

  it('never shows what a person or the adults kept private, and does no more than its client was given', async () => {
    await allow(adult, adult, owner);
    await allow(owner, teen, owner);
    const agent = await agentFor(owner);
    const alone = (await run(adult, 'health.save_visit', { visitOn: '2026-10-01', visibility: 'only_me' })).id;
    await refused(run(agent, 'health.get_visit', { id: alone }), 404);
    await refused(
      run(agent, 'health.save_visit', { memberId: adult.memberId, visitOn: '2026-10-02', visibility: 'only_me' }),
    );
    const kept = (
      await run(owner, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-10-03', visibility: 'adults' })
    ).id;
    expect(await run(agent, 'health.save_visit', { id: kept, visibility: 'person_and_adults' })).toMatchObject({
      status: 'pending_approval',
    });
    await refused(run(teen, 'health.get_visit', { id: kept }), 404);
    await refused(run(await agentFor(teen), 'health.get_visit', { id: kept }), 404);

    const reader = await agentFor(owner, ['health:read']);
    expect((await run(reader, 'health.get_visit', { id: kept })).id).toBe(kept);
    await refused(run(reader, 'health.save_visit', { id: kept, reason: 'x' }));
    const other = await agentFor(owner, ['tasks:read']);
    await refused(run(other, 'health.list_visits', { memberId: teen.memberId }));
    expect((await seenBy(other)).size).toBe(0);
  });

  it('is given by each person for themselves, by an adult for a Teen or a Kid, and never by an agent or to a Kid', async () => {
    const choice = { id: kid.memberId, givenTo: owner.memberId, allowed: true };
    const stale = { ...owner, session: { id: owner.memberId, reauthenticatedAt: null } } as Ctx;
    await refused(run(stale, 'members.set_health_access', choice));
    await refused(run(await agentFor(owner), 'members.set_health_access', choice));
    await refused(allow(owner, adult, owner));
    await refused(allow(teen, kid, owner));
    await refused(allow(kid, kid, owner));
    await refused(allow(owner, owner, owner), 400);
    // The database refuses the same, whatever the code asks.
    const force = (c: Ctx, who: Ctx, givenTo: Ctx) =>
      withScope(
        { kind: 'member', householdId: c.householdId, memberId: c.memberId, agentScopes: c.agent?.scopes },
        () =>
          db().insertInto('memberHealthAccess').values({ memberId: who.memberId, givenTo: givenTo.memberId }).execute(),
      );
    const agent = await agentFor(owner);
    for (const [c, who, givenTo] of [
      [owner, adult, owner],
      [owner, teen, kid],
      [teen, kid, owner],
      [kid, kid, owner],
      [agent, kid, owner],
      [agent, owner, adult],
    ] as const)
      await expect(force(c, who, givenTo)).rejects.toMatchObject({ code: '42501' });
  });

  it('lets a Teen work with the health of whoever gave it to them, in the app and through their agent', async () => {
    const seen = (await run(adult, 'health.save_visit', { visitOn: '2026-11-01' })).id,
      adults = (await run(adult, 'health.save_visit', { visitOn: '2026-11-02', visibility: 'adults' })).id,
      alone = (await run(adult, 'health.save_visit', { visitOn: '2026-11-03', visibility: 'only_me' })).id;
    const ofAdult = { memberId: adult.memberId };
    await refused(run(teen, 'health.list_visits', ofAdult));
    await refused(run(teen, 'health.get_visit', { id: seen }), 404);

    await allow(adult, adult, teen);
    const teens = await agentFor(teen);
    for (const c of [teen, teens]) {
      const ids = (await run(c, 'health.list_visits', ofAdult)).map((v: any) => v.id);
      expect(ids).toContain(seen);
      expect(ids).not.toContain(adults);
      expect(ids).not.toContain(alone);
      expect((await run(c, 'health.people')).map((p: any) => p.id)).toContain(adult.memberId);
      await refused(run(c, 'health.list_visits', { memberId: owner.memberId }));
    }
    await run(teen, 'health.save_visit', { id: seen, reason: 'Checkup' });
    await refused(run(teen, 'health.save_visit', { ...ofAdult, visitOn: '2026-11-04', visibility: 'adults' }));
    // A Teen's agent still asks an adult before it changes what isn't the Teen's own.
    expect(await run(teens, 'health.save_visit', { id: seen, reason: 'x' })).toMatchObject({
      status: 'pending_approval',
    });
    // It goes one way: the Teen's own stays out of the adult's agent's reach until the Teen, or an adult, gives it.
    const agent = await agentFor(adult);
    await refused(run(agent, 'health.list_visits', { memberId: teen.memberId }));
    await allow(teen, teen, adult);
    await run(agent, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-11-05' });

    await allow(adult, adult, teen, false);
    await refused(run(teen, 'health.get_visit', { id: seen }), 404);
  });

  it('forgets the choice when the person’s role changes, or the adult’s', async () => {
    const chosen = async (who: Ctx) => (await run(owner, 'family.get', { id: who.memberId })).healthAccess;
    const role = (who: Ctx, to: string) => run(confirmed(owner), 'members.set_role', { id: who.memberId, role: to });
    await allow(adult, teen, owner);
    await allow(adult, teen, adult);
    expect(new Set(await chosen(teen))).toEqual(new Set([owner.memberId, adult.memberId]));
    await role(adult, 'teen');
    await role(adult, 'adult');
    expect(await chosen(teen)).toEqual([owner.memberId]);
    await role(teen, 'adult');
    expect(await chosen(teen)).toEqual([]);
    await role(teen, 'teen');
  });

  it('says that allergies and who to call are hidden, rather than none, to someone given only the health', async () => {
    const ofAdult = { memberId: adult.memberId };
    await run(owner, 'family.update_profile', { id: adult.memberId, allergies: 'Penicillin' });
    await allow(adult, adult, teen);
    await allow(adult, adult, owner);
    const { id } = await run(adult, 'health.save_visit', { visitOn: '2026-11-20' });
    const cards = async (c: Ctx) => [
      (await run(c, 'health.emergency_card', ofAdult)).person,
      (await run(c, 'health.report_summary', ofAdult)).person,
      (await run(c, 'health.prep_sheet', { id })).person,
    ];
    for (const c of [teen, await agentFor(teen), await agentFor(owner, ['health:read'])])
      for (const p of await cards(c)) expect(p).toMatchObject({ allergies: null, familyHidden: true });
    for (const c of [adult, owner, await agentFor(owner)])
      for (const p of await cards(c)) expect(p).toMatchObject({ allergies: 'Penicillin', familyHidden: false });
    expect((await run(teen, 'health.emergency_card', {})).person.familyHidden).toBe(false);
  });

  it('waits for a change of role under way, so nobody is given health their new role can’t have', async () => {
    const become = (role: 'kid' | 'teen') =>
      db().updateTable('members').set({ role }).where('id', '=', teen.memberId).execute();
    const system = { kind: 'system', householdId: owner.householdId } as const;
    let giving: Promise<unknown> | undefined;
    await withScope(system, async () => {
      await become('kid');
      giving = refused(allow(adult, adult, teen), 400);
      expect(await Promise.race([giving.then(() => 'done'), new Promise((r) => setTimeout(r, 300, 'waiting'))])).toBe(
        'waiting',
      );
    });
    await giving;
    await withScope(system, () => become('teen'));
  });
});

import { beforeAll, describe, expect, it } from 'vitest';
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
    // A deleted provider is off the team and the card at once.
    await run(owner, 'health.delete_provider', { id: doctor });
    expect((await run(owner, 'health.list_care_team', { memberId: kid.memberId })).map((t: any) => t.provider)).toEqual(
      ['Bright Smiles'],
    );
    expect((await run(owner, 'health.emergency_card', { memberId: kid.memberId })).doctor).toBeNull();
  });

  it('makes a doctor from a shared contact, once for the household, and archives one a person no longer sees', async () => {
    // A provider already holds the contact's key, so the new one gets the next.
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
    const providers = (await run(owner, 'health.list_providers')).filter((p: any) => p.contactId);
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

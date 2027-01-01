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
  [adult, teen, kid] = [await addMember(owner, 'Ash'), await addMember(owner, 'Tee'), await addMember(owner, 'Kit')];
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

  it('is on everyone’s calendar', async () => {
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-05-02', kind: 'dental', providerId: dentist }))
      .id;
    const other = (await run(adult, 'health.save_visit', { visitOn: '2026-05-03' })).id;
    const on = async (ctx: Ctx) =>
      (await run(ctx, 'calendar.list', { from: '2026-05-01', to: '2026-05-31' })).items
        .filter((i: any) => i.kind === 'health')
        .map((i: any) => i.id);
    for (const who of [adult, owner, teen, kid]) expect(await on(who)).toEqual([v, other]);
    expect(await on(await agentFor(adult, ['tasks:read']))).toEqual([]);
  });

  it('adds a task to book the follow-up, and moves it with the day', async () => {
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-06-01', followUpOn: '2026-09-01' })).id;
    const { task } = await run(adult, 'health.get_visit', { id: v });
    expect(task).toMatchObject({ title: 'Book a follow-up visit', dueOn: '2026-09-01' });
    await run(adult, 'health.save_visit', { id: v, followUpOn: '2026-10-01' });
    expect((await run(adult, 'health.get_visit', { id: v })).task.dueOn).toBe('2026-10-01');
    const kids = (
      await run(owner, 'health.save_visit', { memberId: kid.memberId, visitOn: '2026-06-02', followUpOn: '2026-12-02' })
    ).id;
    const t = (await run(owner, 'health.get_visit', { id: kids })).task;
    expect(t.title).toBe('Book a follow-up visit for Kit');
    expect((await run(owner, 'tasks.get', { id: t.id })).assignee.id).toBe(kid.memberId);
    // Whoever moves the day moves that task.
    await run(adult, 'health.save_visit', { id: kids, followUpOn: '2027-01-02' });
    expect((await run(adult, 'health.get_visit', { id: kids })).task).toMatchObject({ id: t.id, dueOn: '2027-01-02' });
    // Clearing the day drops the open task.
    await run(adult, 'health.save_visit', { id: kids, followUpOn: null });
    expect((await run(adult, 'health.get_visit', { id: kids })).task).toBeNull();
    await refused(run(adult, 'tasks.get', { id: t.id }), 404);
    // Someone who only reads tasks still completes the visit, with no task.
    const viewer = { ...adult, access: { ...adult.access, tasks: 'view' } } as Ctx;
    const w = (await run(adult, 'health.save_visit', { visitOn: '2026-06-03' })).id;
    await run(viewer, 'health.complete_visit', { id: w, followUpOn: '2026-11-03' });
    expect(await run(adult, 'health.get_visit', { id: w })).toMatchObject({ status: 'done', task: null });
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
    // A provider and a contact together is unclear.
    await refused(
      run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: rivera, providerId: dentist }),
      400,
    );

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

    // A shared doctor picked by their provider joins the next person's doctors too.
    const provider = (await run(owner, 'health.list_providers')).find((p: any) => p.contactId === shared).id;
    await run(owner, 'health.save_visit', { visitOn: '2026-10-01', kind: 'eye', providerId: provider });
    expect(
      (await run(owner, 'health.list_care_team', {}))
        .filter((t: any) => t.contactId === shared)
        .map((t: any) => t.role),
    ).toEqual(['eye_care']);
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

describe('an agent given Healthcare', () => {
  it('keeps all of that person’s health: visits, doctors, draws, notes, conditions and files', async () => {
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

  it('says that allergies and who to call are hidden, rather than none, to someone not given Family', async () => {
    const ofAdult = { memberId: adult.memberId };
    await run(owner, 'family.update_profile', { id: adult.memberId, allergies: 'Penicillin' });
    const { id } = await run(adult, 'health.save_visit', { visitOn: '2026-11-20' });
    const cards = async (c: Ctx) => [
      (await run(c, 'health.emergency_card', ofAdult)).person,
      (await run(c, 'health.report_summary', ofAdult)).person,
      (await run(c, 'health.prep_sheet', { id })).person,
    ];
    for (const c of [await agentFor(teen, ['health:read']), await agentFor(owner, ['health:read'])])
      for (const p of await cards(c)) expect(p).toMatchObject({ allergies: null, familyHidden: true });
    for (const c of [adult, teen, await agentFor(owner)])
      for (const p of await cards(c)) expect(p).toMatchObject({ allergies: 'Penicillin', familyHidden: false });
  });
});

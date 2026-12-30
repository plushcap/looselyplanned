import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { decideApproval } from '../services/approvals.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// A doctor works at a practice through an ordinary job, and both sides show it: from Contacts and from Health.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const get = (ctx: Ctx, id: string) => run(ctx, 'contacts.get', { id });
const lineOf = async (ctx: Ctx, id: string) =>
  (await run(ctx, 'contacts.list', { limit: 200 })).contacts.find((c: any) => c.id === id);
const person = async (firstName: string, lastName: string, more = {}): Promise<string> =>
  (await run(owner, 'contacts.create', { firstName, lastName, ...more })).id;
const place = async (displayName: string, more = {}): Promise<string> =>
  (await run(owner, 'contacts.create', { displayName, kind: 'organization', ...more })).id;
const doctorAt = async (lastName: string, practiceId: string, specialty = ''): Promise<string> => {
  const contactId = await person('Sky', lastName);
  await run(owner, 'health.set_practice', { contactId, practiceId, specialty });
  return contactId;
};
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tee', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
});

describe('a doctor’s practice', () => {
  it('shows on the doctor, on the practice, in the list and on the care team, with how to reach it', async () => {
    const practice = await place('Birch Family Practice', {
      phone: '843-555-0110',
      booking: 'https://birch.example.com',
    });
    await run(owner, 'contacts.add_address', {
      contactId: practice,
      street: '12 Birch Rd',
      city: 'Summerville',
      region: 'SC',
    });
    const doctor = await person('Noor', 'Vale');
    await run(owner, 'health.set_practice', {
      contactId: doctor,
      practiceId: practice,
      specialty: 'Family medicine',
    });
    // Both became what Health calls them.
    expect((await get(owner, practice)).provider.kind).toBe('clinic');
    const reach = {
      id: practice,
      name: 'Birch Family Practice',
      phone: '843-555-0110',
      booking: 'https://birch.example.com',
      address: '12 Birch Rd, Summerville, SC',
    };
    const d = await get(adult, doctor);
    expect(d).toMatchObject({ provider: { kind: 'physician' }, practice: { ...reach, specialty: 'Family medicine' } });
    expect(d.jobs.map((j: any) => j.id)).toEqual([d.practice.jobId]);
    expect(await lineOf(owner, doctor)).toMatchObject({ practice: reach.name, doctorCount: 0 });
    expect(await lineOf(owner, practice)).toMatchObject({ practice: null, doctorCount: 1 });
    await run(owner, 'health.save_care_team', { contactId: doctor, role: 'primary_care' });
    await run(owner, 'health.save_care_team', { contactId: practice, role: 'dentist' });
    const team = await run(owner, 'health.list_care_team');
    expect(team.find((t: any) => t.contactId === doctor).practice).toMatchObject(reach);
    // A practice on the team stands under its own name.
    expect(team.find((t: any) => t.contactId === practice).practice).toEqual(reach);
  });
  it('is added by name, once', async () => {
    const [a, b] = [await person('Uri', 'Lund'), await person('Ola', 'Lund')];
    for (const contactId of [a, b, b])
      await run(owner, 'health.set_practice', { contactId, practiceName: 'Lund Pediatrics', specialty: 'Pediatrics' });
    const { contacts } = await run(owner, 'contacts.list', { search: 'Lund Pediatrics', kind: 'organization' });
    expect(contacts.map((c: any) => [c.displayName, c.providerKind, c.doctorCount])).toEqual([
      ['Lund Pediatrics', 'clinic', 2],
    ]);
    expect((await get(owner, b)).jobs).toHaveLength(1);
  });
  it('changes to another, keeping the one before in their history', async () => {
    const [first, second] = [await place('First Practice'), await place('Second Practice')];
    const d = await doctorAt('Moss', first, 'Cardiology');
    await run(owner, 'health.set_practice', { contactId: d, practiceId: second });
    let c = await get(owner, d);
    expect(c.practice).toMatchObject({ id: second, specialty: 'Cardiology' });
    expect(c.jobs.map((j: any) => [j.organizationId, j.isCurrent])).toEqual([
      [second, true],
      [first, false],
    ]);
    expect((await lineOf(owner, first)).doctorCount).toBe(0);
    // The specialty alone, then none at all.
    await run(owner, 'health.set_practice', { contactId: d, specialty: 'Heart failure' });
    expect((await get(owner, d)).practice).toMatchObject({ id: second, specialty: 'Heart failure' });
    await run(owner, 'health.set_practice', { contactId: d, practiceId: null });
    c = await get(owner, d);
    expect([c.practice, c.jobs.length]).toEqual([null, 2]);
    await refused(run(owner, 'health.set_practice', { contactId: d, specialty: 'Cardiology' }), 400);
  });
  it('can be one of several', async () => {
    const [first, second] = [await place('North Office'), await place('South Office')];
    const d = await doctorAt('Reed', first, 'Dermatology');
    for (let n = 0; n < 2; n++)
      await run(owner, 'health.set_practice', { contactId: d, practiceId: second, keepOthers: true, main: false });
    const c = await get(owner, d);
    expect(c.practice.id).toBe(first);
    expect(c.jobs.map((j: any) => [j.jobTitle, j.isCurrent])).toEqual([
      ['Dermatology', true],
      ['Dermatology', true],
    ]);
    expect((await lineOf(owner, second)).doctorCount).toBe(1);
  });
  it('is the one chosen, for a doctor with several, however often it is said', async () => {
    const [a, b, c] = [await place('Several A'), await place('Several B'), await place('Several C')];
    const d = await doctorAt('Several', a, 'Surgery');
    const set = (input: object) => run(owner, 'health.set_practice', { contactId: d, ...input });
    const now = async () => {
      const got = await get(owner, d);
      return [got.practice?.name ?? null, got.jobs.filter((j: any) => j.isCurrent).map((j: any) => j.organizationName)];
    };
    await set({ practiceId: b, keepOthers: true, main: false });
    expect(await now()).toEqual(['Several A', expect.arrayContaining(['Several A', 'Several B'])]);
    // Changing A to C ends A alone, and C shows though B is older.
    for (let n = 0; n < 2; n++) {
      await set({ practiceId: c, specialty: 'Hand surgery' });
      expect(await now()).toEqual(['Several C', expect.arrayContaining(['Several B', 'Several C'])]);
      expect((await now())[1]).toHaveLength(2);
    }
    await set({ practiceId: b, keepOthers: true });
    expect((await now())[0]).toBe('Several B');
    // Someone else's practice being set never moves this doctor's.
    await run(owner, 'contacts.add_job', {
      contactId: d,
      organizationId: await place('Several School'),
      jobTitle: 'Teacher',
    });
    await doctorAt('Other', (await get(owner, d)).jobs.find((j: any) => j.jobTitle === 'Teacher').organizationId);
    expect((await now())[0]).toBe('Several B');
    await set({ practiceId: null });
    expect(await now()).toEqual([null, []]);
  });
  it('stays when another is added beside it, though their job there is older', async () => {
    const [school, practice] = [await place('Older School'), await place('Newer Practice')];
    const d = await person('Hand', 'Entered');
    await run(owner, 'contacts.add_job', { contactId: d, organizationId: school, jobTitle: 'Teacher' });
    await run(owner, 'contacts.add_job', { contactId: d, organizationId: practice, jobTitle: 'Dermatology' });
    await run(owner, 'health.save_provider', { contactId: d, kind: 'physician' });
    await run(owner, 'health.save_provider', { contactId: practice, kind: 'clinic' });
    await run(owner, 'health.set_practice', { contactId: d, practiceId: school, keepOthers: true, main: false });
    expect((await get(owner, d)).practice.id).toBe(practice);
    await refused(run(owner, 'health.set_practice', { contactId: d, practiceId: school, main: false }), 400);
  });
  it('comes back with its details when a change is taken back', async () => {
    const [a, b] = [await place('Back A'), await place('Back B')];
    const d = await doctorAt('Back', a, 'Allergy');
    const { jobId } = (await get(owner, d)).practice;
    await run(owner, 'contacts.update_job', { id: jobId, department: 'Children', startedOn: '2019-01-01' });
    for (const practiceId of [b, a]) await run(owner, 'health.set_practice', { contactId: d, practiceId });
    const c = await get(owner, d);
    expect(c.practice.jobId).toBe(jobId);
    expect(c.jobs.find((j: any) => j.id === jobId)).toMatchObject({ department: 'Children', isCurrent: true });
    // A job ended by hand is no longer the one chosen, even once it goes on again.
    await run(owner, 'contacts.update_job', { id: jobId, isCurrent: false });
    await run(owner, 'health.set_practice', { contactId: d, practiceId: b });
    await run(owner, 'contacts.update_job', { id: jobId, isCurrent: true });
    expect((await get(owner, d)).practice.id).toBe(b);
  });
  it('is the kept one’s when two doctors are merged', async () => {
    const [a, b] = [await place('Merge A'), await place('Merge B')];
    const mergeId = await doctorAt('Mergeda', b),
      keepId = await doctorAt('Mergedb', a);
    await run(owner, 'contacts.merge', { keepId, mergeId });
    expect((await get(owner, keepId)).practice.id).toBe(a);
  });
  it('ends every job at the practice before', async () => {
    const [a, b] = [await place('Double A'), await place('Double B')];
    const d = await doctorAt('Double', a);
    await run(owner, 'contacts.add_job', { contactId: d, organizationId: a, jobTitle: 'Director' });
    await run(owner, 'health.set_practice', { contactId: d, practiceId: b });
    expect((await get(owner, d)).practice.id).toBe(b);
    expect((await get(owner, d)).jobs.filter((j: any) => j.isCurrent)).toHaveLength(1);
  });
  it('comes with the visits that named only the practice', async () => {
    const practice = await place('Visited Practice');
    const { id } = await run(owner, 'health.save_care_team', { contactId: practice, role: 'dentist' });
    const { providerId } = (await run(owner, 'health.list_care_team')).find((t: any) => t.id === id);
    await run(owner, 'health.save_visit', { visitOn: '2026-01-05', kind: 'checkup', status: 'done', providerId });
    const d = await doctorAt('Visited', practice);
    await run(owner, 'health.save_care_team', { id, contactId: d });
    const t = (await run(owner, 'health.list_care_team')).find((x: any) => x.id === id);
    expect(t).toMatchObject({ contactId: d, practice: { id: practice, lastVisitOn: '2026-01-05', nextVisitOn: null } });
  });
  it('is one place when two doctors get it by the same new name at once', async () => {
    const both = [await person('Al', 'Atonce'), await person('Bo', 'Atonce')];
    await Promise.all(
      both.map((contactId) => run(owner, 'health.set_practice', { contactId, practiceName: 'Atonce Care' })),
    );
    expect((await run(owner, 'contacts.list', { search: 'Atonce Care', kind: 'organization' })).total).toBe(1);
  });
  it('is only for doctors', async () => {
    const contactId = await person('Pro', 'Gram');
    await run(owner, 'health.save_provider', { contactId, kind: 'program' });
    await refused(run(owner, 'health.set_practice', { contactId, practiceName: 'Nowhere' }), 409);
  });
  it('uses the job that was there before the place was a practice', async () => {
    const [hospital, d] = [await place('Oak Hospital'), await person('Lee', 'Cho')];
    await run(owner, 'contacts.add_job', { contactId: d, organizationId: hospital, jobTitle: 'Surgeon' });
    expect((await get(owner, d)).practice).toBeNull();
    await run(owner, 'health.set_practice', { contactId: d, practiceId: hospital });
    const c = await get(owner, d);
    expect([c.jobs.length, c.practice.specialty]).toEqual([1, 'Surgeon']);
  });
  it('is made once by two requests at the same time', async () => {
    const [practice, d] = [await place('Twin Practice'), await person('Pat', 'Twin')];
    await Promise.all([1, 2].map(() => run(owner, 'health.set_practice', { contactId: d, practiceId: practice })));
    expect((await get(owner, d)).jobs).toHaveLength(1);
  });
  it('is an organization, and the doctor a shared person', async () => {
    const [practice, d] = [await place('Plain Practice'), await person('Kai', 'Plain')];
    await refused(run(owner, 'health.set_practice', { contactId: d, practiceId: await person('Not', 'Aplace') }), 400);
    await refused(run(owner, 'health.set_practice', { contactId: practice, practiceId: practice }), 400);
    await refused(run(owner, 'health.set_practice', { contactId: d, practiceId: practice, practiceName: 'Both' }), 400);
    const hidden = await person('Only', 'Mine', { visibility: 'only_me' });
    await refused(run(owner, 'health.set_practice', { contactId: hidden, practiceId: practice }), 400);
    const secret = await place('My Own Place', { visibility: 'only_me' });
    await refused(run(owner, 'health.set_practice', { contactId: d, practiceId: secret }), 400);
    await refused(run(adult, 'health.set_practice', { contactId: d, practiceId: secret }), 404);
    // Nothing was half done.
    expect((await get(owner, d)).provider).toBeNull();
  });
});

describe('the doctors at a practice', () => {
  it('are told from the others who work there, with whom each sees', async () => {
    const practice = await place('Cedar Practice');
    const [d, gone] = [await doctorAt('Cedar', practice, 'Pediatrics'), await doctorAt('Past', practice)];
    const desk = await person('Dee', 'Desk');
    await run(owner, 'contacts.add_job', { contactId: desk, organizationId: practice, jobTitle: 'Front desk' });
    await run(owner, 'health.set_practice', { contactId: gone, practiceId: null });
    for (const memberId of [adult.memberId, owner.memberId])
      await run(owner, 'health.save_care_team', { memberId, contactId: d, role: 'specialist' });
    const ended = (
      await run(owner, 'health.save_care_team', { memberId: teen.memberId, contactId: d, role: 'specialist' })
    ).id;
    await run(owner, 'health.archive_care_team', { id: ended });
    const { employees } = await get(owner, practice);
    expect(employees.map((e: any) => [e.contactId, e.isCurrent, e.sees])).toEqual([
      [desk, true, null],
      [d, true, ['Ash', 'Olive']],
      [gone, false, []],
    ]);
    // An archived doctor isn't counted.
    expect((await lineOf(owner, practice)).doctorCount).toBe(1);
    await run(owner, 'contacts.update', { id: d, status: 'archived' });
    expect((await lineOf(owner, practice)).doctorCount).toBe(0);
  });
  it('never say whose doctor they are to someone who can’t see it', async () => {
    const practice = await place('Quiet Practice');
    const d = await doctorAt('Quiet', practice, 'Psychiatry');
    await run(owner, 'health.save_care_team', { contactId: d, role: 'therapist', visibility: 'only_me' });
    const sees = async (ctx: Ctx) => (await get(ctx, practice)).employees.map((e: any) => e.sees);
    expect(await sees(owner)).toEqual([['Olive']]);
    expect(await sees(adult)).toEqual([[]]);
    expect(await sees(await agentFor(owner, ['shared_contacts:read', 'health:read']))).not.toEqual([null]);
    // Without Health, a client finds plain contacts and a job.
    const contactsOnly = await agentFor(owner, ['shared_contacts:read']);
    expect(await sees(contactsOnly)).toEqual([null]);
    const plain = await get(contactsOnly, d);
    expect(plain).toMatchObject({ provider: null, practice: null });
    expect(plain.jobs).toHaveLength(1);
    expect(plain.jobs[0]).not.toHaveProperty('isMainPractice');
    expect(await lineOf(contactsOnly, d)).toMatchObject({ practice: null, providerKind: null });
    expect(await lineOf(contactsOnly, practice)).toMatchObject({ doctorCount: 0, providerKind: null });
  });
});

describe('who may set a practice', () => {
  it('is whoever may change shared contacts and Health, both', async () => {
    const [practice, d] = [await place('Guarded Practice'), await person('Gale', 'Guarded')];
    const input = { contactId: d, practiceId: practice };
    await refused(run(kid, 'health.set_practice', input));
    // A Teen's agent changing something shared waits for an adult.
    expect(await run(await agentFor(teen), 'health.set_practice', input)).toMatchObject({ status: 'pending_approval' });
    // Their yes covers adding the practice too.
    const asked = await run(await agentFor(teen), 'health.set_practice', {
      contactId: await person('Tess', 'Guarded'),
      practiceName: 'Asked Practice',
    });
    await decideApproval(owner, asked.approvalId, true);
    expect((await run(owner, 'contacts.list', { search: 'Asked Practice', kind: 'organization' })).total).toBe(1);
    // One that can't see contacts doesn't find this one.
    await refused(run(await agentFor(owner, ['health:write']), 'health.set_practice', input), 404);
    for (const scopes of [
      ['health:write', 'shared_contacts:read'],
      ['shared_contacts:read', 'shared_contacts:write'],
      ['health:read', 'shared_contacts:read', 'shared_contacts:write'],
    ])
      await refused(run(await agentFor(owner, scopes), 'health.set_practice', input));
    expect((await get(owner, d)).jobs).toHaveLength(0);
    const both = await agentFor(owner, ['health:write', 'shared_contacts:write']);
    await run(both, 'health.set_practice', input);
    expect((await get(adult, d)).practice.id).toBe(practice);
    await run(teen, 'health.set_practice', { ...input, specialty: 'Orthodontics' });
    expect((await get(adult, d)).practice.specialty).toBe('Orthodontics');
  });
});

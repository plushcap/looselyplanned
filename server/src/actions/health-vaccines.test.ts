import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// Vaccines are recorded by name, and kept as finished courses so every other part of Health sees them.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const flu = { vaccine: 'Influenza', organization: 'Corner Pharmacy', givenOn: '2026-01-10' };

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tee', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
});

describe('a vaccine', () => {
  it('is what, where and when, and reaches the record but never what is being taken', async () => {
    await run(owner, 'health.save_vaccine', { ...flu, notes: 'Lot 42' });
    const [dose] = await run(owner, 'health.list_vaccines');
    expect(dose).toMatchObject({ ...flu, given: true, notes: 'Lot 42', visibility: 'person_and_adults' });
    const record = await run(owner, 'health.vaccine_record');
    expect(record.doses).toMatchObject([
      { vaccine: 'Influenza', startedOn: '2026-01-10', provider: 'Corner Pharmacy' },
    ]);
    expect((await run(owner, 'health.summary')).courses).toEqual([]);
  });

  it('keeps one entry for a name however it is typed', async () => {
    await run(owner, 'health.save_vaccine', {
      vaccine: 'influenza',
      organization: 'CORNER PHARMACY',
      givenOn: '2025-01-10',
      memberId: kid.memberId,
    });
    const { medications } = await run(owner, 'health.list_medications');
    expect(medications.filter((m: any) => /influenza/i.test(m.name))).toHaveLength(1);
    const providers = await run(owner, 'health.list_providers');
    expect(providers.filter((p: any) => /corner pharmacy/i.test(p.name))).toHaveLength(1);
    // Two names that make the same key are still two vaccines.
    await run(owner, 'health.save_vaccine', { ...flu, vaccine: 'Hep-A', memberId: kid.memberId });
    await run(owner, 'health.save_vaccine', { ...flu, vaccine: 'Hep A', memberId: kid.memberId });
    expect((await run(owner, 'health.list_vaccines', { memberId: kid.memberId })).map((d: any) => d.vaccine)).toEqual(
      expect.arrayContaining(['Hep-A', 'Hep A']),
    );
  });

  it('keeps each place as a shared contact, and never links a private one', async () => {
    const shared = (
      await run(owner, 'contacts.create', {
        kind: 'organization',
        displayName: 'Harbor Clinic',
        visibility: 'everyone',
      })
    ).id;
    await run(owner, 'contacts.create', {
      kind: 'organization',
      displayName: 'Quiet Clinic',
      visibility: 'only_me',
    });
    await run(owner, 'health.save_vaccine', { ...flu, vaccine: 'Tdap', organization: 'harbor clinic' });
    await refused(run(owner, 'health.save_vaccine', { ...flu, organization: 'Quiet Clinic' }), 400);
    const at = (await run(owner, 'health.list_providers')).filter((p: any) => /Clinic/.test(p.name));
    expect(at.find((p: any) => p.name === 'Harbor Clinic').contactId).toBe(shared);
    expect(at.map((p: any) => p.name)).not.toContain('Quiet Clinic');
    // A new place joins Contacts, unless the writer is an agent that may not add contacts.
    const { contacts } = await run(owner, 'contacts.list', { view: 'shared' });
    expect(contacts.find((c: any) => c.displayName === 'Corner Pharmacy')).toMatchObject({
      kind: 'organization',
      tags: ['medical'],
    });
    const agent = await agentFor(owner, ['health:write']);
    await refused(run(agent, 'health.save_vaccine', { ...flu, organization: 'Pop-up Clinic' }));
    await run(agent, 'health.save_vaccine', { ...flu, organization: 'Harbor Clinic' });
  });

  it('needs all three, a day that has come, and a vaccine to change', async () => {
    await refused(run(owner, 'health.save_vaccine', { vaccine: 'MMR', givenOn: '2026-01-01' }), 400);
    await refused(run(owner, 'health.save_vaccine', { ...flu, givenOn: '2099-01-01' }), 400);
    const med = (await run(owner, 'health.save_medication', { name: 'Zinc', kind: 'supplement' })).id;
    const course = (await run(owner, 'health.save_course', { medicationId: med, startedOn: '2026-01-01' })).id;
    await refused(run(owner, 'health.save_vaccine', { id: course, givenOn: '2026-01-02' }), 404);
  });

  it('changes only what is sent, and a planned one is given once it has its day', async () => {
    const id = (await run(adult, 'health.save_vaccine', flu)).id;
    await run(adult, 'health.save_vaccine', { id, notes: 'Sore arm' });
    expect((await run(adult, 'health.list_vaccines'))[0]).toMatchObject({ ...flu, notes: 'Sore arm' });
    const { medications } = await run(adult, 'health.list_medications');
    const planned = (
      await run(adult, 'health.save_course', {
        medicationId: medications.find((m: any) => m.name === 'Influenza').id,
        startedOn: '2099-01-01',
        status: 'planned',
      })
    ).id;
    const find = async () => (await run(adult, 'health.list_vaccines')).find((d: any) => d.id === planned);
    expect((await find()).given).toBe(false);
    await run(adult, 'health.save_vaccine', { id: planned, organization: 'Harbor Clinic', givenOn: '2026-02-01' });
    expect(await find()).toMatchObject({ given: true, organization: 'Harbor Clinic', givenOn: '2026-02-01' });
    await run(adult, 'health.delete_course', { id: planned });
    expect(await find()).toBeUndefined();
  });

  it('is a Teen’s to record for themselves, from the household’s list', async () => {
    await run(teen, 'health.save_vaccine', { ...flu, organization: 'School Nurse' });
    expect(await run(teen, 'health.list_vaccines')).toMatchObject([{ organization: 'School Nurse' }]);
    await refused(run(teen, 'health.save_vaccine', { ...flu, vaccine: 'Something New' }));
    await refused(run(teen, 'health.save_vaccine', { ...flu, memberId: adult.memberId }));
    await refused(run(teen, 'health.list_vaccines', { memberId: adult.memberId }));
    await refused(run(kid, 'health.list_vaccines'));
  });

  it('stays private when it is, and an agent reaches only its own person’s', async () => {
    const id = (await run(adult, 'health.save_vaccine', { ...flu, givenOn: '2026-03-03', visibility: 'only_me' })).id;
    const seen = await run(owner, 'health.list_vaccines', { memberId: adult.memberId });
    expect(seen.map((d: any) => d.id)).not.toContain(id);
    await refused(run(owner, 'health.save_vaccine', { id, notes: 'x' }), 404);
    const agent = await agentFor(owner, ['health:write']);
    await refused(run(agent, 'health.save_vaccine', { ...flu, memberId: adult.memberId }));
  });

  it('shows on its visit and, as a vaccine, beside a file about it', async () => {
    const visitId = (
      await run(owner, 'health.save_visit', { visitOn: '2026-04-01', kind: 'vaccination', status: 'done' })
    ).id;
    const id = (await run(owner, 'health.save_vaccine', { ...flu, givenOn: '2026-04-01', visitId })).id;
    expect((await run(owner, 'health.get_visit', { id: visitId })).courses.map((c: any) => c.id)).toEqual([id]);
    await run(owner, 'health.upload_document', {
      name: 'card.txt',
      documentType: 'other',
      records: [{ type: 'course', id }],
      contentBase64: Buffer.from('made-up card').toString('base64'),
    });
    const [doc] = await run(owner, 'health.list_documents');
    expect(doc.records).toMatchObject([{ id, label: 'Influenza', vaccine: true }]);
    const choices = await run(owner, 'health.list_file_records');
    expect(choices.find((r: any) => r.id === id).vaccine).toBe(true);
    expect(choices.find((r: any) => r.id === visitId).vaccine).toBe(false);
  });

  it('puts no name of a private one on the household’s lists', async () => {
    for (const vis of ['only_me', 'adults']) {
      await refused(run(adult, 'health.save_vaccine', { ...flu, vaccine: 'Mpox', visibility: vis }), 400);
      await refused(run(adult, 'health.save_vaccine', { ...flu, organization: 'Hidden Place', visibility: vis }), 400);
    }
    // Nor when it is private already, or because of its visit.
    const id = (await run(adult, 'health.save_vaccine', { ...flu, visibility: 'only_me' })).id;
    await refused(run(adult, 'health.save_vaccine', { id, vaccine: 'Mpox' }), 400);
    const visitId = (await run(adult, 'health.save_visit', { visitOn: '2026-05-01', visibility: 'only_me' })).id;
    await refused(run(adult, 'health.save_vaccine', { ...flu, vaccine: 'Mpox', visitId }), 400);
    const { medications } = await run(owner, 'health.list_medications');
    expect(medications.map((m: any) => m.name)).not.toContain('Mpox');
  });

  it('keeps the same vaccine when its name is sent back, and takes a better spelling', async () => {
    const twin = (await run(owner, 'health.save_medication', { key: 'rsv-2', name: 'RSV', kind: 'vaccine' })).id;
    await run(owner, 'health.save_medication', { key: 'rsv-3', name: 'RSV', kind: 'vaccine' });
    const second = (await run(owner, 'health.list_medications')).medications.find((m: any) => m.key === 'rsv-3').id;
    const id = (
      await run(adult, 'health.save_course', { medicationId: second, startedOn: '2026-01-01', status: 'completed' })
    ).id;
    const course = async () =>
      (await run(adult, 'health.list_medications')).courses.find((c: any) => c.id === id).medicationId;
    await run(adult, 'health.save_vaccine', { id, vaccine: 'RSV', notes: 'x' });
    expect(await course()).toBe(second);
    expect(twin).not.toBe(second);
    await run(adult, 'health.save_vaccine', { id, vaccine: 'Rsv' });
    expect(await course()).toBe(second);
    expect((await run(adult, 'health.list_vaccines')).find((d: any) => d.id === id).vaccine).toBe('Rsv');
  });

  it('can be changed while planned, and an old open-ended one is never being taken', async () => {
    const med = (
      await run(owner, 'health.save_medication', { name: 'Shingles', kind: 'vaccine', affectsBiomarkers: ['titer'] })
    ).id;
    const id = (
      await run(owner, 'health.save_course', { medicationId: med, startedOn: '2099-01-01', status: 'planned' })
    ).id;
    await run(owner, 'health.save_vaccine', { id, givenOn: '2099-01-01', notes: 'Second dose' });
    expect((await run(owner, 'health.list_vaccines')).find((d: any) => d.id === id)).toMatchObject({
      given: false,
      notes: 'Second dose',
    });
    await run(owner, 'health.save_biomarker', {
      key: 'titer',
      name: 'Titer',
      domain: 'blood',
      category: 'other',
    });
    await run(owner, 'health.save_course', { medicationId: med, startedOn: '2020-01-01' });
    expect((await run(owner, 'health.summary')).courses.map((c: any) => c.medication)).not.toContain('Shingles');
    expect((await run(owner, 'health.get_biomarker', { key: 'titer' })).courses).toEqual([]);
    // One recorded here is finished on its day.
    const done = (await run(owner, 'health.save_vaccine', flu)).id;
    const { courses } = await run(owner, 'health.list_medications');
    expect(courses.find((c: any) => c.id === done)).toMatchObject({ status: 'completed', endedOn: flu.givenOn });
  });

  it('waits for the person when an agent shares a private one, and a Teen’s agent adds no place', async () => {
    const id = (await run(adult, 'health.save_vaccine', { ...flu, visibility: 'only_me' })).id;
    const agent = await agentFor(adult);
    expect(await run(agent, 'health.save_vaccine', { id, visibility: 'everyone' })).toHaveProperty('approvalId');
    const seen = await run(owner, 'health.list_vaccines', { memberId: adult.memberId });
    expect(seen.map((d: any) => d.id)).not.toContain(id);
    const teens = await agentFor(teen);
    // Its person's own vaccine needs no adult; a new shared contact would.
    expect(await run(teens, 'health.save_vaccine', flu)).toHaveProperty('id');
    await refused(run(teens, 'health.save_vaccine', { ...flu, organization: 'Teen Pop-up' }));
  });
});

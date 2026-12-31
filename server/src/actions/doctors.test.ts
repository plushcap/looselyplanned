import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { PROVIDER_COLUMNS } from '../services/providers.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// A doctor, clinic or lab is a shared contact, and Health keeps only what it alone needs about one. The two never part.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const inUse = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ status: 409, code: 'DOCTOR_IN_USE' });
const providerOf = async (contactId: string) =>
  (await run(owner, 'health.list_providers', { includeInactive: true })).find((p: any) => p.contactId === contactId);
const doctorNamed = async (firstName: string, lastName: string): Promise<string> => {
  const c = (await run(owner, 'contacts.create', { prefix: 'Dr.', firstName, lastName })).id;
  await run(owner, 'health.save_provider', { contactId: c, kind: 'physician' });
  return c;
};
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tee', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
});

describe('a provider', () => {
  it('given only a name becomes a shared contact everyone finds', async () => {
    const { id } = await run(owner, 'health.save_provider', { name: 'Dr. Jo Okafor, MD', kind: 'physician' });
    const p = (await run(owner, 'health.list_providers')).find((x: any) => x.id === id);
    const c = await run(adult, 'contacts.get', { id: p.contactId });
    expect(c).toMatchObject({
      displayName: 'Dr. Jo Okafor, MD',
      kind: 'person',
      prefix: 'Dr.',
      firstName: 'Jo',
      lastName: 'Okafor',
      suffix: 'MD',
      visibility: 'everyone',
      tags: ['medical'],
      provider: { id, kind: 'physician' },
    });
    const found = await run(teen, 'contacts.list', { search: 'okafor' });
    expect(found.contacts.map((x: any) => [x.id, x.providerKind])).toEqual([[p.contactId, 'physician']]);
    // Its kind in Health is Health's to show: a Kid finds no more than the rules of shared contacts let them.
    await refused(run(kid, 'health.list_providers'));
  });
  it('that is a device has no contact, and anything else always does', async () => {
    const watch = (await run(owner, 'health.save_provider', { name: 'Smart watch', kind: 'device' })).id;
    const c = (await run(owner, 'contacts.create', { displayName: 'Lakeside Lab', kind: 'organization' })).id;
    await refused(run(owner, 'health.save_provider', { id: watch, contactId: c }), 400);
    await run(owner, 'health.save_provider', { id: watch, name: 'Ring' });
    const lab = (await run(owner, 'health.save_provider', { contactId: c, kind: 'performing_lab', cliaNumber: '34D1' }))
      .id;
    expect(await providerOf(c)).toMatchObject({ id: lab, kind: 'performing_lab', cliaNumber: '34D1' });
    // The same contact is the same provider, never a second.
    expect((await run(owner, 'health.save_provider', { contactId: c, notes: 'Fasting before eight' })).id).toBe(lab);
    await refused(run(owner, 'health.save_provider', { id: lab, contactId: null }), 400);
    await refused(run(owner, 'health.save_provider', { id: lab, name: 'Another name' }), 400);
    await refused(run(owner, 'health.save_provider', { id: lab, kind: 'device' }), 400);
    const other = await doctorNamed('Uma', 'Reyes');
    await refused(run(owner, 'health.save_provider', { id: lab, contactId: other }), 409);
    // The database holds to it too.
    await expect(
      withScope({ kind: 'system', householdId: owner.householdId }, () =>
        db().updateTable('healthProviders').set({ contactId: null }).where('id', '=', lab).execute(),
      ),
    ).rejects.toThrow('health_providers_are_contacts');
  });
  it('is never added to Contacts by an agent without the right to', async () => {
    const health = await agentFor(owner, ['health:read', 'health:write']);
    await refused(run(health, 'health.save_provider', { name: 'Quiet Clinic', kind: 'clinic' }));
    const both = await agentFor(owner, ['health:write', 'shared_contacts:write']);
    await run(both, 'health.save_provider', { name: 'Quiet Clinic', kind: 'clinic' });
    expect((await run(owner, 'contacts.list', { search: 'Quiet Clinic' })).total).toBe(1);
  });
});

describe('the contact', () => {
  it('holds a website and a booking link, which the doctors list shows', async () => {
    const c = (
      await run(owner, 'contacts.create', {
        firstName: 'Ana',
        lastName: 'Ruiz',
        phone: '843-555-0100',
        website: 'ruizdental.example.com',
        booking: 'https://book.example.com/ruiz',
      })
    ).id;
    await run(adult, 'health.save_care_team', { contactId: c, role: 'dentist' });
    const seen = async () => (await run(adult, 'health.list_care_team')).find((t: any) => t.contactId === c);
    expect(await seen()).toMatchObject({
      phone: '843-555-0100',
      website: 'https://ruizdental.example.com',
      booking: 'https://book.example.com/ruiz',
    });
    // Changing one leaves the rest, a second website included.
    await run(owner, 'contacts.add_method', { contactId: c, kind: 'url', value: 'https://second.example.com' });
    await run(owner, 'contacts.update', { id: c, website: 'https://new.example.com' });
    const urls = (await run(owner, 'contacts.get', { id: c })).methods.filter((m: any) => m.kind === 'url');
    expect(urls.map((m: any) => [m.value, m.isPrimary])).toEqual([
      ['https://new.example.com', true],
      ['https://second.example.com', false],
    ]);
    // One they have already becomes the first.
    await run(owner, 'contacts.update', { id: c, website: 'second.example.com', booking: null });
    expect(await seen()).toMatchObject({ website: 'https://second.example.com', booking: null });
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'not a page', 'ftp://files.example.com'])
      await refused(run(owner, 'contacts.update', { id: c, booking: bad }), 400);
    await refused(run(owner, 'contacts.add_method', { contactId: c, kind: 'booking', value: 'javascript:x' }), 400);
    // An agent's deletes wait for its person, so it can't clear one on the way.
    const agent = await agentFor(owner, ['shared_contacts:write']);
    await refused(run(agent, 'contacts.update', { id: c, website: null }));
    // An archived contact still belongs to the doctor.
    await run(owner, 'contacts.update', { id: c, status: 'archived' });
    expect((await seen()).provider).toBe('Ana Ruiz');
  });
  it('gives the doctor its name', async () => {
    const { id } = await run(owner, 'health.save_provider', { name: 'Dr. Lane', kind: 'physician' });
    const c = (await run(owner, 'health.list_providers')).find((p: any) => p.id === id).contactId;
    // Sent back as they are, a person's parts don't remake the name.
    await run(owner, 'contacts.update', { id: c, firstName: null, lastName: 'Lane', phone: '843-555-0177' });
    expect((await providerOf(c)).name).toBe('Dr. Lane');
    await run(teen, 'contacts.update', { id: c, firstName: 'Mo' });
    expect(await providerOf(c)).toMatchObject({ name: 'Mo Lane', aliases: ['Dr. Lane'] });
    expect((await run(owner, 'contacts.list', { search: 'dr. lane' })).contacts.map((x: any) => x.id)).toContain(c);
  });
  it('lists the doctors on their own', async () => {
    const plumber = (await run(owner, 'contacts.create', { displayName: 'Sam the plumber' })).id;
    const { contacts } = await run(owner, 'contacts.list', { doctors: true, limit: 200 });
    expect(contacts.length).toBeGreaterThan(2);
    expect(contacts.every((c: any) => c.providerKind)).toBe(true);
    expect(contacts.map((c: any) => c.id)).not.toContain(plumber);
    // Without Health, who is a doctor isn't said.
    const agent = await agentFor(owner, ['shared_contacts:read']);
    expect((await run(agent, 'contacts.list', { doctors: true })).total).toBe(0);
  });
});

describe('a doctor someone has', () => {
  it('can’t be deleted from either side, whoever hides it, and goes from both once nobody does', async () => {
    const c = await doctorNamed('Ivy', 'Stone');
    const mine = (await run(teen, 'health.save_care_team', { contactId: c, visibility: 'only_me' })).id;
    // The Owner can't see the Teen's private entry, and is told no more than that there is one.
    await inUse(run(owner, 'contacts.delete', { id: c }));
    await inUse(run(owner, 'health.delete_provider', { id: (await providerOf(c)).id }));
    // Archived for the person is still theirs.
    await run(teen, 'health.archive_care_team', { id: mine });
    await inUse(run(owner, 'contacts.delete', { id: c }));
    await run(teen, 'health.remove_care_team', { id: mine });
    // A record that names them holds them as well, until it is deleted.
    const v = (await run(adult, 'health.save_visit', { visitOn: '2026-05-05', contactId: c })).id;
    const team = (await run(adult, 'health.list_care_team')).find((t: any) => t.contactId === c).id;
    await run(adult, 'health.remove_care_team', { id: team });
    await inUse(run(owner, 'contacts.delete', { id: c }));
    await run(adult, 'health.delete_visit', { id: v });
    await run(owner, 'contacts.delete', { id: c });
    expect((await run(owner, 'health.list_providers')).map((p: any) => p.name)).not.toContain('Ivy Stone');
  });
  it('is counted in every table that names a provider', async () => {
    const { rows } = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      sql<{ t: string; c: string }>`select k.conrelid::regclass::text as t, a.attname::text as c
        from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any (k.conkey)
        where k.contype = 'f' and k.confrelid = 'health_providers'::regclass and a.attname <> 'household_id'`.execute(
        db(),
      ),
    );
    expect(rows.map((r) => `${r.t}.${r.c}`).sort()).toEqual(PROVIDER_COLUMNS.map((x) => x.join('.')).sort());
  });
  it('moves with its contact when a duplicate is merged', async () => {
    // Only the duplicate was in Health: the contact kept becomes the doctor.
    const [keep, dup] = [
      (await run(owner, 'contacts.create', { displayName: 'Noor Haddad' })).id,
      await doctorNamed('N', 'Haddad'),
    ];
    const was = (await providerOf(dup)).id;
    await run(owner, 'contacts.merge', { keepId: keep, mergeId: dup });
    expect(await providerOf(keep)).toMatchObject({ id: was, name: 'Noor Haddad', aliases: ['N Haddad'] });
    // Both were: every record comes over, and someone who had both has one.
    const twin = await doctorNamed('Noor', 'Haddad');
    await run(owner, 'health.save_care_team', { contactId: keep });
    await run(owner, 'health.archive_care_team', {
      id: (await run(owner, 'health.list_care_team')).find((t: any) => t.contactId === keep).id,
    });
    await run(owner, 'health.save_care_team', { contactId: twin, role: 'specialist' });
    await run(teen, 'health.save_care_team', { contactId: twin, visibility: 'only_me' });
    await run(adult, 'health.save_visit', { visitOn: '2026-06-06', contactId: twin });
    await run(owner, 'contacts.merge', { keepId: keep, mergeId: twin });
    const mine = (await run(owner, 'health.list_care_team')).filter((t: any) => t.provider === 'Noor Haddad');
    expect(mine.map((t: any) => [t.contactId, t.current])).toEqual([[keep, true]]);
    expect((await run(teen, 'health.list_care_team')).map((t: any) => t.contactId)).toContain(keep);
    const to = await run(adult, 'health.doctor_to', { contactId: keep });
    expect(to.visits.map((x: any) => x.visitOn)).toEqual(['2026-06-06']);
    expect((await run(owner, 'health.list_providers')).filter((p: any) => p.name === 'Noor Haddad')).toHaveLength(1);
  });
  it('keeps what both said when someone had both, seen by no more people than before', async () => {
    const [keep, dup] = [await doctorNamed('Pia', 'Lund'), await doctorNamed('P', 'Lund')];
    await run(owner, 'health.save_provider', { id: (await providerOf(keep)).id, active: false });
    await run(adult, 'health.save_care_team', { contactId: keep });
    await run(adult, 'health.save_care_team', {
      contactId: dup,
      role: 'dentist',
      isPrimary: true,
      startedOn: '2020-02-02',
      endedOn: '2099-12-31',
      notes: 'Allergic to latex',
      visibility: 'only_me',
    });
    await run(teen, 'contacts.merge', { keepId: keep, mergeId: dup });
    // The one only they see stays beside the one others see: joined, it would say something to someone.
    const both = (await run(adult, 'health.list_care_team')).filter((t: any) => t.contactId === keep);
    expect(both.map((t: any) => t.visibility).sort()).toEqual(['only_me', 'person_and_adults']);
    const seen = (await run(owner, 'health.list_care_team', { memberId: adult.memberId })).filter(
      (t: any) => t.contactId === keep,
    );
    expect(seen).toMatchObject([{ role: 'other', notes: '', isPrimary: false }]);
    expect(both.find((t: any) => t.visibility === 'only_me')).toMatchObject({
      role: 'dentist',
      isPrimary: true,
      startedOn: '2020-02-02',
      endedOn: '2099-12-31',
      notes: 'Allergic to latex',
      visibility: 'only_me',
    });
    expect((await providerOf(keep)).active).toBe(true);
    // One hidden from the Teen and one only the Teen sees each stay as they are, and the merge says nothing of either.
    const [a, b] = [await doctorNamed('Ola', 'Berg'), await doctorNamed('O', 'Berg')];
    await run(owner, 'health.save_care_team', { memberId: teen.memberId, contactId: a, visibility: 'adults' });
    await run(teen, 'health.save_care_team', { contactId: b, visibility: 'only_me' });
    await run(owner, 'contacts.merge', { keepId: a, mergeId: b });
    const team = async (who: Ctx) =>
      (await run(who, 'health.list_care_team', { memberId: teen.memberId }))
        .filter((t: any) => t.contactId === a)
        .map((t: any) => t.visibility);
    expect([await team(owner), await team(teen)]).toEqual([['adults'], ['only_me']]);
    // Two that the same people see become one.
    const [c, d] = [await doctorNamed('Una', 'Falk'), await doctorNamed('U', 'Falk')];
    await run(adult, 'health.save_care_team', { contactId: c });
    await run(adult, 'health.save_care_team', { contactId: d, role: 'dentist', notes: 'Second floor' });
    await run(teen, 'contacts.merge', { keepId: c, mergeId: d });
    expect((await run(adult, 'health.list_care_team')).filter((t: any) => t.contactId === c)).toMatchObject([
      { role: 'dentist', notes: 'Second floor' },
    ]);
  });
  it('is never left without its contact by a delete at the same moment', async () => {
    for (let n = 0; n < 8; n++) {
      const c = (await run(owner, 'contacts.create', { displayName: `Raced ${n}` })).id;
      await Promise.allSettled([
        run(owner, 'contacts.delete', { id: c }),
        run(adult, 'health.save_care_team', { contactId: c }),
      ]);
      const gone = !(await run(owner, 'contacts.list', { search: `Raced ${n}` })).total;
      const has = (await run(adult, 'health.list_care_team')).some((t: any) => t.provider === `Raced ${n}`);
      expect(has).toBe(!gone);
    }
  });
  it('doesn’t stay for someone who was removed', async () => {
    const c = await doctorNamed('Eva', 'Moss');
    const gone = await addMember(owner, 'Gil', 'teen');
    await run(gone, 'health.save_care_team', { contactId: c });
    await inUse(run(owner, 'contacts.delete', { id: c }));
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      db().updateTable('members').set({ deletedAt: new Date() }).where('id', '=', gone.memberId).execute(),
    );
    await run(owner, 'contacts.delete', { id: c });
    expect(await providerOf(c)).toBeUndefined();
  });
  it('named again is the same one', async () => {
    const c = (await run(owner, 'contacts.create', { firstName: 'Lou', lastName: 'Vega' })).id;
    const first = (await run(owner, 'health.save_provider', { name: 'Dr. Lou Vega', kind: 'physician' })).id;
    expect((await run(owner, 'health.save_provider', { name: 'Lou Vega', kind: 'physician' })).id).toBe(first);
    expect((await providerOf(c)).id).toBe(first);
  });
  it('keeps every number it is added with', async () => {
    const { id } = await run(owner, 'contacts.create', {
      displayName: 'Two Lines',
      phone: '843-555-0199',
      methods: [
        { kind: 'phone', label: 'Office fax', value: '843-555-0111', isPrimary: true },
        { kind: 'phone', label: 'Front desk', value: '(843) 555-0199' },
      ],
    });
    const { methods } = await run(owner, 'contacts.get', { id });
    expect(methods.map((m: any) => [m.label, m.value, m.isPrimary])).toEqual([
      ['Front desk', '843-555-0199', true],
      ['Office fax', '843-555-0111', false],
    ]);
  });
});

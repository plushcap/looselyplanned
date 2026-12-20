import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { formatAddress, normalizeCountry, normalizeMethod, normalizeRegion, slugify } from './contacts.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { retention } from '../services/jobs.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// The address book: people and organizations, and what hangs off them, seen only as far as each contact is.
let owner: Ctx, adult: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const typeId = async (key: string) =>
  (await run(owner, 'contacts.list_relationship_types')).find((t: { key: string }) => t.key === key).id;
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, kid] = [await addMember(owner, 'Ash', 'adult'), await addMember(owner, 'Kit', 'kid')];
});

describe('values', () => {
  it('normalize the way lookups need them', () => {
    expect(normalizeMethod('phone', '(843) 555-0100')).toBe('+18435550100');
    expect(normalizeMethod('phone', '1-843-555-0100')).toBe('+18435550100');
    expect(normalizeMethod('phone', '+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizeMethod('phone', '72727')).toBe('72727');
    expect(normalizeMethod('email', ' Ana@Example.COM ')).toBe('ana@example.com');
    expect(normalizeCountry('United States')).toBe('US');
    expect(normalizeCountry('ca')).toBe('CA');
    expect(() => normalizeCountry('Narnia')).toThrow();
    expect(normalizeRegion('South Carolina', 'US')).toBe('SC');
    expect(normalizeRegion('on', 'CA')).toBe('ON');
    expect(slugify('Dr. Ana María O’Neil')).toBe('dr-ana-maria-o-neil');
    expect(slugify('!!!')).toBe('contact');
    expect(
      formatAddress({ street: '1 Main St', city: 'Folly Beach', region: 'SC', postalCode: '29439', country: 'US' }),
    ).toBe('1 Main St\nFolly Beach, SC 29439');
  });
});

describe('a contact', () => {
  it('gets a key of its own, and a private contact nobody else can see never shows in one', async () => {
    const hidden = await run(adult, 'contacts.create', { displayName: 'Sam Lee', visibility: 'only_me' });
    const a = await run(owner, 'contacts.create', { displayName: 'Sam Lee' });
    const b = await run(owner, 'contacts.create', { displayName: 'Sam Lee' });
    expect([hidden.key, a.key, b.key]).toEqual(['sam-lee', 'sam-lee', 'sam-lee-2']);
    expect((await run(owner, 'contacts.get', { key: 'sam-lee' })).id).toBe(a.id);
    // Its owner sees both, and is never given a key they already see.
    expect((await run(adult, 'contacts.create', { displayName: 'Sam Lee', visibility: 'only_me' })).key).toBe(
      'sam-lee-3',
    );
    await refused(run(owner, 'contacts.create', { displayName: 'Other', key: 'sam-lee-2' }), 409);
    await refused(run(adult, 'contacts.create', { displayName: 'Other', key: 'sam-lee', visibility: 'only_me' }), 409);
    // Sharing it meets the shared one's key, which its owner can see.
    await refused(run(adult, 'contacts.update', { id: hidden.id, visibility: 'everyone' }), 409);
  });
  it('shows a person by the name they go by, or their first name, and their last name', async () => {
    const p = await run(owner, 'contacts.create', { firstName: 'Margaret', lastName: 'Okafor', prefix: 'Dr.' });
    expect([p.key, (await run(owner, 'contacts.get', { id: p.id })).displayName]).toEqual([
      'margaret-okafor',
      'Margaret Okafor',
    ]);
    await run(owner, 'contacts.update', { id: p.id, nickname: 'Peggy' });
    expect((await run(owner, 'contacts.get', { id: p.id })).displayName).toBe('Peggy Okafor');
    await run(owner, 'contacts.update', { id: p.id, nickname: null, lastName: 'Okafor-Reed' });
    expect((await run(owner, 'contacts.get', { id: p.id })).displayName).toBe('Margaret Okafor-Reed');
    await refused(run(owner, 'contacts.update', { id: p.id, firstName: null, lastName: null }), 400);
    await refused(run(owner, 'contacts.create', { prefix: 'Dr.' }), 400);
    await refused(run(owner, 'contacts.create', { kind: 'organization' }), 400);
    expect((await run(owner, 'contacts.create', { firstName: 'Cher' })).key).toBe('cher');
  });
  it('keeps every way to reach someone, one primary of each kind, and no duplicates', async () => {
    const c = await run(owner, 'contacts.create', {
      displayName: 'Ana Ruiz',
      methods: [
        { kind: 'phone', label: 'Mobile', value: '(843) 555-0100', isPrimary: true },
        { kind: 'email', value: 'Ana@Example.com' },
      ],
    });
    await expect(
      run(owner, 'contacts.add_method', { contactId: c.id, kind: 'phone', value: '843.555.0100' }),
    ).rejects.toMatchObject({ status: 409 });
    await run(owner, 'contacts.add_method', { contactId: c.id, kind: 'phone', value: '843 555 0199', isPrimary: true });
    const got = await run(owner, 'contacts.get', { id: c.id });
    const phones = got.methods.filter((m: { kind: string }) => m.kind === 'phone');
    expect(
      phones.map((m: { valueNormalized: string; isPrimary: boolean }) => [m.valueNormalized, m.isPrimary]),
    ).toEqual([
      ['+18435550199', true],
      ['+18435550100', false],
    ]);
    const listed = (await run(owner, 'contacts.list', { search: '5550199' })).contacts;
    expect(listed.map((x: { id: string; phone: string; email: string }) => [x.id, x.phone, x.email])).toEqual([
      [c.id, '843 555 0199', 'Ana@Example.com'],
    ]);
  });
  it('takes only tags the household has, and loses one that is deleted, wherever it is', async () => {
    await refused(run(owner, 'contacts.create', { displayName: 'Tagged', tags: ['nope'] }), 400);
    await run(owner, 'contacts.save_tag', { key: 'book-club', label: 'Book club' });
    const mine = await run(adult, 'contacts.create', {
      displayName: 'Reader',
      tags: ['book-club'],
      visibility: 'only_me',
    });
    expect((await run(owner, 'contacts.list', { tag: 'book-club' })).total).toBe(0);
    expect((await run(adult, 'contacts.list', { tag: 'book-club' })).total).toBe(1);
    await run(owner, 'contacts.delete_tag', { key: 'book-club' });
    expect((await run(adult, 'contacts.get', { id: mine.id })).tags).toEqual([]);
  });
});

describe('jobs', () => {
  it('are at an organization, keep their history, and give the directory its current employer', async () => {
    const org = await run(owner, 'contacts.create', { displayName: 'Harbor Aquarium', kind: 'organization' });
    const person = await run(owner, 'contacts.create', { displayName: 'Lee Park' });
    const other = await run(owner, 'contacts.create', { displayName: 'Not A Company' });
    await refused(run(owner, 'contacts.add_job', { contactId: person.id, organizationId: other.id }), 400);
    await run(owner, 'contacts.add_job', {
      contactId: person.id,
      organizationId: org.id,
      jobTitle: 'Aquarist',
      startedOn: '2019-04-01',
      endedOn: '2023-06-30',
    });
    await run(owner, 'contacts.add_job', { contactId: person.id, organizationId: org.id, jobTitle: 'Curator' });
    const got = await run(owner, 'contacts.get', { id: person.id });
    expect(got.jobs.map((j: { jobTitle: string; isCurrent: boolean }) => [j.jobTitle, j.isCurrent])).toEqual([
      ['Curator', true],
      ['Aquarist', false],
    ]);
    expect((await run(owner, 'contacts.get', { id: org.id })).employees).toHaveLength(2);
    const row = (await run(owner, 'contacts.list', { search: 'Harbor' })).contacts.find(
      (c: { id: string }) => c.id === person.id,
    );
    expect([row.employer, row.jobTitle]).toEqual(['Harbor Aquarium', 'Curator']);
    // An organization people work at stays one.
    await refused(run(owner, 'contacts.update', { id: org.id, kind: 'person' }), 409);
  });
  it('at a private organization show to nobody else', async () => {
    const org = await run(owner, 'contacts.create', {
      displayName: 'Quiet Clinic',
      kind: 'organization',
      visibility: 'only_me',
    });
    const person = await run(owner, 'contacts.create', { displayName: 'Dr. Vance' });
    await run(owner, 'contacts.add_job', { contactId: person.id, organizationId: org.id, jobTitle: 'Doctor' });
    const seen = (await run(adult, 'contacts.list', { search: 'Vance' })).contacts[0];
    expect([seen.employer, seen.jobTitle]).toEqual([null, null]);
    expect((await run(adult, 'contacts.get', { id: person.id })).jobs).toEqual([]);
    await refused(run(adult, 'contacts.add_job', { contactId: person.id, organizationId: org.id }), 404);
  });
  it('keep an employer an organization, even for a job its changer can’t see', async () => {
    const org = await run(owner, 'contacts.create', { displayName: 'Dune Bakery', kind: 'organization' });
    const baker = await run(adult, 'contacts.create', { displayName: 'Quiet Baker', visibility: 'only_me' });
    await run(adult, 'contacts.add_job', { contactId: baker.id, organizationId: org.id, jobTitle: 'Baker' });
    expect((await run(owner, 'contacts.get', { id: org.id })).employees).toEqual([]);
    await refused(run(owner, 'contacts.update', { id: org.id, kind: 'person' }), 409);
  });
});

describe('relationships', () => {
  it('are stored once and read from both ends', async () => {
    const jim = await run(owner, 'contacts.create', { displayName: 'Jim' });
    const jo = await run(owner, 'contacts.create', { displayName: 'Jo' });
    await run(owner, 'contacts.relate', {
      fromContactId: jim.id,
      toContactId: jo.id,
      typeId: await typeId('parent-of'),
    });
    await expect(
      run(owner, 'contacts.relate', { fromContactId: jo.id, toContactId: jim.id, typeId: await typeId('child-of') }),
    ).rejects.toMatchObject({ status: 409 });
    const read = async (id: string) =>
      (await run(owner, 'contacts.get', { id })).relationships.map(
        (r: { label: string; contactName: string; derived: boolean }) => [r.label, r.contactName, r.derived],
      );
    expect(await read(jim.id)).toEqual([['Parent of', 'Jo', false]]);
    expect(await read(jo.id)).toEqual([['Child of', 'Jim', true]]);
    await refused(
      run(owner, 'contacts.relate', { fromContactId: jo.id, toContactId: jo.id, typeId: await typeId('friend-of') }),
      400,
    );
  });
  it('with a private contact show only to whoever sees both', async () => {
    const shared = await run(owner, 'contacts.create', { displayName: 'Pat' });
    const secret = await run(owner, 'contacts.create', { displayName: 'Secret Sib', visibility: 'only_me' });
    await run(owner, 'contacts.relate', {
      fromContactId: shared.id,
      toContactId: secret.id,
      typeId: await typeId('sibling-of'),
    });
    expect((await run(owner, 'contacts.get', { id: shared.id })).relationships).toHaveLength(1);
    expect((await run(adult, 'contacts.get', { id: shared.id })).relationships).toEqual([]);
    await refused(
      run(adult, 'contacts.relate', {
        fromContactId: shared.id,
        toContactId: secret.id,
        typeId: await typeId('friend-of'),
      }),
      404,
    );
  });
});

describe('households', () => {
  it('hold an address their members share, written once in its standard form', async () => {
    const h = await run(owner, 'contacts.save_household', { name: 'The Ruiz family', cardList: true });
    const a = await run(owner, 'contacts.create', { displayName: 'Rosa Ruiz', contactHouseholdId: h.id });
    await run(owner, 'contacts.create', { displayName: 'Raul Ruiz', contactHouseholdId: h.id });
    await run(owner, 'contacts.add_address', {
      contactHouseholdId: h.id,
      street: '12 Palm Blvd',
      city: 'Isle of Palms',
      region: 'South Carolina',
      postalCode: '29451',
      country: 'USA',
      isMailing: true,
    });
    await refused(run(owner, 'contacts.add_address', { contactId: a.id, contactHouseholdId: h.id, city: 'x' }), 400);
    const got = await run(owner, 'contacts.get', { id: a.id });
    expect(got.household).toMatchObject({ name: 'The Ruiz family', members: [{ displayName: 'Raul Ruiz' }] });
    expect(got.addresses).toMatchObject([
      { fromHousehold: true, region: 'SC', country: 'US', formatted: '12 Palm Blvd\nIsle of Palms, SC 29451' },
    ]);
    const listed = (await run(owner, 'contacts.list_households')).find((x: { id: string }) => x.id === h.id);
    expect(listed.members).toHaveLength(2);
    expect(listed.mailingAddress).toContain('Isle of Palms');
    await refused(run(kid, 'contacts.list_households'));
    await refused(run(kid, 'contacts.save_household', { name: 'Nope' }));
  });
});

describe('merging', () => {
  it('moves everything to the contact kept and leaves the duplicate marked, pointing at it', async () => {
    const keep = await run(owner, 'contacts.create', {
      displayName: 'Gus Holly',
      methods: [{ kind: 'email', value: 'gus@example.com', isPrimary: true }],
    });
    const dup = await run(owner, 'contacts.create', {
      displayName: 'Augustus Holly',
      notes: 'Plays banjo',
      methods: [
        { kind: 'email', value: 'GUS@example.com', isPrimary: true },
        { kind: 'phone', value: '843 555 0123' },
      ],
    });
    const older = await run(owner, 'contacts.create', { displayName: 'A. Holly' });
    await run(owner, 'contacts.merge', { keepId: dup.id, mergeId: older.id });
    const friend = await run(owner, 'contacts.create', { displayName: 'Friend' });
    await run(owner, 'contacts.relate', {
      fromContactId: friend.id,
      toContactId: dup.id,
      typeId: await typeId('friend-of'),
    });
    await run(owner, 'contacts.add_date', { contactId: dup.id, kind: 'birthday', month: 5, day: 6 });
    await run(owner, 'contacts.merge', { keepId: keep.id, mergeId: dup.id });
    const got = await run(owner, 'contacts.get', { id: keep.id });
    expect(
      got.methods.map((m: { valueNormalized: string; isPrimary: boolean }) => [m.valueNormalized, m.isPrimary]),
    ).toEqual([
      ['gus@example.com', true],
      ['+18435550123', false],
    ]);
    expect(got.notes).toBe('Plays banjo');
    expect(got.relationships.map((r: { contactName: string }) => r.contactName)).toEqual(['Friend']);
    expect(got.dates.map((d: { kind: string }) => d.kind)).toEqual(['birthday']);
    const gone = await run(owner, 'contacts.get', { id: dup.id });
    expect([gone.status, gone.mergedInto?.id]).toEqual(['merged', keep.id]);
    // No chains: what was merged into the duplicate now points at the one kept.
    expect((await run(owner, 'contacts.get', { id: older.id })).mergedInto.id).toBe(keep.id);
    expect((await run(owner, 'contacts.list', { search: 'Holly' })).contacts.map((c: { id: string }) => c.id)).toEqual([
      keep.id,
    ]);
    await refused(run(owner, 'contacts.merge', { keepId: keep.id, mergeId: dup.id }), 409);
  });
  it('of a private duplicate into a shared contact asks the person first, when their agent does it', async () => {
    const agent = await agentFor(owner);
    const shared = await run(owner, 'contacts.create', { displayName: 'Shared Sue' });
    const mine = await run(owner, 'contacts.create', { displayName: 'Private Sue', visibility: 'only_me' });
    expect((await run(agent, 'contacts.merge', { keepId: shared.id, mergeId: mine.id })).status).toBe(
      'pending_approval',
    );
  });
  it('never hides a shared contact inside a private one', async () => {
    const shared = await run(adult, 'contacts.create', { displayName: 'Pat Shore' });
    const mine = await run(owner, 'contacts.create', { displayName: 'Pat S.', visibility: 'only_me' });
    await refused(run(owner, 'contacts.merge', { keepId: mine.id, mergeId: shared.id }), 400);
    expect((await run(adult, 'contacts.get', { id: shared.id })).status).toBe('active');
  });
  it('lets retention purge the kept contact once it is deleted, duplicates and all', async () => {
    const keep = await run(owner, 'contacts.create', { displayName: 'Purge Kept' });
    const dup = await run(owner, 'contacts.create', { displayName: 'Purge Dup' });
    const other = await run(owner, 'contacts.create', { displayName: 'Purge Other' });
    await run(owner, 'contacts.merge', { keepId: keep.id, mergeId: dup.id });
    await run(owner, 'contacts.delete', { id: keep.id, files: 'keep' });
    await run(owner, 'contacts.delete', { id: other.id, files: 'keep' });
    const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
    await system(() =>
      db()
        .updateTable('contacts')
        .set({ deletedAt: new Date(Date.now() - 40 * 86_400_000) })
        .where('id', 'in', [keep.id, other.id])
        .execute(),
    );
    await retention(owner.householdId);
    const left = await system(() =>
      db().selectFrom('contacts').select('id').where('id', 'in', [keep.id, dup.id, other.id]).execute(),
    );
    expect(left).toEqual([]);
  });
});

describe('important dates', () => {
  it('can be kept quietly, off Home and the calendar', async () => {
    const c = await run(owner, 'contacts.create', { displayName: 'Remembered' });
    const d = await run(owner, 'contacts.add_date', {
      contactId: c.id,
      kind: 'death',
      month: 2,
      day: 3,
      notify: false,
    });
    await refused(run(owner, 'contacts.add_date', { contactId: c.id, kind: 'death', month: 2, day: 4 }), 409);
    expect((await run(owner, 'dates.upcoming', { days: 366 })).some((x: { id: string }) => x.id === d.id)).toBe(false);
    expect((await run(owner, 'contacts.get', { id: c.id })).dates[0].next).not.toBeNull();
  });
});

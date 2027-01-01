import { readdir } from 'node:fs/promises';
import sharp from 'sharp';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { actions, registry } from '../actions/registry.ts';
import { acceptInvite, invite, loadCtx, setup, setupCode, signInWithPassword } from '../auth/service.ts';
import { addRecipient, createBackup, backupPath, restoreBackup } from '../backup/service.ts';
import { runAction } from '../core/action.ts';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { db, elevate, pool, withAuth, withScope } from '../db/db.ts';
import { describeRequest } from '../mcp/oauth.ts';
import { decideApproval } from '../services/approvals.ts';
import { prepareUpload } from '../services/files.ts';
import { dailyRound, retention } from '../services/jobs.ts';
import { notify } from '../services/notify.ts';
import { PASSWORD, addMember, agentFor, as, freshHousehold, signedIn } from './helpers.ts';

// Who can see and change what, at the edges: each of these was once wrong.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const system = <T>(fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId: owner.householdId }, fn);
const file = (name: string, more: object) => ({
  name,
  contentBase64: Buffer.from(`%PDF-1.7 ${name}`).toString('base64'),
  ...more,
});
const fresh = async (ctx: Ctx): Promise<Ctx> => (await withAuth(() => loadCtx(ctx.memberId)))!;
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const setRole = (who: Ctx, role: string) => run(owner, 'members.set_role', { id: who.memberId, role });
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await signedIn(await addMember(owner, 'Ash', 'adult')),
    await addMember(owner, 'Tam', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
});

describe('a person’s own family files', () => {
  it('are never shown to an agent, in their folder or one inside it', async () => {
    const cert = await run(
      owner,
      'documents.upload',
      file('Birth certificate XQ.pdf', { for: { type: 'person', id: adult.memberId } }),
    );
    const folder = (await run(owner, 'family.get', { id: adult.memberId })).folder.id;
    const inner = await run(owner, 'documents.create_folder', { name: 'Shots XQ', parentId: folder });
    const shots = await run(owner, 'documents.upload', file('Immunizations XQ.pdf', { folderId: inner.id }));
    for (const who of [owner, adult]) {
      const agent = await agentFor(who, ['documents:write', 'family:write']);
      for (const d of [cert, shots]) await refused(run(agent, 'documents.download', d), 404);
      for (const id of [folder, inner.id]) await refused(run(agent, 'documents.folder', { id }), 404);
      expect(JSON.stringify(await run(agent, 'documents.search', { search: 'XQ' }))).not.toContain('XQ');
      await refused(run(agent, 'documents.upload', file('x.pdf', { for: { type: 'person', id: who.memberId } })));
    }
    for (const d of [cert, shots]) expect((await run(adult, 'documents.download', d)).name).toMatch(/XQ/);
  });
});

describe('an ID kept to “only me”', () => {
  it('means the person it belongs to, whoever adds it', async () => {
    await refused(run(adult, 'ids.create', { memberId: teen.memberId, type: 'state_id', visibility: 'only_me' }), 400);
    const mine = await run(teen, 'ids.create', {
      memberId: teen.memberId,
      type: 'other',
      fields: { label: 'Library card' },
      visibility: 'only_me',
    });
    expect((await run(teen, 'family.get', { id: teen.memberId })).ids.map((i: { id: string }) => i.id)).toContain(
      mine.id,
    );
    expect((await run(owner, 'family.get', { id: teen.memberId })).ids.map((i: { id: string }) => i.id)).not.toContain(
      mine.id,
    );
    const shared = await run(adult, 'ids.create', {
      memberId: teen.memberId,
      type: 'other',
      fields: { label: 'Bus pass' },
    });
    await refused(run(adult, 'ids.update', { id: shared.id, visibility: 'only_me' }), 400);
  });
});

describe('an agent without Family', () => {
  it('gets only names from the household list, and none of its person’s approval notices', async () => {
    const agent = await agentFor(adult, ['tasks:read']);
    const people = await run(agent, 'family.list');
    expect(people.every((p: { role: unknown; agentName: unknown }) => p.role === null && p.agentName === null)).toBe(
      true,
    );
    expect(people.map((p: { name: string }) => p.name)).toContain('Ash');
    await system(() =>
      db()
        .insertInto('notifications')
        .values({ memberId: adult.memberId, kind: 'approval', title: 'An agent is asking XQ' })
        .execute(),
    );
    expect(JSON.stringify(await run(agent, 'notifications.list'))).not.toContain('XQ');
    expect(JSON.stringify(await run(adult, 'notifications.list'))).toContain('XQ');
  });
});

describe('a private contact', () => {
  it('keeps its folder and files to its owner, and after it is deleted too', async () => {
    const c = await run(owner, 'contacts.create', { displayName: 'Hidden Oncologist', visibility: 'only_me' });
    const doc = await run(owner, 'documents.upload', file('results.pdf', { for: { type: 'contact', id: c.id } }));
    const folder = (await run(owner, 'contacts.get', { id: c.id })).folder.id;
    const inner = await run(owner, 'documents.create_folder', { name: 'Hidden scans', parentId: folder });
    const agent = await agentFor(owner, ['documents:write']);
    const unseen = async () => {
      for (const who of [adult, teen, agent]) {
        expect(JSON.stringify(await run(who, 'search.all', { search: 'Hidden' }))).toBe('[]');
        for (const id of [folder, inner.id]) await refused(run(who, 'documents.folder', { id }), 404);
      }
      for (const who of [adult, teen])
        for (const a of ['documents.download', 'documents.delete']) await refused(run(who, a, doc), 404);
    };
    await unseen();
    await run(owner, 'contacts.delete', { id: c.id, files: 'keep' });
    expect(
      await as(adult, () => db().selectFrom('folders').select('id').where('id', 'in', [folder, inner.id]).execute()),
    ).toEqual([]);
    expect((await run(owner, 'documents.folder', { id: folder })).files).toHaveLength(1);
    for (const who of [adult, teen]) await refused(run(who, 'documents.download', doc), 404);
  });
  it('keeps its yearly task to its owner', async () => {
    const c = await run(owner, 'contacts.create', { displayName: 'Secret Friend', visibility: 'only_me' });
    await run(owner, 'contacts.add_date', {
      contactId: c.id,
      kind: 'birthday',
      month: 6,
      day: 10,
      taskTitle: 'Card for Secret Friend',
      taskLeadDays: 5,
    });
    await dailyRound(owner.householdId, '2027-06-08');
    const has = async (who: Ctx) => (await run(who, 'tasks.list', { view: 'everyone', search: 'Secret Friend' })).total;
    expect([await has(owner), await has(adult)]).toEqual([1, 0]);
  });
});

describe('a Kid on a trip', () => {
  it('can change it, and its plans, but never delete it', async () => {
    const trip = await run(owner, 'trips.create', { name: 'Lake' });
    await run(kid, 'trips.update', { id: trip.id, name: 'Lake house' });
    const plan = await run(kid, 'trips.add_itinerary_item', {
      tripId: trip.id,
      day: '2027-07-01',
      kind: 'activity',
      title: 'Swim',
    });
    await run(kid, 'trips.remove_itinerary_item', { id: plan.id });
    await refused(run(kid, 'trips.delete', { id: trip.id }));
    await expect(
      as(kid, () => db().updateTable('trips').set({ deletedAt: new Date() }).where('id', '=', trip.id).execute()),
    ).rejects.toThrow(/not delete/);
    await expect(as(kid, () => db().deleteFrom('trips').where('id', '=', trip.id).execute())).rejects.toThrow(
      /not delete/,
    );
    expect((await run(owner, 'trips.get', trip)).name).toBe('Lake house');
    await run(owner, 'trips.delete', { id: trip.id });
  });
});

describe('access read once a transaction', () => {
  const level = (area: string) =>
    sql<{ level: string; role: string | null }>`select access_to(${area}) as level, current_member_role() as role`
      .execute(db())
      .then((r) => r.rows[0]!);
  it('answers each person’s own role, whatever the connection answered before', async () => {
    // A session-wide setting left on the connection, as a bug might leave one, is replaced for every area.
    await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      sql`select set_config('app_access.settings', 'all', false)`.execute(db()),
    );
    for (let i = 0; i < 5; i++) expect(await as(kid, () => level('settings'))).toEqual({ level: 'none', role: 'kid' });
    expect(await as(owner, () => level('settings'))).toEqual({ level: 'all', role: 'owner' });
    expect(await system(() => level('settings'))).toEqual({ level: 'none', role: null });
  });
  it('narrows an agent to its areas, and gives a person who is gone nothing', async () => {
    const agent = await agentFor(owner, ['tasks:read']);
    const asAgent = <T>(fn: () => Promise<T>) =>
      withScope(
        { kind: 'member', householdId: owner.householdId, memberId: owner.memberId, agentScopes: agent.agent!.scopes },
        fn,
      );
    expect((await asAgent(() => level('tasks'))).level).toBe('view');
    expect((await asAgent(() => level('trips'))).level).toBe('none');
    const gone = await addMember(owner, 'Gone', 'adult');
    await system(() =>
      db().updateTable('members').set({ deletedAt: new Date() }).where('id', '=', gone.memberId).execute(),
    );
    expect(await as(gone, () => level('tasks'))).toEqual({ level: 'none', role: null });
  });
});
describe('the database, not only the code,', () => {
  const asAgent = <T>(a: Ctx, fn: () => Promise<T>): Promise<T> =>
    withScope({ kind: 'member', householdId: a.householdId, memberId: a.memberId, agentScopes: a.agent!.scopes }, fn);
  it('keeps an agent from deciding approvals, or changing its own setup', async () => {
    const who = await fresh(teen),
      agent = await agentFor(who),
      t = await run(owner, 'trips.create', { name: 'Asked' });
    const asked = await run(agent, 'trips.delete', { id: t.id });
    const decide = (fn: <T>(f: () => Promise<T>) => Promise<T>) =>
      fn(() =>
        db()
          .updateTable('approvals')
          .set({ status: 'approved' })
          .where('id', '=', asked.approvalId)
          .returning('id')
          .execute(),
      );
    expect(await decide((f) => asAgent(agent, f))).toEqual([]);
    expect(await decide((f) => as(who, f))).toEqual([]);
    expect(
      await asAgent(agent, () =>
        db()
          .updateTable('agentActivity')
          .set({ outcome: 'approved' })
          .where('memberId', '=', who.memberId)
          .returning('id')
          .execute(),
      ),
    ).toEqual([]);
    const reader = await agentFor(who, ['tasks:read']);
    expect(
      await asAgent(reader, () =>
        db()
          .updateTable('mcpClients')
          .set({ scopes: ['settings:write'] })
          .where('id', '=', reader.agent!.clientId)
          .returning('id')
          .execute(),
      ),
    ).toEqual([]);
    expect(
      await asAgent(reader, () =>
        db()
          .updateTable('agents')
          .set({ name: 'Renamed' })
          .where('memberId', '=', who.memberId)
          .returning('id')
          .execute(),
      ),
    ).toEqual([]);
    expect(
      await asAgent(reader, () =>
        db().updateTable('members').set({ name: 'Renamed' }).where('id', '=', who.memberId).returning('id').execute(),
      ),
    ).toEqual([]);
    expect(
      await as(who, () =>
        db().updateTable('members').set({ name: 'Tam' }).where('id', '=', who.memberId).returning('id').execute(),
      ),
    ).toHaveLength(1);
    expect(
      await as(owner, () =>
        db()
          .updateTable('approvals')
          .set({ status: 'declined' })
          .where('id', '=', asked.approvalId)
          .returning('id')
          .execute(),
      ),
    ).toHaveLength(1);
  });
  it('keeps categories to who the household lets edit them, and a hidden one to whoever added it', async () => {
    const hidden = await run(owner, 'categories.create', { name: 'Gifts', visibility: 'owner' });
    await expect(
      as(adult, () =>
        db().updateTable('taskCategories').set({ visibility: 'everyone' }).where('id', '=', hidden.id).execute(),
      ),
    ).rejects.toThrow(/Only the person/);
    expect(
      await as(adult, () =>
        db().updateTable('taskCategories').set({ icon: 'gift' }).where('id', '=', hidden.id).returning('id').execute(),
      ),
    ).toHaveLength(1);
    expect(
      await as(teen, () =>
        db().updateTable('taskCategories').set({ icon: 'star' }).where('id', '=', hidden.id).returning('id').execute(),
      ),
    ).toEqual([]);
    await expect(
      asAgent(await agentFor(adult, ['tasks:write']), () =>
        db().insertInto('taskCategories').values({ name: 'Agent made', rank: 'zz' }).execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await run(owner, 'categories.update', { id: hidden.id, visibility: 'everyone' });
  });
});

describe('deleting an item with its files', () => {
  it('takes what the person may delete, keeps the rest, and never stops retention', async () => {
    const trip = await run(owner, 'trips.create', { name: 'Coast' }),
      project = await run(owner, 'projects.create', { name: 'Deck' });
    const ticket = await run(owner, 'documents.upload', file('ticket.pdf', { for: { type: 'trip', id: trip.id } }));
    const plan = await run(owner, 'documents.upload', file('plan.pdf', { for: { type: 'project', id: project.id } }));
    const secret = await run(
      adult,
      'documents.upload',
      file('gift.pdf', { for: { type: 'project', id: project.id }, visibility: 'only_me' }),
    );
    await run(owner, 'documents.create_folder', {
      name: 'Empty inside',
      parentId: (await run(owner, 'projects.get', project)).folder.id,
    });
    await run(teen, 'trips.delete', { id: trip.id, files: 'delete' });
    await run(owner, 'projects.delete', { id: project.id, files: 'delete' });
    expect((await run(owner, 'documents.download', ticket)).name).toBe('ticket.pdf');
    expect((await run(adult, 'documents.download', secret)).name).toBe('gift.pdf');
    await refused(run(owner, 'documents.download', plan), 404);
    const long = new Date(Date.now() - 40 * 86_400_000);
    await system(async () => {
      for (const t of ['trips', 'projects', 'documents', 'folders'] as const)
        await db().updateTable(t).set({ deletedAt: long }).where('deletedAt', 'is not', null).execute();
    });
    await retention(owner.householdId);
    expect(
      await system(async () => [
        (await db().selectFrom('trips').select('id').where('deletedAt', 'is not', null).execute()).length,
        (await db().selectFrom('projects').select('id').where('deletedAt', 'is not', null).execute()).length,
        (await db().selectFrom('documents').select('id').where('deletedAt', 'is not', null).execute()).length,
      ]),
    ).toEqual([0, 0, 0]);
  });
  it('won’t strand someone’s private file in a deleted folder', async () => {
    const f = await run(owner, 'documents.create_folder', { name: 'Shared' });
    const mine = await run(adult, 'documents.upload', file('mine.pdf', { folderId: f.id, visibility: 'only_me' }));
    await run(owner, 'documents.delete_folder', f);
    const { files } = await run(adult, 'documents.list', { place: 'loose' });
    expect(files.find((x: any) => x.id === mine.id)).toMatchObject({ visibility: 'only_me', folderId: null });
    await refused(run(owner, 'documents.download', mine), 404);
  });
});

describe('the daily round', () => {
  it('tells everyone who can see a shared contact of its dates, and only the owner of a private one', async () => {
    const add = async (displayName: string, visibility: string, more: object = {}) => {
      const c = await run(adult, 'contacts.create', { displayName, visibility });
      await run(adult, 'contacts.add_date', {
        contactId: c.id,
        kind: 'birthday',
        month: 9,
        day: 9,
        dayOfNudge: true,
        notifyDaysBefore: 7,
        ...more,
      });
    };
    await add('Shared Sue', 'everyone');
    await add('Private Pat', 'only_me');
    await add('Private Pam', 'only_me', { remindMemberIds: [owner.memberId] });
    await add('Chosen Cho', 'everyone', { remindMemberIds: [teen.memberId, kid.memberId] });
    await add('Kids Kim', 'everyone', { remindMemberIds: [kid.memberId] });
    const told = async (title: string) => {
      const rows = await system(() =>
        db().selectFrom('notifications').select('memberId').where('title', '=', title).execute(),
      );
      return rows.map((r) => r.memberId).sort();
    };
    const all = [owner.memberId, adult.memberId, teen.memberId].sort();
    await dailyRound(owner.householdId, '2027-09-02');
    await dailyRound(owner.householdId, '2027-09-09');
    for (const title of [(n: string) => `${n}’s birthday is in 7 days`, (n: string) => `Today is ${n}’s birthday`]) {
      // A Kid can't open shared contacts, so is told of none.
      expect(await told(title('Shared Sue'))).toEqual(all);
      expect(await told(title('Private Pat'))).toEqual([adult.memberId]);
      expect(await told(title('Private Pam'))).toEqual([adult.memberId]);
      expect(await told(title('Chosen Cho'))).toEqual([teen.memberId]);
      expect(await told(title('Kids Kim'))).toEqual(all);
    }
  });
  it('tells nobody of a private contact’s dates once its owner’s role can’t open it', async () => {
    const was = await addMember(owner, 'Was a teen', 'teen'),
      c = await run(was, 'contacts.create', { displayName: 'Hidden Hal', visibility: 'only_me' });
    await run(was, 'contacts.add_date', { contactId: c.id, kind: 'birthday', month: 9, day: 20, dayOfNudge: true });
    await setRole(was, 'kid');
    await dailyRound(owner.householdId, '2027-09-20');
    const told = await system(() =>
      db().selectFrom('notifications').select('id').where('title', 'like', '%Hidden Hal%').execute(),
    );
    expect(told).toEqual([]);
    await run(owner, 'members.remove', { id: was.memberId });
  });
  it('refuses reminders for strangers, survives a bad row, and leaves removed people alone', async () => {
    const c = await run(owner, 'contacts.create', { displayName: 'Uncle Bo' }),
      nobody = '019b0000-0000-7000-8000-000000000000';
    await refused(
      run(teen, 'contacts.add_date', {
        contactId: c.id,
        kind: 'birthday',
        month: 8,
        day: 8,
        remindMemberIds: [nobody],
      }),
      400,
    );
    const gone = await addMember(owner, 'Gone', 'adult');
    const d = await run(owner, 'contacts.add_date', {
      contactId: c.id,
      kind: 'birthday',
      month: 8,
      day: 8,
      dayOfNudge: true,
      remindMemberIds: [gone.memberId, adult.memberId],
    });
    await run(owner, 'members.remove', { id: gone.memberId });
    await system(() =>
      db()
        .updateTable('contactDates')
        .set({ remindMemberIds: [nobody, gone.memberId, adult.memberId] })
        .where('id', '=', d.id)
        .execute(),
    );
    await dailyRound(owner.householdId, '2027-08-08');
    expect(
      (
        await system(() =>
          db().selectFrom('notifications').select('memberId').where('title', 'like', '%Uncle Bo%').execute(),
        )
      ).map((n) => n.memberId),
    ).toEqual([adult.memberId]);
  });
});

describe('a connection given one area, to read', () => {
  it('can’t change anything, or read another area, through any action without an area of its own', async () => {
    const agent = await agentFor(owner, ['trips:read']);
    const c = await run(owner, 'contacts.create', { displayName: 'Zed' }),
      cat = (await run(owner, 'categories.list'))[0].id,
      other = (await run(owner, 'categories.list'))[1].id;
    const date = await run(owner, 'contacts.add_date', { contactId: c.id, kind: 'birthday', month: 1, day: 2 });
    const org = await run(owner, 'contacts.create', { displayName: 'Zed Co', kind: 'organization' });
    const type = (await run(owner, 'contacts.list_relationship_types'))[0].id;
    const method = await run(owner, 'contacts.add_method', { contactId: c.id, kind: 'phone', value: '555 0100' });
    const address = await run(owner, 'contacts.add_address', { contactId: c.id, city: 'Folly Beach' });
    const job = await run(owner, 'contacts.add_job', { contactId: c.id, organizationId: org.id });
    const note = await run(owner, 'contacts.add_note', { contactId: c.id, body: 'Met at the market' });
    const doc = await run(owner, 'contacts.attach_document', {
      contactId: c.id,
      kind: 'other',
      sourceUrl: 'https://example.com/card',
    });
    const rel = await run(owner, 'contacts.relate', { fromContactId: c.id, toContactId: org.id, typeId: type });
    const on = { type: 'trip', id: (await run(owner, 'trips.create', { name: 'Zed trip' })).id },
      project = { type: 'project', id: (await run(owner, 'projects.create', { name: 'Zed project' })).id },
      link = await run(owner, 'links.add', { on, url: 'https://example.com/zed' });
    await run(owner, 'links.put_on', { id: link.id, on: project });
    const inputs: Record<string, unknown> = {
      'links.add': { on, url: 'https://example.com/x' },
      'links.put_on': { id: link.id, on },
      'links.update': { id: link.id, title: 'x' },
      'links.take_off': { id: link.id, from: on },
      'contacts.merge': { keepId: org.id, mergeId: c.id },
      'contacts.add_method': { contactId: c.id, kind: 'email', value: 'zed@example.com' },
      'contacts.update_method': { id: method.id, label: 'Mobile' },
      'contacts.remove_method': { id: method.id },
      'contacts.add_address': { contactId: c.id, city: 'x' },
      'contacts.update_address': { id: address.id, city: 'x' },
      'contacts.remove_address': { id: address.id },
      'contacts.add_job': { contactId: c.id, organizationId: org.id },
      'contacts.update_job': { id: job.id, jobTitle: 'x' },
      'contacts.remove_job': { id: job.id },
      'contacts.add_note': { contactId: c.id, body: 'x' },
      'contacts.update_note': { id: note.id, body: 'x' },
      'contacts.remove_note': { id: note.id },
      'contacts.attach_document': { contactId: c.id, kind: 'other', sourceUrl: 'https://example.com/x' },
      'contacts.update_document': { id: doc.id, title: 'x' },
      'contacts.detach_document': { id: doc.id },
      'contacts.relate': { fromContactId: org.id, toContactId: c.id, typeId: type },
      'contacts.update_relationship': { id: rel.id, notes: 'x' },
      'contacts.unrelate': { id: rel.id },
      'family.update_profile': { id: owner.memberId, phone: '1' },
      'contacts.create': { displayName: 'x' },
      'contacts.update': { id: c.id, displayName: 'x' },
      'contacts.delete': { id: c.id },
      'contacts.set_photo': { id: c.id, imageBase64: null },
      'contacts.add_date': { contactId: c.id, kind: 'anniversary', month: 1, day: 1 },
      'contacts.update_date': { id: date.id, day: 3 },
      'contacts.remove_date': { id: date.id },
      'dates.draft_message': { id: date.id, message: 'x' },
      'dates.mark_wished': { id: date.id },
      'categories.create': { name: 'x' },
      'categories.update': { id: cat, name: 'x' },
      'categories.rank': { id: cat, after: null },
      'categories.delete': { id: cat, moveTo: other },
      'notifications.mark_read': {},
    };
    const writes = Object.entries(actions)
      .filter(([, a]) => a.area === null && a.effect !== 'read' && a.mcp === 'open')
      .map(([n]) => n);
    expect(Object.keys(inputs).sort()).toEqual(writes.sort());
    const approved = { ...agent, approved: { memberId: owner.memberId, adult: true, reason: '' } };
    for (const n of writes)
      await expect(run(approved, n, inputs[n]), n).rejects.toMatchObject({ status: expect.toBeOneOf([403, 404]) });
    for (const [n, i] of [
      ['family.get', { id: owner.memberId }],
      ['categories.list', {}],
      ['contacts.list', {}],
      ['dates.upcoming', {}],
    ] as const)
      await refused(run(agent, n, i));
    await system(async () => {
      for (const area of ['family', 'private_contacts', 'trips'] as const)
        await notify([owner.memberId], { kind: 'test', title: area, area });
    });
    const titles = async (who: Ctx) =>
      (await run(who, 'notifications.list')).notifications
        .filter((n: { kind: string }) => n.kind === 'test')
        .map((n: { title: string }) => n.title)
        .sort();
    expect([await titles(agent), await titles(owner)]).toEqual([['trips'], ['family', 'private_contacts', 'trips']]);
  });
  it('is held to reading by the database too, where the person’s own access is “own”', async () => {
    const c = await run(owner, 'contacts.create', { displayName: 'Own', visibility: 'only_me' });
    const changed = await withScope(
      {
        kind: 'member',
        householdId: owner.householdId,
        memberId: owner.memberId,
        agentScopes: ['private_contacts:read'],
      },
      () =>
        db().updateTable('contacts').set({ displayName: 'Changed' }).where('id', '=', c.id).returning('id').execute(),
    );
    expect(changed).toEqual([]);
  });
  it('reads IDs and profiles with Family to read', async () => {
    await run(owner, 'ids.create', {
      memberId: adult.memberId,
      type: 'passport',
      number: 'P1234567',
      expiresOn: '2031-01-01',
    });
    const agent = await agentFor(owner, ['family:read']);
    expect(await run(agent, 'family.list_ids', { memberId: adult.memberId })).toMatchObject([
      { type: 'passport', expiresOn: '2031-01-01' },
    ]);
    expect((await run(agent, 'family.get', { id: adult.memberId })).name).toBe('Ash');
  });
});

describe('profiles and settings', () => {
  it('show to the person and to whoever has Family, in the database itself', async () => {
    await run(owner, 'family.update_profile', { id: teen.memberId, allergies: 'Peanuts', name: 'Tam' });
    const seen = (who: Ctx) => as(who, () => db().selectFrom('memberProfiles').select('allergies').execute());
    expect([(await seen(kid)).length, (await seen(teen)).length, (await seen(adult)).length]).toEqual([0, 1, 1]);
    expect((await run(teen, 'family.get', { id: teen.memberId })).allergies).toBe('Peanuts');
    expect(await as(kid, () => db().updateTable('households').set({ name: 'Mine' }).returning('id').execute())).toEqual(
      [],
    );
  });
  it('refuse a time zone PostgreSQL reads differently, at setup and later', async () => {
    for (const timeZone of ['Mars/Base', '+05:30']) {
      await refused(run(owner, 'settings.update', { timeZone }), 400);
      await expect(
        setup({ code: setupCode(), household: 'x', timeZone, name: 'x', username: 'xavier', password: PASSWORD }),
      ).rejects.toThrow();
    }
  });
  it('never put a date on a Social Security card, which a calendar would show an agent', async () => {
    const { id } = await run(owner, 'ids.create', {
      memberId: owner.memberId,
      type: 'social_security',
      number: '123-45-6789',
    });
    await refused(run(owner, 'ids.update', { id, expiresOn: '2027-01-01' }), 400);
  });
});

describe('hidden categories', () => {
  it('are opened only by who made them, and not by an agent without its person’s yes', async () => {
    const cat = await run(owner, 'categories.create', { name: 'Surprises', visibility: 'owner' }),
      open = (await run(owner, 'categories.list'))[0].id;
    const task = await run(owner, 'tasks.create', { title: 'Party for Ash', categoryId: cat.id });
    await refused(run(adult, 'categories.update', { id: cat.id, visibility: 'everyone' }));
    const agent = await agentFor(owner);
    for (const [n, i] of [
      ['categories.update', { id: cat.id, visibility: 'everyone' }],
      ['tasks.update', { id: task.id, categoryId: open }],
    ] as const)
      expect((await run(agent, n, i)).status, n).toBe('pending_approval');
    await refused(run(adult, 'tasks.get', task), 404);
  });
  it('are put in order one at a time', async () => {
    await Promise.all(['Q1', 'Q2', 'Q3', 'Q4'].map((name) => run(owner, 'categories.create', { name })));
    const ranks = await as(owner, () => db().selectFrom('taskCategories').select('rank').execute());
    expect(new Set(ranks.map((r) => r.rank)).size).toBe(ranks.length);
  });
});

describe('the security log', () => {
  it('records what people delete', async () => {
    const t = await run(adult, 'tasks.create', { title: 'Gone soon' });
    await run(adult, 'tasks.delete', { id: t.id });
    const log = await run(owner, 'audit.list', { limit: 20 });
    expect(
      log.find(
        (l: { event: string; detail: { action?: string; id?: string } }) =>
          l.event === 'item.deleted' && l.detail.id === t.id,
      ),
    ).toMatchObject({ detail: { action: 'tasks.delete' }, memberName: 'Ash' });
  });
});

describe('a Teen’s agent', () => {
  it('asks the Teen, not the adults, about the Teen’s private things', async () => {
    const agent = await agentFor(teen);
    const c = await run(teen, 'contacts.create', { displayName: 'Crush', visibility: 'only_me' });
    expect(
      (
        await run(agent, 'contacts.add_date', {
          contactId: c.id,
          kind: 'other',
          month: 2,
          day: 14,
          label: 'First date',
        })
      ).id,
    ).toBeTruthy();
    const share = await run(agent, 'contacts.update', { id: c.id, visibility: 'everyone' });
    expect(share.message).toContain('Tam');
    expect(JSON.stringify(await run(adult, 'approvals.list'))).not.toContain(c.id);
    await refused(decideApproval(adult, share.approvalId, true), 404);
    await decideApproval(teen, share.approvalId, true);
    expect((await run(adult, 'contacts.get', { id: c.id })).displayName).toBe('Crush');
  });
  it('keeps what it asked to do sealed, showing only a short summary', async () => {
    const agent = await agentFor(teen),
      c = await run(owner, 'trips.create', { name: 'Shared trip' });
    const asked = await run(
      agent,
      'documents.upload',
      file('diary.pdf', { for: { type: 'trip', id: c.id }, visibility: 'everyone' }),
    );
    expect(asked.status).toBe('pending_approval');
    const row = await system(() =>
      db().selectFrom('approvals').selectAll().where('id', '=', asked.approvalId).executeTakeFirstOrThrow(),
    );
    const bytes = Buffer.from('%PDF-1.7 diary.pdf').toString('base64');
    expect(JSON.stringify(row)).not.toContain(bytes);
    expect(JSON.stringify(row)).not.toContain('diary.pdf');
    const shown = (await run(adult, 'approvals.list')).find((a: { id: string }) => a.id === asked.approvalId);
    expect(shown.details).toEqual(
      expect.arrayContaining([
        ['Name', '“diary.pdf”'],
        ['For', '“Shared trip” (trip)'],
        ['Visibility', 'everyone in the household'],
        ['Content', 'a file of 1 KB'],
      ]),
    );
    expect(JSON.stringify(shown)).not.toContain(bytes);
    expect(JSON.stringify(shown)).not.toContain('Sealed');
    await decideApproval(adult, asked.approvalId, true);
    expect((await run(owner, 'trips.get', { id: c.id })).folder).toBeTruthy();
  });
  it('can’t give someone else a task by changing one', async () => {
    const agent = await agentFor(teen),
      t = await run(agent, 'tasks.create', { title: 'Mine' });
    expect((await run(agent, 'tasks.update', { id: t.id, assigneeId: adult.memberId })).status).toBe(
      'pending_approval',
    );
    expect((await run(agent, 'tasks.update', { id: t.id, title: 'Still mine' })).ok).toBe(true);
  });
  it('is who it is when the answer comes: a role that changed since asks again', async () => {
    const sam = await addMember(owner, 'Sam', 'adult'),
      agent = await agentFor(sam),
      t = await run(owner, 'trips.create', { name: 'Kept' });
    const asked = await run(agent, 'trips.delete', { id: t.id });
    await setRole(sam, 'teen');
    await refused(decideApproval(await fresh(sam), asked.approvalId, true), 409);
    expect((await run(owner, 'trips.get', t)).name).toBe('Kept');
  });
});

describe('a role that may only look', () => {
  const level = (role: string, area: string, l: string) => run(owner, 'settings.set_access', { role, area, level: l });
  it('can’t delete files with an item, or mark dates', async () => {
    await level('teen', 'documents', 'view');
    await level('teen', 'shared_contacts', 'view');
    const who = await fresh(teen),
      trip = await run(owner, 'trips.create', { name: 'View' });
    const doc = await run(owner, 'documents.upload', file('view.pdf', { for: { type: 'trip', id: trip.id } }));
    await run(who, 'trips.delete', { id: trip.id, files: 'delete' });
    expect((await run(owner, 'documents.download', doc)).name).toBe('view.pdf');
    const c = await run(owner, 'contacts.create', { displayName: 'Looked at' }),
      d = await run(owner, 'contacts.add_date', { contactId: c.id, kind: 'birthday', month: 3, day: 3 });
    for (const [n, i] of [
      ['dates.mark_wished', { id: d.id }],
      ['dates.draft_message', { id: d.id, message: 'x' }],
    ] as const)
      await refused(run(who, n, i));
    expect(
      await as(who, () =>
        db().updateTable('contactDates').set({ day: 4 }).where('id', '=', d.id).returning('id').execute(),
      ),
    ).toEqual([]);
    await level('teen', 'documents', 'own');
    await level('teen', 'shared_contacts', 'all');
  });
  it('sees that a receipt is there without seeing the receipt', async () => {
    const p = await run(owner, 'purchases.create', { item: 'Kettle' });
    await run(owner, 'documents.upload', file('kettle.pdf', { kind: 'receipt', for: { type: 'purchase', id: p.id } }));
    expect((await run(teen, 'purchases.list', { search: 'Kettle' })).purchases[0].hasReceipt).toBe(true);
  });
});

describe('repeating tasks', () => {
  it('keep links the person finishing them can’t see, and the 31st', async () => {
    const p = await run(owner, 'purchases.create', { item: 'Furnace' });
    const t = await run(owner, 'tasks.create', {
      title: 'Filter',
      assigneeId: kid.memberId,
      dueOn: '2027-01-31',
      repeat: { unit: 'month' },
      links: [
        { type: 'purchase', id: p.id },
        { type: 'person', id: kid.memberId },
      ],
    });
    const feb = await run(kid, 'tasks.complete', t),
      mar = await run(kid, 'tasks.complete', { id: feb.nextId });
    expect([feb.nextDueOn, mar.nextDueOn]).toEqual(['2027-02-28', '2027-03-31']);
    expect((await run(owner, 'tasks.get', { id: mar.nextId })).links).toHaveLength(2);
  });
});

describe('uploads and devices', () => {
  it('leave nothing on disk when refused', async () => {
    const count = async () =>
        (await readdir(config().FILES_PATH, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).length,
      before = await count();
    await refused(run(teen, 'documents.upload', file('no.pdf', { visibility: 'adults' })));
    expect(await count()).toBe(before);
  });
  it('leave nothing on disk when the change rolls back, and keep a photo until its change is saved', async () => {
    const count = async () =>
        (await readdir(config().FILES_PATH, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).length,
      before = await count();
    const { addDocument } = await import('../actions/library.ts'),
      file = await prepareUpload(owner, Buffer.from('%PDF-1.7 gone'));
    await expect(
      as(owner, async () => {
        await addDocument(owner, { name: 'gone.pdf' }, file);
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await count()).toBe(before);
    const png = (
      await sharp({ create: { width: 40, height: 40, channels: 3, background: 'red' } })
        .png()
        .toBuffer()
    ).toString('base64');
    const c = await run(owner, 'contacts.create', { displayName: 'Pictured' });
    await run(owner, 'contacts.set_photo', { id: c.id, imageBase64: png });
    const withPhoto = await count();
    await expect(
      as(owner, async () => {
        await registry['contacts.set_photo']!.run(owner, { id: c.id, imageBase64: null } as never, null);
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await count()).toBe(withPhoto);
    await run(owner, 'contacts.set_photo', { id: c.id, imageBase64: null });
    expect(await count()).toBe(withPhoto - 1);
  });
  it('take many pictures at once', async () => {
    const png = (
      await sharp({ create: { width: 60, height: 60, channels: 3, background: 'blue' } })
        .png()
        .toBuffer()
    ).toString('base64');
    expect(
      await Promise.all(
        Array.from({ length: 6 }, (_, i) => run(owner, 'documents.upload', { name: `p${i}.png`, contentBase64: png })),
      ),
    ).toHaveLength(6);
  });
  it('wait in their person’s own line, which only gets so long', async () => {
    const png = await sharp({ create: { width: 1500, height: 1500, channels: 3, background: 'blue' } })
      .png()
      .toBuffer();
    const mine = Array.from({ length: 30 }, () => prepareUpload(owner, png)),
      theirs = prepareUpload(adult, png);
    const all = await Promise.allSettled(mine);
    expect((await theirs).mime).toBe('image/png');
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(22);
    for (const r of all) if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 503, code: 'BUSY' });
  });
  it('are opened only for a client that may save them, and can be approved again when the server was busy', async () => {
    const reader = await agentFor(owner, ['shared_contacts:read']);
    await refused(run(reader, 'contacts.set_photo', { id: crypto.randomUUID(), imageBase64: 'AAAA' }));
    const png = await sharp({ create: { width: 1500, height: 1500, channels: 3, background: 'red' } })
        .png()
        .toBuffer(),
      { id } = await run(owner, 'contacts.create', { displayName: 'Shared face' }),
      asked = await run(await agentFor(teen), 'contacts.set_photo', { id, imageBase64: png.toString('base64') });
    const large = await sharp({ create: { width: 3500, height: 3500, channels: 3, background: 'red' } })
        .png()
        .toBuffer(),
      line = Array.from({ length: 22 }, () => prepareUpload(teen, large));
    await expect(decideApproval(owner, asked.approvalId, true)).rejects.toMatchObject({ code: 'BUSY' });
    await Promise.all(line);
    expect(await decideApproval(owner, asked.approvalId, true)).toEqual({ status: 'approved' });
  });
  // The approval takes the first connection, its agent the second and its work the third.
  it.each([2, 3])('can be approved again when connection %i was never free', async (n) => {
    const { id } = await run(owner, 'contacts.create', { displayName: 'Busy' }),
      asked = await run(await agentFor(teen), 'contacts.update', { id, displayName: 'Busier' });
    const connect = pool.connect.bind(pool),
      none = () => Promise.reject(new Error('timeout exceeded when trying to connect')),
      spy = vi.spyOn(pool, 'connect');
    for (let i = 1; i < n; i++) spy.mockImplementationOnce(connect);
    // That one, and the next: writing down how it went.
    spy.mockImplementationOnce(none).mockImplementationOnce(none);
    try {
      await expect(decideApproval(owner, asked.approvalId, true)).rejects.toMatchObject({ status: 503, code: 'BUSY' });
    } finally {
      spy.mockRestore();
    }
    expect(await decideApproval(owner, asked.approvalId, true)).toEqual({ status: 'approved' });
  });
  it('stays answered when how it went was saved, and somebody approved it again before that was known', async () => {
    const { id } = await run(owner, 'contacts.create', { displayName: 'Lost answer' }),
      asked = await run(await agentFor(teen), 'contacts.update', { id, displayName: 'Found answer' });
    const connect = pool.connect.bind(pool),
      spy = vi.spyOn(pool, 'connect');
    let again: Promise<{ status: string }> | undefined;
    spy
      .mockImplementationOnce(connect)
      .mockImplementationOnce(() => Promise.reject(new Error('timeout exceeded when trying to connect')))
      .mockImplementationOnce(async () => {
        const client = await connect(),
          query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        client.query = (async (...a: unknown[]) => {
          const done = await query(...a);
          if (!/^commit$/i.test(String((a[0] as { text?: string }).text ?? a[0]))) return done;
          client.query = query as never;
          again = decideApproval(owner, asked.approvalId, true);
          await again;
          throw new Error('Connection terminated unexpectedly');
        }) as never;
        return client;
      });
    try {
      await expect(decideApproval(owner, asked.approvalId, true)).rejects.toMatchObject({ code: 'BUSY' });
    } finally {
      spy.mockRestore();
    }
    expect(await again).toEqual({ status: 'approved' });
    const row = await system(() =>
      db().selectFrom('approvals').select('status').where('id', '=', asked.approvalId).executeTakeFirstOrThrow(),
    );
    expect(row.status).toBe('approved');
  });
  it('send a shared device’s notices to whoever turned them on last', async () => {
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'x', auth: 'y' } };
    await run(owner, 'notifications.subscribe', { subscription });
    await run(adult, 'notifications.subscribe', { subscription });
    const who = () =>
      system(async () =>
        (await db().selectFrom('pushSubscriptions').select('memberId').execute()).map((s) => s.memberId),
      );
    expect(await who()).toEqual([adult.memberId]);
    await run(adult, 'notifications.unsubscribe', { endpoint: subscription.endpoint });
    expect(await who()).toEqual([]);
  });
  it('go to a person’s newest devices, at a push service’s usual address', async () => {
    const at = (endpoint: string) => ({ subscription: { endpoint, keys: { p256dh: 'x', auth: 'y' } } });
    for (const bad of ['https://fcm.googleapis.com:8443/fcm/send/abc', 'nope'])
      await refused(run(adult, 'notifications.subscribe', at(bad)), 400);
    await run(owner, 'notifications.subscribe', at('https://fcm.googleapis.com/fcm/send/mine'));
    for (let i = 0; i < 22; i++)
      await run(adult, 'notifications.subscribe', at(`https://fcm.googleapis.com/fcm/send/${i}`));
    const on = async (who: Ctx, i: number | string) =>
      (await run(who, 'notifications.subscribed', { endpoint: `https://fcm.googleapis.com/fcm/send/${i}` })).on;
    expect([await on(adult, 0), await on(adult, 1), await on(adult, 2), await on(adult, 21)]).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(await on(owner, 'mine')).toBe(true);
  });
  it('outlive a connection the database ends while it is in use', async () => {
    const client = await pool.connect();
    await client.query("set idle_in_transaction_session_timeout = '50ms'");
    await client.query('begin');
    await new Promise((r) => setTimeout(r, 200));
    await expect(client.query('select 1')).rejects.toThrow();
    client.release(true);
    expect(await run(owner, 'tasks.list')).toBeTruthy();
  });
  it('nest folders only so deep', async () => {
    let parentId: string | undefined;
    for (let i = 1; i <= 20; i++)
      parentId = (
        await run(owner, 'documents.create_folder', { name: `Level ${i}`, ...(parentId ? { parentId } : {}) })
      ).id;
    await refused(run(owner, 'documents.create_folder', { name: 'Level 21', parentId }), 400);
  });
  it('take days within the years the app works in, and end a repeat that would pass them', async () => {
    await refused(run(owner, 'tasks.create', { title: 'Far', dueOn: '9999-12-31' }), 400);
    await refused(run(owner, 'tasks.create', { title: 'Old', dueOn: '1066-10-14' }), 400);
    const { id } = await run(owner, 'tasks.create', {
      title: 'Last',
      dueOn: '2200-12-31',
      repeat: { unit: 'year', every: 1 },
    });
    expect((await run(owner, 'tasks.complete', { id })).nextId ?? null).toBeNull();
  });
  it('answer a malformed OAuth resource as a bad request', async () => {
    const redirect_uri = 'http://localhost:1234/cb',
      { id } = await withAuth(() =>
        db()
          .insertInto('oauthClients')
          .values({ name: 'x', redirectUris: [redirect_uri] })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
    await refused(
      describeRequest(owner, {
        client_id: id,
        redirect_uri,
        response_type: 'code',
        code_challenge: 'x'.repeat(43),
        code_challenge_method: 'S256',
        resource: 'not a url',
      }),
      400,
    );
  });
});

describe('ending access', () => {
  const traces = (id: string) =>
    withAuth(async () => {
      let n = 0;
      const c = await db().selectFrom('credentials').selectAll().where('memberId', '=', id).executeTakeFirst();
      if (c?.username || c?.passwordHash || c?.pinHash || c?.totpSecretSealed) n++;
      for (const t of ['passkeys', 'recoveryCodes', 'invitations'] as const)
        n += (await db().selectFrom(t).select('memberId').where('memberId', '=', id).execute()).length;
      return n;
    });
  const join = async (who: Ctx, username: string) =>
    acceptInvite({ token: (await invite(owner, who.memberId)).url.split('#')[1]!, username, password: PASSWORD });
  it('for someone who becomes a Kid ends their password and any invitation', async () => {
    const lee = await addMember(owner, 'Lee', 'teen');
    await join(lee, 'leelee');
    await setRole(lee, 'kid');
    expect(await traces(lee.memberId)).toBe(0);
    await refused(signInWithPassword({ username: 'leelee', password: PASSWORD }), 401);
  });
  it('for someone removed outlasts a restore from before, and so does a lower role', async () => {
    const rae = await addMember(owner, 'Rae', 'teen'),
      jo = await addMember(owner, 'Jo', 'adult');
    await join(rae, 'raerae');
    const { generateHybridIdentity, identityToRecipient } = await import('age-encryption');
    const key = await generateHybridIdentity();
    await addRecipient(owner, { recipient: await identityToRecipient(key), label: 'Test' });
    const { fileName } = await createBackup(owner.householdId, 'manual');
    await run(owner, 'members.remove', { id: rae.memberId });
    await setRole(jo, 'teen');
    expect(await traces(rae.memberId)).toBe(0);
    await restoreBackup(backupPath(fileName), { key: { identities: [key] } });
    await refused(signInWithPassword({ username: 'raerae', password: PASSWORD }), 401);
    expect([await withAuth(() => loadCtx(rae.memberId)), (await fresh(jo)).role]).toEqual([null, 'teen']);
  });
});

describe('a wider scope inside a transaction', () => {
  const scope = async (): Promise<string> =>
    (await sql<{ s: string }>`select current_setting('app.scope') as s`.execute(db())).rows[0]!.s;
  it('goes back to the one it was opened in, however they nest or overlap', async () => {
    const seen = await as(owner, async () => {
      const inner = await elevate('system', async () => {
        await elevate('auth', scope);
        return scope();
      });
      await Promise.all([elevate('system', scope), elevate('system', scope)]);
      await elevate('system', () => Promise.reject(new Error('no'))).catch(() => undefined);
      return [inner, await scope()];
    });
    expect(seen).toEqual(['system', 'member']);
  });
});

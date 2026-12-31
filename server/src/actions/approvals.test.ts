import { beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import sharp from 'sharp';
import { registry } from './registry.ts';
import { addDocument } from './library.ts';
import { openRequest, runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { prepareUpload } from '../services/files.ts';
import { expireApprovals } from '../services/jobs.ts';
import { NAMED } from '../services/requests.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';

// What an agent asks to do is put to the right person, and says all of what it would do.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
/** Ask for something, and what whoever decides reads. Fails unless it waits for that person. */
async function asks(agent: Ctx, name: string, input: object, of: Ctx = owner) {
  const asked = await run(agent, name, input);
  expect(asked, name).toMatchObject({ status: 'pending_approval' });
  const shown = (await run(of, 'approvals.list')).find((a: { id: string }) => a.id === asked.approvalId);
  expect(shown, `${name} waits for ${of.memberName}`).toBeTruthy();
  return shown as { id: string; does: string; reason: string; details: [string, string][] };
}
const clear = () => system(() => db().updateTable('approvals').set({ status: 'declined' }).execute());
const png = async () =>
  (
    await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
  ).toString('base64');
const file = async (ctx: Ctx, input: object, name = 'note.pdf') => {
  const upload = await prepareUpload(ctx, Buffer.from(`%PDF-1.7 ${name}`));
  return as(ctx, () => addDocument(ctx, { name, ...input }, upload)) as Promise<{ id: string }>;
};
const contact = async (who: Ctx, displayName: string, more: object = {}): Promise<string> =>
  (await run(who, 'contacts.create', { displayName, ...more })).id;
const mine = { visibility: 'only_me' } as const;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Alex', 'adult');
  teen = await addMember(owner, 'Theo', 'teen');
  kid = await addMember(owner, 'Kit', 'kid');
});

describe('a request', () => {
  it('names what it is about, and gives everything that was sent', async () => {
    const agent = await agentFor(owner),
      id = await contact(owner, 'Dana Reyes');
    expect(await asks(agent, 'contacts.delete', { id })).toMatchObject({
      does: 'Delete a contact. Their tasks stay. A doctor on anyone’s health records can’t be deleted',
      details: [
        ['Contact', '“Dana Reyes” (contact)'],
        ['Files', 'keep'],
      ],
    });
    const hidden = await contact(owner, 'Kept quiet', mine);
    const share = await asks(agent, 'contacts.update', {
      id: hidden,
      firstName: 'A',
      middleName: 'B',
      lastName: 'C',
      prefix: 'D',
      suffix: 'E',
      nickname: 'F',
      notes: 'G',
      status: 'active',
      source: 'manual',
      isFavorite: true,
      phone: '555 0100',
      email: 'a@example.com',
      visibility: 'everyone',
    });
    expect(share.reason).toBe('Shows this private contact, with everything on it, to everyone.');
    expect(share.details.slice(0, 2)).toEqual([
      ['Contact', '“Kept quiet” (contact)'],
      ['Visibility', 'everyone in the household'],
    ]);
    expect(share.details).toHaveLength(14);
  });
  it('says how much of a list would go', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'projects.create', {
        name: 'Deck',
        webLinks: [
          { url: 'https://a.example/1', title: 'Plans' },
          { url: 'https://a.example/2', title: 'Wood' },
        ],
      });
    const asked = await asks(agent, 'projects.update', {
      id,
      webLinks: [{ url: 'https://a.example/1', title: 'Plans' }],
    });
    expect(asked.reason).toBe('Removes 1 of 2 links');
    expect(Object.fromEntries(asked.details)['Web links']).toContain('https://a.example/1');
    expect((await asks(agent, 'projects.update', { id, webLinks: [] })).details).toContainEqual(['Web links', 'none']);
  });
  it('keeps the agent’s words from looking like ours', async () => {
    const agent = await agentFor(owner),
      id = await contact(owner, 'Plain', mine);
    const asked = await asks(agent, 'contacts.update', {
      id,
      visibility: 'everyone',
      notes: `Fine\nVisibility: only the person\u202E${'x'.repeat(900)}`,
    });
    const notes = Object.fromEntries(asked.details)['Notes']!;
    expect(notes).toMatch(/^Fine Visibility: only the person x+… \(93\d characters in all\)$/);
  });
  it('tells an adult no name they can’t see', async () => {
    const agent = await agentFor(teen),
      crush = await contact(teen, 'Secret crush'),
      { id } = await run(owner, 'trips.create', { name: 'Lake' });
    expect(JSON.stringify(await asks(agent, 'trips.link_contact', { id, contactId: crush }, adult))).toContain('crush');
    // Made private since: whoever was asked before no longer reads who it is, and it isn't theirs to answer.
    await run(teen, 'contacts.update', { id: crush, ...mine });
    const [left] = await run(adult, 'approvals.list');
    expect(JSON.stringify(left)).not.toContain('crush');
    await refused(decideApproval(adult, left.id, true), 409);
    await asks(agent, 'trips.link_contact', { id, contactId: crush }, teen);
    await clear();
  });
  it('covers every table a tool can point at', async () => {
    const { rows } = await system(() =>
      sql<{ name: string }>`select c.table_name as name from information_schema.columns c
        where c.table_schema = 'public' and c.column_name = 'id' and exists (select 1 from information_schema.columns h
          where h.table_schema = 'public' and h.table_name = c.table_name and h.column_name = 'household_id')`.execute(
        db(),
      ),
    );
    // Joins, logs and settings: no tool takes the id of one.
    const UNNAMED = new Set(
      `agent_activity agents approvals approved_devices audit_log auto_routine_specs auto_service_parts auto_service_routines contact_tags date_wishes document_links files_to_reseal health_deleted_import_keys health_device_connections health_document_links health_exercises health_imported_records health_loinc health_readings health_workout_exercises health_workouts journal_declined journal_entries journal_reviews journals mcp_clients member_health_access milestone_members part_stores project_autos project_contacts project_members project_purchases project_rooms project_trips push_subscriptions role_access routine_parts task_autos task_contacts task_parts task_people task_projects task_purchases task_ranks task_rooms task_trips task_waits trip_contacts trip_members web_links`.split(
        /\s+/,
      ),
    );
    expect(rows.map((r) => r.name).filter((t) => !(t in NAMED) && !UNNAMED.has(t))).toEqual([]);
    expect([...UNNAMED].filter((t) => t in NAMED || !rows.some((r) => r.name === t))).toEqual([]);
  });
});

describe('an agent', () => {
  it('that sends the same request again is told of the one there, and can’t fill the list', async () => {
    const who = await addMember(owner, 'Busy', 'adult'),
      agent = await agentFor(who),
      ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push((await run(who, 'tasks.create', { title: `Task ${i}` })).id);
    const first = await run(agent, 'tasks.delete', { id: ids[0] });
    expect((await run(agent, 'tasks.delete', { id: ids[0] })).approvalId).toBe(first.approvalId);
    await Promise.allSettled(ids.slice(1).map((id) => run(agent, 'tasks.delete', { id })));
    expect(await run(who, 'approvals.list')).toHaveLength(20);
    await refused(run(agent, 'tasks.delete', { id: crypto.randomUUID() }), 404);
    await expect(run(agent, 'trips.delete', { id: ids[20] })).rejects.toMatchObject({
      status: 429,
      code: 'TOO_MANY_REQUESTS',
    });
    // Another person's agent isn't held up by it.
    const { id } = await run(owner, 'tasks.create', { title: 'Other' });
    await asks(await agentFor(owner), 'tasks.delete', { id });
  });
  it('that is disconnected or turned off leaves nothing waiting', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'tasks.create', { title: 'Stays' });
    await clear();
    await asks(agent, 'tasks.delete', { id });
    await run(owner, 'agents.disconnect', { id: agent.agent!.clientId });
    expect(await run(owner, 'approvals.list')).toEqual([]);
    const other = await agentFor(owner);
    await asks(other, 'tasks.delete', { id });
    expect((await run(owner, 'notifications.list')).waiting).toBe(1);
    expect(await run(other, 'notifications.list')).not.toHaveProperty('waiting');
    await run(owner, 'agents.save', { memberId: owner.memberId, name: 'Off', enabled: false });
    expect(await run(owner, 'approvals.list')).toEqual([]);
    expect((await run(owner, 'notifications.list')).waiting).toBe(0);
    const again = await agentFor(owner);
    await asks(again, 'tasks.delete', { id });
    // However else a connection ended, the clock finds it.
    await system(() => db().updateTable('agents').set({ enabled: false }).where('id', '=', again.agent!.id).execute());
    expect(await expireApprovals(owner.householdId)).toBe(1);
    await agentFor(owner);
  });
});

describe('sharing', () => {
  it('a hidden task by giving it to someone else is its person’s to approve', async () => {
    const agent = await agentFor(owner),
      { id: categoryId } = await run(owner, 'categories.create', { name: 'Surprises', visibility: 'owner' }),
      { id } = await run(owner, 'tasks.create', { title: 'Party', categoryId });
    const asked = await asks(agent, 'tasks.update', { id, assigneeId: adult.memberId });
    expect(asked.reason).toBe('Shows this hidden task to the person it is given to.');
    expect(asked.details).toContainEqual(['Assignee', '“Alex” (person)']);
    expect((await run(agent, 'tasks.update', { id, assigneeId: owner.memberId })).ok).toBe(true);
    const theirs = await run(teen, 'tasks.create', { title: 'Mine' });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', theirs.id).execute());
    await asks(await agentFor(teen), 'tasks.update', { id: theirs.id, assigneeId: adult.memberId }, teen);
  });
  it('a health record any wider is asked, whoever’s it is', async () => {
    const agent = await agentFor(owner);
    const note = async (visibility: string) =>
      (await run(owner, 'health.save_note', { noteType: 'observation', notedOn: '2026-03-03', body: 'x', visibility }))
        .id as string;
    for (const [from, to] of [
      ['adults', 'person_and_adults'],
      ['person_and_adults', 'everyone'],
      ['only_me', 'adults'],
    ] as const)
      await asks(agent, 'health.save_note', { id: await note(from), visibility: to });
    for (const [from, to] of [
      ['adults', 'adults'],
      ['everyone', 'adults'],
    ] as const)
      expect((await run(agent, 'health.save_note', { id: await note(from), visibility: to })).status).toBeUndefined();
  });
  it('a file any wider, or out of a private folder, is asked', async () => {
    const agent = await agentFor(owner),
      adults = await file(owner, { visibility: 'adults' });
    await asks(agent, 'documents.update', { id: adults.id, visibility: 'everyone' });
    expect((await run(agent, 'documents.update', { id: adults.id, visibility: 'adults', name: 'a.pdf' })).ok).toBe(
      true,
    );
    const c = await contact(owner, 'Hidden', mine),
      inside = await file(owner, { for: { type: 'contact', id: c }, visibility: 'everyone' });
    const asked = await asks(agent, 'documents.update', { id: inside.id, folderId: null });
    expect(asked.reason).toBe('Moves this file out of a private folder, so others can see it.');
    expect((await run(agent, 'documents.update', { id: inside.id, folderId: null, visibility: 'only_me' })).ok).toBe(
      true,
    );
  });
});

describe('what would be lost', () => {
  const hiddenWithWork = async () => {
    const { id: projectId } = await run(owner, 'projects.create', { name: 'Shed' }),
      { id } = await run(owner, 'tasks.create', {
        title: 'Hidden part',
        assigneeId: kid.memberId,
        links: [{ type: 'project', id: projectId }],
      });
    await run(owner, 'work_items.create', { projectId, title: 'Cut', taskId: id });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', id).execute());
    return { id, projectId };
  };
  it('with a hidden task’s link to a project is asked, and takes someone who can change projects', async () => {
    const { id, projectId } = await hiddenWithWork(),
      to = { type: 'project', id: projectId };
    const asked = await asks(await agentFor(owner), 'tasks.unlink', { id, to });
    expect(asked.reason).toBe('Deletes 1 work item of this hidden task for good.');
    const reader = await agentFor(owner, ['tasks:write', 'projects:read']);
    await refused(run(reader, 'tasks.unlink', { id, to }));
    await refused(run(reader, 'tasks.delete', { id }));
    await refused(run(kid, 'tasks.delete', { id }));
    const left = await system(() => db().selectFrom('workItems').select('id').where('taskId', '=', id).execute());
    expect(left).toHaveLength(1);
    await decideApproval(owner, asked.id, true);
    expect((await run(owner, 'projects.get', { id: projectId })).name).toBe('Shed');
  });
  it('by opening a done task again is asked once someone changed the next one', async () => {
    const agent = await agentFor(owner),
      task = async () => {
        const { id } = await run(owner, 'tasks.create', {
          title: 'Bins',
          dueOn: '2027-01-04',
          repeat: { unit: 'week', every: 1 },
        });
        return { id, nextId: (await run(owner, 'tasks.complete', { id })).nextId as string };
      };
    const plain = await task();
    expect((await run(agent, 'tasks.reopen', { id: plain.id })).ok).toBe(true);
    const noted = await task();
    await run(owner, 'tasks.update', { id: noted.nextId, notes: 'Both bins' });
    expect((await asks(agent, 'tasks.reopen', { id: noted.id })).reason).toMatch(/next task it made/);
    const linked = await task();
    await run(owner, 'tasks.link', { id: linked.nextId, to: { type: 'person', id: kid.memberId } });
    await asks(agent, 'tasks.reopen', { id: linked.id });
    const waits = await task();
    await run(owner, 'tasks.wait_for', { id: waits.nextId, on: { type: 'task', id: linked.nextId } });
    await asks(agent, 'tasks.reopen', { id: waits.id });
    // A Teen's hidden one is asked of the Teen, and still says what it would do.
    const { id } = await run(teen, 'tasks.create', {
      title: 'Bins',
      dueOn: '2027-01-04',
      repeat: { unit: 'week', every: 1 },
    });
    await system(() =>
      db().updateTable('tasks').set({ private: true, assigneeId: adult.memberId }).where('id', '=', id).execute(),
    );
    const { nextId } = await run(teen, 'tasks.complete', { id });
    await run(teen, 'tasks.update', { id: nextId, notes: 'Both bins' });
    const { reason } = await asks(await agentFor(teen), 'tasks.reopen', { id }, teen);
    expect(reason).toMatch(/next task it made.*only you are asked/);
    await clear();
  });
  it('of a photo that is there is asked, for a contact and a car', async () => {
    const agent = await agentFor(owner),
      imageBase64 = await png(),
      id = await contact(owner, 'Face'),
      { id: car } = await run(owner, 'autos.create', { name: 'Van' });
    for (const [name, on] of [
      ['contacts.set_photo', id],
      ['autos.set_photo', car],
    ] as const) {
      expect((await run(agent, name, { id: on, imageBase64: null })).ok).toBe(true);
      expect((await run(agent, name, { id: on, imageBase64 })).ok).toBe(true);
      expect((await asks(agent, name, { id: on, imageBase64: null })).details).toContainEqual(['Image', 'none']);
      expect((await asks(agent, name, { id: on, imageBase64 })).details).toContainEqual(['Image', 'a picture of 1 KB']);
    }
    // A list opens an outline, with no file in it. What is done when it is approved is the whole of what was sent.
    const files = await system(() =>
      db()
        .selectFrom('approvals')
        .selectAll()
        .where('status', '=', 'pending')
        .where('outlineSealed', 'is not', null)
        .execute(),
    );
    expect(files).toHaveLength(2);
    for (const p of files) {
      expect(openRequest(p.outlineSealed!, p.agentActivityId)['imageBase64']).toBe(imageBase64.length);
      expect(openRequest(p.inputSealed, p.agentActivityId)['imageBase64']).toBe(imageBase64);
    }
    expect(await decideApproval(owner, files[0]!.id, true)).toEqual({ status: 'approved' });
    await clear();
  });
  it('of a file on a contact is asked when another takes its place, or none', async () => {
    const agent = await agentFor(owner),
      contactId = await contact(owner, 'Plumber'),
      a = await file(owner, {}, 'a.pdf'),
      b = await file(owner, {}, 'b.pdf');
    const { id } = await run(owner, 'contacts.attach_document', { contactId, kind: 'document', documentId: a.id });
    await asks(agent, 'contacts.update_document', { id, documentId: b.id });
    await asks(agent, 'contacts.update_document', { id, documentId: null, sourceUrl: 'https://a.example' });
    expect((await run(agent, 'contacts.update_document', { id, documentId: a.id, title: 'Quote' })).ok).toBe(true);
  });
});

describe('a Teen’s private things', () => {
  it('are never put to the adults, whichever end of what joins them is private', async () => {
    const agent = await agentFor(teen),
      shared = await contact(owner, 'Shared person'),
      friend = await contact(teen, 'Friend', mine),
      club = await contact(teen, 'Club', { kind: 'organization', ...mine }),
      firm = await contact(owner, 'Firm', { kind: 'organization' }),
      diary = await file(teen, mine, 'diary.pdf');
    const [type] = await run(teen, 'contacts.list_relationship_types');
    await clear();
    const rel = await run(agent, 'contacts.relate', {
      fromContactId: shared,
      toContactId: friend,
      typeId: type.id,
      notes: 'Ours',
    });
    expect((await run(agent, 'contacts.update_relationship', { id: rel.id, notes: 'Still ours' })).ok).toBe(true);
    const job = await run(agent, 'contacts.add_job', { contactId: shared, organizationId: club, jobTitle: 'Coach' });
    expect((await run(agent, 'contacts.update_job', { id: job.id, notes: 'Quiet' })).ok).toBe(true);
    const at = await run(agent, 'contacts.attach_document', { contactId: shared, kind: 'other', documentId: diary.id });
    expect((await run(agent, 'contacts.update_document', { id: at.id, title: 'My diary' })).ok).toBe(true);
    for (const [name, id] of [
      ['contacts.unrelate', rel.id],
      ['contacts.remove_job', job.id],
      ['contacts.detach_document', at.id],
    ])
      await asks(agent, name, { id }, teen);
    expect(await run(adult, 'approvals.list')).toEqual([]);
    // A job others see that would go from them is asked too.
    const seen = await run(owner, 'contacts.add_job', { contactId: shared, organizationId: firm });
    await asks(agent, 'contacts.update_job', { id: seen.id, organizationId: club }, teen);
    await asks(agent, 'contacts.update_job', { id: seen.id, jobTitle: 'Boss' }, adult);
    await clear();
  });
  it('are the folders of a private contact too', async () => {
    const agent = await agentFor(teen),
      c = await contact(teen, 'Pen pal', mine);
    await file(teen, { for: { type: 'contact', id: c }, ...mine });
    const { id: parentId } = await system(() =>
      db().selectFrom('folders').select('id').where('contactId', '=', c).executeTakeFirstOrThrow(),
    );
    const { id } = await run(agent, 'documents.create_folder', { name: 'Letters', parentId });
    expect(id).toBeTruthy();
    expect((await run(agent, 'documents.rename_folder', { id, name: 'Old letters' })).ok).toBe(true);
    await asks(agent, 'documents.delete_folder', { id }, teen);
    expect(await run(adult, 'approvals.list')).toEqual([]);
  });
  it('stay the Teen’s to answer for when a shared thing is joined to one', async () => {
    const agent = await agentFor(teen),
      shared = await contact(owner, 'Neighbor'),
      friend = await contact(teen, 'Pen pal', mine),
      doc = await file(teen, { visibility: 'everyone' }, 'map.pdf'),
      diary = await file(teen, mine, 'diary.pdf');
    await clear();
    // Only a link to a page is there, for everyone to see, and it would go from them.
    const { id } = await run(owner, 'contacts.attach_document', {
      contactId: shared,
      kind: 'document',
      sourceUrl: 'https://a.example',
    });
    expect((await asks(agent, 'contacts.update_document', { id, documentId: diary.id }, teen)).reason).toMatch(
      /^Hides this from everyone else.*only you are asked\.$/,
    );
    await asks(agent, 'documents.link', { id: doc.id, to: { type: 'contact', id: friend } }, teen);
    // A surprise for one adult, made by another and given to the Teen, goes back to who made it.
    const { id: categoryId } = await run(owner, 'categories.create', { name: 'Presents', visibility: 'owner' }),
      { id: party } = await run(owner, 'tasks.create', { title: 'Party', categoryId, assigneeId: teen.memberId });
    await asks(agent, 'tasks.update', { id: party, assigneeId: owner.memberId, notes: 'Cake' }, teen);
    expect(await run(adult, 'approvals.list')).toEqual([]);
    await clear();
  });
});

describe('what a request says', () => {
  it('names an item however its id is written, and knows it again', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'tasks.create', { title: 'Named' });
    const { details } = await asks(agent, 'tasks.delete', { id: id.toUpperCase() });
    expect(details).toContainEqual(['Task', '“Named” (task)']);
    await run(agent, 'tasks.delete', { id });
    expect(await run(owner, 'approvals.list')).toHaveLength(1);
    await clear();
  });
  it('counts the work items that go with a hidden task', async () => {
    const agent = await agentFor(owner),
      { id: categoryId } = await run(owner, 'categories.create', { name: 'Quiet', visibility: 'owner' }),
      { id: projectId } = await run(owner, 'projects.create', { name: 'Shed' }),
      task = { categoryId, links: [{ type: 'project', id: projectId }] };
    const { id } = await run(owner, 'tasks.create', { title: 'Roof', ...task });
    for (const title of ['Felt', 'Nails']) await run(owner, 'work_items.create', { projectId, taskId: id, title });
    expect((await asks(agent, 'tasks.delete', { id })).reason).toMatch(/^Deletes 2 work items/);
    expect((await asks(agent, 'tasks.make_work_item', { id, projectId })).reason).toMatch(/Deletes 2 work items/);
    // The next turn's go when a done one is opened again.
    const { id: turn } = await run(owner, 'tasks.create', {
        title: 'Sweep',
        dueOn: '2027-01-04',
        repeat: { unit: 'week', every: 1 },
        ...task,
      }),
      { nextId } = await run(owner, 'tasks.complete', { id: turn });
    await run(owner, 'work_items.create', { projectId, taskId: nextId, title: 'Broom' });
    expect((await asks(agent, 'tasks.reopen', { id: turn })).reason).toMatch(/Deletes 1 work item /);
    await clear();
  });
  it('gives each reason there is, and only true ones', async () => {
    const agent = await agentFor(owner),
      { id: categoryId } = await run(owner, 'categories.create', { name: 'Den', visibility: 'owner' }),
      [open, other] = (await run(owner, 'categories.list')).filter(
        (c: { visibility: string }) => c.visibility !== 'owner',
      );
    const { id } = await run(owner, 'tasks.create', { title: 'Renew', categoryId: open.id });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', id).execute());
    expect((await run(agent, 'tasks.update', { id, categoryId: other.id })).ok).toBe(true);
    expect((await asks(agent, 'tasks.update', { id, categoryId: open.id, assigneeId: adult.memberId })).reason).toBe(
      'Shows this hidden task to the person it is given to.',
    );
    const { id: both } = await run(owner, 'tasks.create', { title: 'Both', categoryId });
    expect(
      (await asks(agent, 'tasks.update', { id: both, categoryId: open.id, assigneeId: adult.memberId })).reason,
    ).toMatch(/^Takes this task out .* Shows this hidden task/);
    await clear();
  });
  it('has to be what it still does when it is approved', async () => {
    const agent = await agentFor(owner),
      link = (n: number) => ({ title: `Link ${n}`, url: `https://a.example/${n}` }),
      { id } = await run(owner, 'projects.create', { name: 'Links', webLinks: [link(1), link(2)] });
    const asked = await asks(agent, 'projects.update', { id, webLinks: [link(1)] });
    await run(owner, 'projects.update', { id, webLinks: [1, 2, 3, 4].map(link) });
    await refused(decideApproval(owner, asked.id, true), 409);
    expect((await run(owner, 'projects.get', { id })).links).toHaveLength(4);
    const again = await asks(agent, 'projects.update', { id, webLinks: [link(1)] });
    expect(again.reason).toMatch(/^Removes 3 of 4/);
    expect(await decideApproval(owner, again.id, true)).toEqual({ status: 'approved' });
  });
});

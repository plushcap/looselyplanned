import { beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import sharp from 'sharp';
import { z } from 'zod';
import { registry } from './registry.ts';
import { addDocument } from './library.ts';
import { openRequest, runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { prepareUpload } from '../services/files.ts';
import { dropsFiles, settleFiles } from '../services/folders.ts';
import { expireApprovals } from '../services/jobs.ts';
import { NAMED, holdNamed, pointsAt } from '../services/requests.ts';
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
// Long enough ago not to count towards how many are asked for in an hour.
const clear = () =>
  system(() =>
    db()
      .updateTable('approvals')
      .set({ status: 'declined', createdAt: new Date(Date.now() - 7_200_000) })
      .execute(),
  );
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
        ['Files', '“keep”'],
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
    expect(asked.reason).toBe('Removes 1 of 2 links.');
    expect(asked.details[0]).toEqual(['Removes', '“https://a.example/2”']);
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
    expect(notes).toMatch(/^“Fine Visibility: only the person x+… \(93\d characters in all\)”$/);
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
    // What joins something to what is private shows only to its person, so it takes nobody's yes.
    await run(agent, 'trips.link_contact', { id, contactId: crush });
    expect(JSON.stringify(await run(adult, 'trips.get', { id }))).not.toContain('crush');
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
    expect(asked.reason).toBe('Shows this hidden task, with any work items in it, to the person it is given to.');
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
    // Narrower hides it from who sees it now, so that is asked too, and says so.
    const hides = await asks(agent, 'health.save_note', { id: await note('everyone'), visibility: 'adults' });
    expect(hides.reason).toMatch(/^Hides this record/);
    const same = await run(agent, 'health.save_note', { id: await note('adults'), visibility: 'adults' });
    expect(same.status).toBeUndefined();
  });
  it('a file any wider, or out of a private folder, is asked', async () => {
    const agent = await agentFor(owner),
      adults = await file(owner, { visibility: 'adults' });
    await asks(agent, 'documents.update', { id: adults.id, visibility: 'everyone' });
    expect((await run(agent, 'documents.update', { id: adults.id, visibility: 'adults', name: 'a.pdf' })).ok).toBe(
      true,
    );
    const open = await file(owner, { visibility: 'everyone' }),
      less = await asks(agent, 'documents.update', { id: open.id, visibility: 'adults' });
    expect(less.reason).toBe('Hides this file from people who see it now.');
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
    // A job others see that would go from them is for nobody to say.
    const seen = await run(owner, 'contacts.add_job', { contactId: shared, organizationId: firm });
    await refused(run(agent, 'contacts.update_job', { id: seen.id, organizationId: club }));
    expect(await run(teen, 'approvals.list')).toHaveLength(3);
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
  it('never make the Teen the one who answers for what is shared', async () => {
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
    await refused(run(agent, 'contacts.update_document', { id, documentId: diary.id }));
    expect((await run(agent, 'documents.link', { id: doc.id, to: { type: 'contact', id: friend } })).ok).toBe(true);
    // Nor by naming something private where it means nothing.
    const { id: job } = await run(owner, 'tasks.create', { title: 'Gutters', assigneeId: adult.memberId }),
      { id: hidden } = await run(owner, 'categories.create', { name: 'Theirs', visibility: 'owner' });
    await system(() =>
      db().updateTable('taskCategories').set({ createdBy: teen.memberId }).where('id', '=', hidden).execute(),
    );
    const asked = await asks(agent, 'tasks.update', { id: job, notes: friend }, adult);
    expect(asked.details).toContainEqual(['Notes', `“${friend}”`]);
    await refused(run(agent, 'tasks.update', { id: job, categoryId: hidden, assigneeId: teen.memberId }));
    await refused(run(agent, 'contacts.merge', { keepId: friend, mergeId: shared }), 400);
    await clear();
    // A surprise for one adult, made by another and given to the Teen, goes back to who made it.
    const { id: categoryId } = await run(owner, 'categories.create', { name: 'Presents', visibility: 'owner' }),
      { id: party } = await run(owner, 'tasks.create', { title: 'Party', categoryId, assigneeId: teen.memberId });
    await asks(agent, 'tasks.update', { id: party, assigneeId: owner.memberId, notes: 'Cake' }, teen);
    expect(await run(adult, 'approvals.list')).toEqual([]);
    await clear();
  });
});

describe('what a request says', () => {
  it('names each thing that would go, however many', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'autos.create', { name: 'Wagon' }),
      { specsVersion } = await run(owner, 'autos.get', { id });
    const lines = Array.from({ length: 25 }, (_, n) => ({ name: `Size “${n}”`, value: 'M8' }));
    await run(owner, 'autos.save_specs', { autoId: id, version: specsVersion, cards: [{ name: 'Bolts', lines }] });
    const { specsVersion: version } = await run(owner, 'autos.get', { id });
    const asked = await asks(agent, 'autos.save_specs', { autoId: id, version, cards: [] });
    expect(asked.reason).toBe('Removes 25 of 25 sizes, and 1 of 1 cards of sizes.');
    const [label, value] = asked.details[0]!;
    expect(label).toBe('Removes');
    expect(value.split('; ')).toHaveLength(26);
    expect(value).toContain('“Bolts” (card of sizes)');
    expect(value).toContain('“Size "24" · M8” (size)');
    await clear();
  });
  it('has no character that can’t be seen', async () => {
    const agent = await agentFor(owner),
      id = await contact(owner, 'Da\u3164\u200Dna\u00AD');
    expect((await asks(agent, 'contacts.delete', { id })).details[0]).toEqual(['Contact', '“Dana” (contact)']);
    await clear();
  });
  it('knows every field that holds an id', () => {
    const missed: string[] = [];
    const look = (s: { [k: string]: unknown }, key: string, at: string): void => {
      if (s['format'] === 'uuid' && !pointsAt(key)) missed.push(at);
      for (const [k, v] of Object.entries((s['properties'] ?? {}) as Record<string, object>))
        look(v as never, k, `${at}.${k}`);
      if (s['items']) look(s['items'] as never, key, `${at}[]`);
      for (const v of [s['anyOf'], s['oneOf'], s['allOf']].flatMap((x) => (x as object[] | undefined) ?? []))
        look(v as never, key, at);
    };
    let seen = 0;
    for (const [name, a] of Object.entries(registry))
      if (a.mcp === 'open' && a.effect !== 'read' && ++seen)
        look(z.toJSONSchema(a.input, { io: 'input', unrepresentable: 'any' }), '', name);
    expect(seen).toBeGreaterThan(100);
    expect(missed).toEqual([]);
  });
  it('is that something is hidden from everyone else, whichever tool hides it', async () => {
    const agent = await agentFor(owner),
      id = await contact(owner, 'Open'),
      f = await file(owner, { visibility: 'everyone' }),
      { id: hidden } = await run(owner, 'categories.create', { name: 'Closed', visibility: 'owner' }),
      { id: open } = await run(owner, 'categories.create', { name: 'Seen' }),
      { id: task } = await run(owner, 'tasks.create', { title: 'Seen', categoryId: open });
    for (const [name, input] of [
      ['contacts.update', { id, ...mine }],
      ['documents.update', { id: f.id, ...mine }],
      ['categories.update', { id: open, visibility: 'owner' }],
      ['tasks.update', { id: task, categoryId: hidden }],
    ] as const)
      expect((await asks(agent, name, input)).reason).toMatch(/^Hides this .* from everyone else/);
    await clear();
  });
  it('never tells the adults of a next task they can’t see', async () => {
    const { id } = await run(owner, 'tasks.create', {
        title: 'Bins',
        dueOn: '2027-01-04',
        repeat: { unit: 'week', every: 1 },
      }),
      { nextId } = await run(owner, 'tasks.complete', { id });
    await run(owner, 'tasks.update', { id: nextId, notes: 'Both bins' });
    await system(() =>
      db().updateTable('tasks').set({ private: true, createdBy: teen.memberId }).where('id', '=', nextId).execute(),
    );
    await refused(run(await agentFor(teen), 'tasks.reopen', { id }));
    expect(await run(adult, 'approvals.list')).toEqual([]);
    await clear();
  });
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
      'Shows this hidden task, with any work items in it, to the person it is given to.',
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
    // The same number of others isn't the same either.
    await run(owner, 'projects.update', { id, webLinks: [link(1), link(2)] });
    const one = await asks(agent, 'projects.update', { id, webLinks: [link(1)] });
    await run(owner, 'projects.update', { id, webLinks: [link(1), link(5)] });
    await refused(decideApproval(owner, one.id, true), 409);
    await run(owner, 'projects.update', { id, webLinks: [1, 2, 3, 4].map(link) });
    const again = await asks(agent, 'projects.update', { id, webLinks: [link(1)] });
    expect(again.reason).toMatch(/^Removes 3 of 4/);
    expect(await decideApproval(owner, again.id, true)).toEqual({ status: 'approved' });
  });
  it('names the files that go with a deleted item, and holds to them', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'projects.create', { name: 'Shed' }),
      in_ = { for: { type: 'project', id }, visibility: 'everyone' };
    const { id: plan } = await file(owner, in_, 'plan.pdf');
    await file(owner, in_, 'quote.pdf');
    expect((await asks(agent, 'projects.delete', { id })).reason).toBe('');
    // One that something else has too stays, so it isn't named.
    await run(owner, 'documents.link', { id: plan, to: { type: 'contact', id: await contact(owner, 'Builder') } });
    const asked = await asks(agent, 'projects.delete', { id, files: 'delete' });
    expect(asked.reason).toBe('Deletes the files in its folder too.');
    expect(JSON.stringify(asked.details)).toContain('quote.pdf');
    expect(JSON.stringify(asked.details)).not.toContain('plan.pdf');
    await file(owner, in_, 'permit.pdf');
    await refused(decideApproval(owner, asked.id, true), 409);
    expect((await run(owner, 'projects.get', { id })).name).toBe('Shed');
    const again = await asks(agent, 'projects.delete', { id, files: 'delete' });
    expect(await decideApproval(owner, again.id, true)).toEqual({ status: 'approved' });
    await clear();
  });
  it('says that a draw’s results go with it', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'health.save_test', { collectedOn: '2026-04-04', name: 'Draw' }),
      { id: biomarkerId } = await run(owner, 'health.save_biomarker', {
        name: 'Test marker',
        domain: 'blood',
        category: 'other',
        canonicalUnit: 'mg/dL',
      });
    expect((await asks(agent, 'health.delete_test', { id })).reason).toBe('');
    await clear();
    await run(owner, 'health.save_result', { testId: id, biomarkerId, value: 90, unit: 'mg/dL' });
    expect((await asks(agent, 'health.delete_test', { id })).reason).toBe('Deletes every result of it too.');
    await clear();
  });
  it('is of the photo that was there, and of the tasks that were', async () => {
    const agent = await agentFor(owner),
      imageBase64 = await png(),
      id = await contact(owner, 'New face');
    await run(owner, 'contacts.set_photo', { id, imageBase64 });
    const photo = await asks(agent, 'contacts.set_photo', { id, imageBase64: null });
    // Which photo is compared, and its key shown to nobody.
    expect(photo.details).toEqual([
      ['Contact', '“New face” (contact)'],
      ['Image', 'none'],
    ]);
    await run(owner, 'contacts.set_photo', { id, imageBase64 });
    await refused(decideApproval(owner, photo.id, true), 409);
    const { id: categoryId } = await run(owner, 'categories.create', { name: 'Under wraps', visibility: 'owner' });
    await run(owner, 'tasks.create', { title: 'One', categoryId });
    const show = await asks(agent, 'categories.update', { id: categoryId, visibility: 'everyone' });
    await run(owner, 'tasks.create', { title: 'Two', categoryId });
    await refused(decideApproval(owner, show.id, true), 409);
    await clear();
  });
  it('is that tasks are hidden with the category they move to', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'categories.create', { name: 'Old' }),
      { id: open } = await run(owner, 'categories.create', { name: 'Open' }),
      { id: hidden } = await run(owner, 'categories.create', { name: 'Shut', visibility: 'owner' });
    expect((await asks(agent, 'categories.delete', { id, moveTo: open })).reason).toBe('');
    expect((await asks(agent, 'categories.delete', { id, moveTo: hidden })).reason).toMatch(/^Hides the tasks in it/);
    await clear();
  });
  it('is that a work item is hidden by the task it goes to', async () => {
    const agent = await agentFor(owner),
      { id: hidden } = await run(owner, 'categories.create', { name: 'Covert', visibility: 'owner' }),
      { id: open } = await run(owner, 'categories.create', { name: 'Overt' }),
      { id: secret } = await run(owner, 'tasks.create', { title: 'Secret', categoryId: hidden }),
      { id: plain } = await run(owner, 'tasks.create', { title: 'Plain', categoryId: open }),
      { id: projectId } = await run(owner, 'projects.create', { name: 'Porch', categoryId: hidden }),
      item = async (title: string) => (await run(owner, 'work_items.create', { projectId, title })).id as string;
    for (const id of [secret, plain]) await run(owner, 'tasks.link', { id, to: { type: 'project', id: projectId } });
    const id = await item('Sand');
    expect((await run(agent, 'work_items.update', { id, taskId: plain })).ok).toBe(true);
    expect((await asks(agent, 'work_items.update', { id, taskId: secret })).reason).toMatch(/^Hides this work item/);
    expect((await asks(agent, 'work_items.make_task', { id: await item('Paint') })).reason).toMatch(/^Hides this work/);
    // Hidden before and after, but for someone else to do, who would see it.
    const given = await item('Varnish');
    await run(owner, 'work_items.update', { id: given, taskId: secret });
    const gives = await asks(agent, 'work_items.make_task', { id: given, assigneeId: adult.memberId });
    expect(gives.reason).toMatch(/^Shows this work item, which is hidden, to someone else/);
    expect((await run(agent, 'work_items.make_task', { id: given })).status).toBeUndefined();
    await clear();
  });
  it('is asked of nobody when a Teen’s agent would add something private to what is shared', async () => {
    const agent = await agentFor(teen),
      keepId = await contact(owner, 'Coach'),
      mergeId = await contact(teen, 'Coach two', mine),
      club = await contact(teen, 'Quiet club', { kind: 'organization', ...mine }),
      { id: job } = await run(teen, 'contacts.add_job', { contactId: keepId, organizationId: club });
    await clear();
    await refused(run(agent, 'contacts.merge', { keepId, mergeId }));
    const firm = await contact(owner, 'Open firm', { kind: 'organization' });
    await refused(run(agent, 'contacts.update_job', { id: job, organizationId: firm }));
    expect(await run(teen, 'approvals.list')).toEqual([]);
    expect(await run(adult, 'approvals.list')).toEqual([]);
  });
  it('is never about what isn’t there, or text that can’t be kept', async () => {
    const agent = await agentFor(owner);
    await clear();
    await refused(run(agent, 'contacts.delete', { id: '01900000-0000-7000-8000-000000000000' }), 404);
    for (const displayName of ['a\0b', 'a\uD83D']) await refused(run(agent, 'contacts.create', { displayName }), 400);
    expect(await run(owner, 'approvals.list')).toEqual([]);
  });
  it('is held as it was while it is checked and done', async () => {
    const id = await contact(owner, 'Steady'),
      { id: categoryId } = await run(owner, 'categories.create', { name: 'Held' }),
      scope = { kind: 'member', householdId: owner.householdId, memberId: owner.memberId } as const,
      done: string[] = [];
    // Neither a change to what was named, nor something new in it, gets in before the end.
    let others: Promise<unknown>[] = [];
    await withScope(scope, async () => {
      await holdNamed({ id, moveTo: categoryId });
      others = [
        run(owner, 'contacts.update', { id, nickname: 'Later' }).then(() => done.push('contact')),
        run(owner, 'tasks.create', { title: 'New', categoryId }).then(() => done.push('task')),
      ];
      await new Promise((r) => setTimeout(r, 300));
      done.push('approved');
    });
    await Promise.all(others);
    expect(done[0]).toBe('approved');
    expect(done).toHaveLength(3);
  });
  it('is that a work item goes to the first category when its project has none, hidden or not', async () => {
    const agent = await agentFor(owner),
      { id: projectId } = await run(owner, 'projects.create', { name: 'Loose' }),
      { id } = await run(owner, 'work_items.create', { projectId, title: 'Bolt' });
    await system(() => db().updateTable('projects').set({ categoryId: null }).where('id', '=', projectId).execute());
    const [first] = await run(owner, 'categories.list');
    await system(() =>
      db()
        .updateTable('taskCategories')
        .set({ visibility: 'owner', createdBy: owner.memberId })
        .where('id', '=', first.id)
        .execute(),
    );
    expect((await asks(agent, 'work_items.make_task', { id })).reason).toMatch(/^Hides this work item/);
    await clear();
  });
  it('is that a record is hidden by what it is put on', async () => {
    const agent = await agentFor(owner),
      { id: visitId } = await run(owner, 'health.save_visit', { visitOn: '2026-05-05', ...mine }),
      { id } = await run(owner, 'health.save_test', { collectedOn: '2026-05-05', visibility: 'everyone' }),
      { id: note } = await run(owner, 'health.save_note', {
        noteType: 'observation',
        notedOn: '2026-05-05',
        body: 'x',
        visibility: 'everyone',
      });
    for (const [name, on] of [
      ['health.save_test', id],
      ['health.save_note', note],
    ])
      expect((await asks(agent, name!, { id: on, visitId })).reason).toMatch(/^Hides this record, with what is on it/);
    await clear();
  });
  it('says how long is left, the same request sent again too', async () => {
    const agent = await agentFor(owner),
      input = { id: await contact(owner, 'Soon gone') };
    await clear();
    expect((await run(agent, 'contacts.delete', input)).message).toContain('within 24 hours');
    await system(() =>
      db()
        .updateTable('approvals')
        .set({ expiresAt: new Date(Date.now() + 600_000) })
        .where('status', '=', 'pending')
        .execute(),
    );
    expect((await run(agent, 'contacts.delete', input)).message).toContain('within 10 minutes');
    await clear();
  });
  it('is that a next turn loses its move, or a link taken off it', async () => {
    const agent = await agentFor(owner),
      { id: projectId } = await run(owner, 'projects.create', { name: 'Rounds' }),
      { id: from } = await run(owner, 'milestones.create', { projectId, name: 'One' }),
      { id: to } = await run(owner, 'milestones.create', { projectId, name: 'Two' }),
      link = { type: 'contact', id: await contact(owner, 'Helper') };
    const done = async () => {
      const { id } = await run(owner, 'tasks.create', {
        title: 'Round',
        dueOn: '2026-06-01',
        repeat: { every: 1, unit: 'week' },
        links: [link],
        milestoneId: from,
      });
      await run(owner, 'tasks.complete', { id });
      const next = await system(() =>
        db().selectFrom('tasks').select('id').where('previousId', '=', id).executeTakeFirstOrThrow(),
      );
      return { id, next: next.id };
    };
    const plain = await done();
    expect((await run(agent, 'tasks.reopen', { id: plain.id })).status).toBeUndefined();
    const moved = await done();
    await run(owner, 'tasks.set_milestone', { id: moved.next, projectId, milestoneId: to });
    await asks(agent, 'tasks.reopen', { id: moved.id });
    const less = await done();
    await run(owner, 'tasks.unlink', { id: less.next, to: link });
    await asks(agent, 'tasks.reopen', { id: less.id });
    await clear();
  });
  it('is that a hidden work item or task has other people who see it', async () => {
    const agent = await agentFor(owner),
      { id: categoryId } = await run(owner, 'categories.create', { name: 'Between us', visibility: 'owner' }),
      { id: projectId } = await run(owner, 'projects.create', { name: 'Surprise' }),
      task = async (assigneeId: string) => {
        const { id } = await run(owner, 'tasks.create', { title: 'Hush', categoryId, assigneeId });
        await run(owner, 'tasks.link', { id, to: { type: 'project', id: projectId } });
        return id as string;
      },
      [alex, theo, mineOnly] = [await task(adult.memberId), await task(teen.memberId), await task(owner.memberId)],
      { id } = await run(owner, 'work_items.create', { projectId, title: 'Cake', taskId: alex });
    expect((await asks(agent, 'work_items.update', { id, taskId: theo })).reason).toMatch(
      /^Hides this work item from people.* Shows this work item, which is hidden, to someone else/,
    );
    expect((await asks(agent, 'work_items.update', { id, taskId: mineOnly })).reason).toMatch(/^Hides[^.]*\.$/);
    for (const assigneeId of [null, owner.memberId])
      expect((await asks(agent, 'tasks.update', { id: alex, assigneeId })).reason).toMatch(
        /from the person who has it/,
      );
    expect((await run(agent, 'tasks.update', { id: mineOnly, assigneeId: null })).ok).toBe(true);
    await clear();
  });
  it('is held to what is in it while something is deleted', async () => {
    const { id } = await run(owner, 'projects.create', { name: 'Going' }),
      done: string[] = [];
    let other: Promise<unknown> | undefined;
    await withScope({ kind: 'member', householdId: owner.householdId, memberId: owner.memberId }, async () => {
      await holdNamed({ id }, [], true);
      other = run(owner, 'work_items.create', { projectId: id, title: 'Late' }).then(() => done.push('added'));
      await new Promise((r) => setTimeout(r, 300));
      done.push('deleted');
    });
    await other;
    expect(done).toEqual(['deleted', 'added']);
  });
  it('takes no more files into a folder that is about to go', async () => {
    const { id } = await run(owner, 'projects.create', { name: 'Full' }),
      on = { for: { type: 'project', id }, visibility: 'everyone' },
      { id: first } = await file(owner, on, 'first.pdf'),
      approved = { ...owner, approved: {} } as Ctx,
      done: string[] = [];
    let other: Promise<unknown> | undefined;
    await as(approved, async () => {
      expect((await dropsFiles('project')(approved, { id, files: 'delete' }))!.gone).toEqual([first]);
      other = file(owner, on, 'second.pdf').then(() => done.push('added'));
      await new Promise((r) => setTimeout(r, 300));
      done.push('deleted');
    });
    await other;
    expect(done).toEqual(['deleted', 'added']);
  });
  it('deletes only the files a request named', async () => {
    const { id } = await run(owner, 'projects.create', { name: 'Two files' }),
      on = { for: { type: 'project', id }, visibility: 'everyone' },
      { id: named } = await file(owner, on, 'named.pdf'),
      { id: other } = await file(owner, on, 'other.pdf');
    const approved = { ...owner, approved: { goes: { gone: [named], same: '' } } } as unknown as Ctx;
    await as(approved, () => settleFiles(approved, { type: 'project', id }, 'delete'));
    const left = await system(() =>
      db()
        .selectFrom('documents')
        .select('id')
        .where('id', 'in', [named, other])
        .where('deletedAt', 'is', null)
        .execute(),
    );
    expect(left).toEqual([{ id: other }]);
  });
  it('holds the car of a task before the task, as a change of the car does', async () => {
    const { id: autoId } = await run(owner, 'autos.create', { name: 'Wagon', miles: 100 }),
      { id: routineId } = await run(owner, 'autos.create_routine', { autoId, name: 'Oil', everyMiles: 5000 }),
      find = () =>
        system(() =>
          db()
            .selectFrom('tasks')
            .select('id')
            .where('routineId', '=', routineId)
            .where('completedAt', 'is', null)
            .where('deletedAt', 'is', null)
            .executeTakeFirstOrThrow(),
        ),
      { id } = await find();
    let approving: Promise<unknown> | undefined;
    await system(async () => {
      await sql`select from autos where id = ${autoId} for no key update`.execute(db());
      approving = as(owner, () => holdNamed({ id }));
      await new Promise((r) => setTimeout(r, 300));
      // Free still: with the task held first, each would wait for the other.
      await sql`select from tasks where id = ${id} for update nowait`.execute(db());
    });
    await approving;
    // What someone put on the next turn is said before the work that made it is taken back.
    const agent = await agentFor(owner),
      work = await run(owner, 'autos.log_work', { autoId, miles: 200, routineIds: [routineId] });
    expect((await asks(agent, 'autos.delete_work', { id: work.id })).reason).toBe('');
    const next = await find();
    await run(owner, 'tasks.link', { id: next.id, to: { type: 'contact', id: await contact(owner, 'Mechanic') } });
    for (const [name, more] of [
      ['autos.delete_work', {}],
      ['autos.update_work', { routineIds: [], other: 'Washed' }],
    ] as const) {
      const { reason, details } = await asks(agent, name, { id: work.id, ...more });
      expect(reason, name).toContain('Deletes the next task of its routine maintenance');
      expect(details[0]![1], name).toContain('“Oil');
    }
    await clear();
  });
  it('says nothing else about what its reader can’t see', async () => {
    const agent = await agentFor(teen),
      id = await contact(teen, 'Friend');
    await asks(agent, 'contacts.update', { id, notes: 'Met at the lake' }, adult);
    await asks(agent, 'contacts.add_note', { contactId: id, body: 'Met at the lake' }, adult);
    await run(teen, 'contacts.update', { id, ...mine });
    const left = await run(adult, 'approvals.list');
    expect(left.map((a: { details: unknown }) => a.details)).toEqual(
      expect.arrayContaining(
        ['Item', 'Contact'].map((what) => [[what, 'something you can’t see, or that isn’t here any more']]),
      ),
    );
    expect(JSON.stringify(left)).not.toContain('lake');
    await clear();
  });
  it('can be about what is left of something deleted', async () => {
    const agent = await agentFor(teen),
      contactId = await contact(owner, 'Worker'),
      organizationId = await contact(owner, 'Old shop', { kind: 'organization' }),
      { id } = await run(owner, 'contacts.add_job', { contactId, organizationId });
    await run(owner, 'contacts.delete', { id: organizationId, files: 'keep' });
    expect((await asks(agent, 'contacts.remove_job', { id }, adult)).details).toHaveLength(1);
    await clear();
  });
  it('is not that a next turn left a milestone that is complete by now', async () => {
    const agent = await agentFor(owner),
      { id: projectId } = await run(owner, 'projects.create', { name: 'Stages' }),
      { id: milestoneId } = await run(owner, 'milestones.create', { projectId, name: 'Stage' }),
      { id } = await run(owner, 'tasks.create', {
        title: 'Sweep',
        dueOn: '2026-06-01',
        repeat: { every: 1, unit: 'week' },
        milestoneId,
      });
    await run(owner, 'tasks.complete', { id });
    await run(owner, 'milestones.complete', { id: milestoneId });
    expect((await run(agent, 'tasks.reopen', { id })).ok).toBe(true);
  });
  it('is never made for what would be refused', async () => {
    const agent = await agentFor(owner),
      keepId = await contact(owner, 'Hidden one', mine),
      mergeId = await contact(owner, 'Shared one'),
      { id } = await file(adult, {}, 'theirs.pdf');
    await clear();
    await refused(run(agent, 'contacts.merge', { keepId, mergeId }), 400);
    await refused(run(agent, 'documents.update', { id, ...mine }));
    // Nor about what is deleted.
    const gone = await contact(owner, 'Gone');
    await run(owner, 'contacts.delete', { id: gone, files: 'keep' });
    await refused(run(agent, 'contacts.delete', { id: gone }), 404);
    const { id: projectId } = await run(owner, 'projects.create', { name: 'Ended' }),
      { id: work } = await run(owner, 'work_items.create', { projectId, title: 'Finished' });
    await run(owner, 'work_items.update', { id: work, done: true });
    await refused(run(agent, 'work_items.make_task', { id: work }), 409);
    expect(await run(owner, 'approvals.list')).toEqual([]);
  });
  it('puts what the agent wrote in quotes, and nothing over them', async () => {
    const agent = await agentFor(owner),
      id = await contact(owner, 'Quoted', mine),
      said = async (notes: string) =>
        Object.fromEntries((await asks(agent, 'contacts.update', { id, visibility: 'everyone', notes })).details)[
          'Notes'
        ];
    expect(await said('none')).toBe('“none”');
    expect(await said('unchanged')).toBe('“unchanged”');
    expect(await said('Shared with nobody')).toBe('“Shared with nobody”');
    expect(await said('a\u{1F676}b\uFFF9c')).toBe('“a"bc”');
    expect(await said(`x${'\u0301'.repeat(50)}`)).toBe(`“x${'\u0301'.repeat(8)}”`);
    expect((await said('😀'.repeat(400) + 'x'))!.isWellFormed()).toBe(true);
    expect((await said('x' + '😀'.repeat(400)))!.isWellFormed()).toBe(true);
    await clear();
  });
  it('waits to be approved again when a change at the same time won', async () => {
    const agent = await agentFor(owner),
      a = await contact(owner, 'First'),
      b = await contact(owner, 'Second'),
      asked = await asks(agent, 'contacts.merge', { keepId: a, mergeId: b }),
      scope = { kind: 'system', householdId: owner.householdId } as const,
      hold = (id: string) => sql`select from contacts where id = ${id} for update`.execute(db());
    // Holds the last of the two in the order they are held, then wants the first while the approval has it.
    const [first, last] = [a, b].toSorted() as [string, string];
    let approving: Promise<unknown> | undefined;
    const other = withScope(scope, async () => {
      await hold(last);
      approving = decideApproval(owner, asked.id, true).then(
        () => 'approved',
        (e: { code: string }) => e.code,
      );
      await new Promise((r) => setTimeout(r, 300));
      await hold(first);
    }).then(
      () => 'done',
      () => 'lost',
    );
    const [ours, theirs] = [await other, await approving];
    // The database chooses which of them goes on.
    if (theirs === 'approved') expect(ours).toBe('lost');
    else {
      expect(theirs).toBe('CHANGED_AT_ONCE');
      expect(await decideApproval(owner, asked.id, true)).toEqual({ status: 'approved' });
    }
    await clear();
  });
});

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
/** A part of a car, sold at these stores. */
const store = (n: number) => ({ name: `Store ${n}`, url: `https://a.example/${n}` }),
  part = async (stores: object[]): Promise<string> =>
    (
      await run(owner, 'parts.create', {
        assetId: (await run(owner, 'autos.create', { name: 'Wagon' })).id,
        kind: 'Bulb',
        name: 'H7',
        stores,
      })
    ).id;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Alex');
  teen = await addMember(owner, 'Theo');
  kid = await addMember(owner, 'Kit');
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
  });
  it('says how much of a list would go', async () => {
    const agent = await agentFor(owner),
      id = await part([store(1), store(2)]);
    const asked = await asks(agent, 'parts.update', { id, stores: [store(1)] });
    expect(asked.reason).toBe('Removes 1 of 2 stores.');
    expect(asked.details[0]).toEqual(['Removes', '“https://a.example/2”']);
    expect(Object.fromEntries(asked.details)['Stores']).toContain('https://a.example/1');
    expect((await asks(agent, 'parts.update', { id, stores: [] })).details).toContainEqual(['Stores', 'none']);
  });
  it('keeps the agent’s words from looking like ours', async () => {
    const agent = await agentFor(owner),
      id = await part([store(1)]);
    const asked = await asks(agent, 'parts.update', {
      id,
      stores: [],
      notes: `Fine\nVisibility: only the person\u202E${'x'.repeat(900)}`,
    });
    const notes = Object.fromEntries(asked.details)['Notes']!;
    expect(notes).toMatch(/^“Fine Visibility: only the person x+… \(93\d characters in all\)”$/);
  });
  it('is only its own person’s to read or answer', async () => {
    const agent = await agentFor(teen),
      { id } = await run(owner, 'trips.create', { name: 'Lake' });
    const asked = await asks(agent, 'trips.delete', { id }, teen);
    for (const who of [owner, adult]) {
      expect(JSON.stringify(await run(who, 'approvals.list'))).not.toContain(asked.id);
      await refused(decideApproval(who, asked.id, true), 404);
    }
    expect(await decideApproval(teen, asked.id, true)).toEqual({ status: 'approved' });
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
      `agent_activity agents approvals audit_log asset_history_jobs asset_history_parts asset_history_purchases asset_purchases contact_tags date_wishes document_links files_to_reseal health_deleted_import_keys health_device_connections health_exercises health_imported_records health_loinc health_readings health_workout_exercises health_workouts journal_declined journal_entries journal_reviews journals mcp_clients milestone_members part_stores project_assets project_contacts project_members project_purchases project_rooms project_trips push_subscriptions routine_parts routine_specs task_assets task_contacts task_people task_projects task_purchases task_ranks task_rooms task_trips task_waits trip_contacts trip_members web_link_items`.split(
        /\s+/,
      ),
    );
    expect(rows.map((r) => r.name).filter((t) => !(t in NAMED) && !UNNAMED.has(t))).toEqual([]);
    expect([...UNNAMED].filter((t) => t in NAMED || !rows.some((r) => r.name === t))).toEqual([]);
  });
});

describe('an agent', () => {
  it('that sends the same request again is told of the one there, and can’t fill the list', async () => {
    const who = await addMember(owner, 'Busy'),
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

describe('what would be lost', () => {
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

describe('what a request says', () => {
  it('names each thing that would go, however many', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'autos.create', { name: 'Wagon' }),
      { specsVersion } = await run(owner, 'autos.get', { id });
    const lines = Array.from({ length: 25 }, (_, n) => ({ name: `Size “${n}”`, value: 'M8' }));
    await run(owner, 'specs.save', { assetId: id, version: specsVersion, cards: [{ name: 'Bolts', lines }] });
    const { specsVersion: version } = await run(owner, 'autos.get', { id });
    const asked = await asks(agent, 'specs.save', { assetId: id, version, cards: [] });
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
  it('names an item however its id is written, and knows it again', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'tasks.create', { title: 'Named' });
    const { details } = await asks(agent, 'tasks.delete', { id: id.toUpperCase() });
    expect(details).toContainEqual(['Task', '“Named” (task)']);
    await run(agent, 'tasks.delete', { id });
    expect(await run(owner, 'approvals.list')).toHaveLength(1);
    await clear();
  });
  it('has to be what it still does when it is approved', async () => {
    const agent = await agentFor(owner),
      id = await part([store(1), store(2)]),
      keep = (...n: number[]) => run(owner, 'parts.update', { id, stores: n.map(store) });
    const asked = await asks(agent, 'parts.update', { id, stores: [store(1)] });
    await keep(1, 2, 3, 4);
    await refused(decideApproval(owner, asked.id, true), 409);
    // The same number of others isn't the same either.
    await keep(1, 2);
    const one = await asks(agent, 'parts.update', { id, stores: [store(1)] });
    await keep(1, 5);
    await refused(decideApproval(owner, one.id, true), 409);
    await keep(1, 2, 3, 4);
    const again = await asks(agent, 'parts.update', { id, stores: [store(1)] });
    expect(again.reason).toMatch(/^Removes 3 of 4/);
    expect(await decideApproval(owner, again.id, true)).toEqual({ status: 'approved' });
  });
  it('names the files that go with a deleted item, and holds to them', async () => {
    const agent = await agentFor(owner),
      { id } = await run(owner, 'projects.create', { name: 'Shed' }),
      in_ = { for: { type: 'project', id } };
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
  it('is of the photo that was there', async () => {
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
    await clear();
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
      on = { for: { type: 'project', id } },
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
      on = { for: { type: 'project', id } },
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
      { id: routineId } = await run(owner, 'maintenance.create_routine', {
        assetId: autoId,
        name: 'Oil',
        everyMiles: 5000,
      }),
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
      await sql`select from assets where id = ${autoId} for no key update`.execute(db());
      approving = as(owner, () => holdNamed({ id }));
      await new Promise((r) => setTimeout(r, 300));
      // Free still: with the task held first, each would wait for the other.
      await sql`select from tasks where id = ${id} for update nowait`.execute(db());
    });
    await approving;
    // What someone put on the next turn is said before the one that made it is opened again.
    const agent = await agentFor(owner);
    await run(owner, 'tasks.complete', { id });
    const next = await find();
    await run(owner, 'tasks.link', { id: next.id, to: { type: 'contact', id: await contact(owner, 'Mechanic') } });
    const { reason, details } = await asks(agent, 'tasks.reopen', { id });
    expect(reason).toContain('Deletes the next');
    expect(details.some(([, v]) => v.includes('“Oil'))).toBe(true);
    await clear();
  });
  it('tells of what was typed in the history before the task is opened again', async () => {
    const agent = await agentFor(owner),
      { id: mower } = await run(owner, 'stuff.create', { name: 'Mower' }),
      { id } = await run(owner, 'tasks.create', { title: 'New blade', links: [{ type: 'stuff', id: mower }] }),
      { history } = await run(owner, 'tasks.complete', { id });
    // Nothing was typed yet, so nothing would be lost.
    expect(await run(agent, 'tasks.reopen', { id })).not.toHaveProperty('approvalId');
    const again = (await run(owner, 'tasks.complete', { id })).history[0].id;
    expect(again).not.toBe(history[0].id);
    await run(owner, 'maintenance.update_history', { id: again, notes: 'Left-hand thread' });
    expect((await asks(agent, 'tasks.reopen', { id })).reason).toContain('history');
    await clear();
  });
  it('can be about what is left of something deleted', async () => {
    const agent = await agentFor(teen),
      contactId = await contact(owner, 'Worker'),
      organizationId = await contact(owner, 'Old shop', { kind: 'organization' }),
      { id } = await run(owner, 'contacts.add_job', { contactId, organizationId });
    await run(owner, 'contacts.delete', { id: organizationId, files: 'keep' });
    expect((await asks(agent, 'contacts.remove_job', { id }, teen)).details).toHaveLength(1);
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
      keepId = await contact(owner, 'Only one');
    await clear();
    await refused(run(agent, 'contacts.merge', { keepId, mergeId: keepId }), 400);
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
      id = await part([store(1)]),
      said = async (notes: string) =>
        Object.fromEntries((await asks(agent, 'parts.update', { id, stores: [], notes })).details)['Notes'];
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

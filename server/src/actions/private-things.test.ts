import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { addDocument } from './library.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { prepareUpload } from '../services/files.ts';
import { dailyRound } from '../services/jobs.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';

// What is private shows no sign of itself, and what comes from it is as private as it is.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
const doctor = async (name: string) => {
  const { id } = await run(owner, 'contacts.create', { displayName: name });
  await run(owner, 'health.save_provider', { contactId: id, name, kind: 'physician' });
  return id as string;
};
const teamOf = async (who: Ctx, of: Ctx, contactId: string) =>
  (await run(who, 'health.list_care_team', { memberId: of.memberId })).filter((t: any) => t.contactId === contactId);
const logged = (event: string) =>
  system(() =>
    db().selectFrom('auditLog').select('detail').where('event', '=', event).orderBy('createdAt', 'desc').execute(),
  );
const file = async (ctx: Ctx, input: object, name = 'note.pdf') => {
  const upload = await prepareUpload(ctx, Buffer.from(`%PDF-1.7 ${name}`));
  return as(ctx, () => addDocument(ctx, { name, ...input }, upload)) as Promise<{ id: string }>;
};
const folderOf = (contactId: string) =>
  system(() => db().selectFrom('folders').select('id').where('contactId', '=', contactId).executeTakeFirstOrThrow());
/** With Teens at another level in one area, and back as it was. */
async function withLevel<T>(area: 'family' | 'documents', to: 'view' | 'own', fn: () => Promise<T>): Promise<T> {
  const set = (level: string) =>
    system(() =>
      db()
        .updateTable('roleAccess')
        .set({ level: level as 'all' })
        .where('role', '=', 'teen')
        .where('area', '=', area)
        .execute(),
    );
  await set(to);
  try {
    return await fn();
  } finally {
    await set(teen.access[area]);
  }
}
const openTasks = (who: Ctx, dueOn: string) =>
  as(who, () =>
    db()
      .selectFrom('tasks')
      .select(['id', 'assigneeId'])
      .where('dueOn', '=', dueOn)
      .where('deletedAt', 'is', null)
      .execute(),
  );

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Alex', 'adult');
  teen = await addMember(owner, 'Theo', 'teen');
  kid = await addMember(owner, 'Kit', 'kid');
});

describe('health records kept for the adults', () => {
  it('take their notes and files along, and keep new ones for the adults', async () => {
    const { id: testId } = await run(owner, 'health.save_test', { memberId: teen.memberId, collectedOn: '2026-03-01' });
    const before = await run(owner, 'health.save_note', {
      memberId: teen.memberId,
      noteType: 'observation',
      notedOn: '2026-03-03',
      body: 'Low iron',
      testId,
    });
    await run(owner, 'health.save_test', { id: testId, visibility: 'adults' });
    const after = await run(owner, 'health.save_note', {
      memberId: teen.memberId,
      noteType: 'observation',
      notedOn: '2026-03-03',
      body: 'Ask again',
      testId,
      visibility: 'person_and_adults',
    });
    const seen = JSON.stringify(await run(teen, 'health.list_notes', {}));
    expect(seen).not.toContain(before.id);
    expect(seen).not.toContain(after.id);
    // Saving the note again, with nothing said of who sees it, leaves that as it is.
    await run(owner, 'health.save_note', { id: after.id, body: 'Ask again in May' });
    expect(JSON.stringify(await run(teen, 'health.list_notes', {}))).not.toContain('May');
    expect(JSON.stringify(await run(owner, 'health.list_notes', { memberId: teen.memberId }))).toContain('May');
  });
  it('let go of what the person wrote themselves, which stays theirs to read', async () => {
    const { id: testId } = await run(owner, 'health.save_test', { memberId: teen.memberId, collectedOn: '2026-03-02' });
    const mine = await run(teen, 'health.save_note', {
      noteType: 'observation',
      notedOn: '2026-03-03',
      body: 'My own words',
      testId,
    });
    await run(owner, 'health.save_test', { id: testId, visibility: 'adults' });
    const listed = await run(teen, 'health.list_notes', {}),
      notes = listed.notes ?? listed;
    const note = notes.find((n: any) => n.id === mine.id);
    expect(note).toMatchObject({ body: 'My own words' });
    expect(JSON.stringify(note)).not.toContain(testId);
  });
});

describe('a private visit', () => {
  it('hides the doctor it brought, and says nothing when the doctor is there already', async () => {
    const c = await doctor('Ida Quist');
    const { id } = await run(teen, 'health.save_visit', { visitOn: '2026-04-01', contactId: c });
    expect(await teamOf(owner, teen, c)).toHaveLength(1);
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await teamOf(owner, teen, c)).toHaveLength(0);
    expect(await teamOf(teen, teen, c)).toHaveLength(1);
    // An adult who adds the same doctor for the Teen is told nothing.
    await run(owner, 'health.save_care_team', { memberId: teen.memberId, contactId: c });
    expect(await teamOf(owner, teen, c)).toHaveLength(1);
  });
  it('leaves the doctor where another visit as open names them, or where someone chose who sees them', async () => {
    const [c, d] = [await doctor('Una Voss'), await doctor('Vera Lind')];
    const { id } = await run(teen, 'health.save_visit', { visitOn: '2026-04-02', contactId: c });
    await run(teen, 'health.save_visit', { visitOn: '2026-04-03', contactId: c });
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await teamOf(owner, teen, c)).toHaveLength(1);
    const { id: other } = await run(teen, 'health.save_visit', { visitOn: '2026-04-04', contactId: d });
    const [entry] = await teamOf(teen, teen, d);
    await run(teen, 'health.save_care_team', { id: entry.id, visibility: 'everyone' });
    await run(teen, 'health.save_visit', { id: other, visibility: 'only_me' });
    expect(await teamOf(owner, teen, d)).toHaveLength(1);
  });
  it('takes its follow-up from whoever it is now hidden from, and gives its writer one', async () => {
    const { id } = await run(owner, 'health.save_visit', {
      memberId: teen.memberId,
      visitOn: '2026-04-05',
      reason: 'Checkup',
      followUpOn: '2027-04-05',
    });
    const tasks = (who: Ctx) => openTasks(who, '2027-04-05');
    expect(await tasks(owner)).toHaveLength(1);
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await tasks(owner)).toEqual([]);
    expect(await tasks(teen)).toHaveLength(1);
  });
  it('hides every doctor it brought, with what was written on each', async () => {
    const [a, b] = [await doctor('Abe Moss'), await doctor('Bea Nolan')];
    const { id } = await run(teen, 'health.save_visit', { visitOn: '2026-04-06', contactId: a });
    await run(teen, 'health.save_visit', { id, contactId: b });
    const [entry] = await teamOf(teen, teen, a);
    await run(teen, 'health.save_care_team', {
      id: entry.id,
      notes: 'Side door',
      isPrimary: true,
      // As the app sends it, unchanged.
      visibility: entry.visibility,
    });
    // The Teen has the first one for themselves as well.
    await run(teen, 'health.save_care_team', { contactId: a, visibility: 'only_me' });
    expect(await teamOf(teen, teen, a)).toHaveLength(2);
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect([...(await teamOf(owner, teen, a)), ...(await teamOf(owner, teen, b))]).toEqual([]);
    expect(await teamOf(teen, teen, a)).toMatchObject([{ notes: 'Side door', isPrimary: true, visibility: 'only_me' }]);
  });
  it('leaves the follow-up with whoever has it when an agent that can’t add tasks hides it', async () => {
    const { id } = await run(owner, 'health.save_visit', {
      memberId: teen.memberId,
      visitOn: '2026-04-07',
      followUpOn: '2027-04-07',
    });
    // Made for an adult, so the Teen doesn't have it.
    const [task] = await openTasks(owner, '2027-04-07');
    await run(owner, 'tasks.update', { id: task!.id, assigneeId: owner.memberId });
    const agent = await agentFor(teen, ['health:read', 'health:write'] as never);
    await run(agent, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await openTasks(owner, '2027-04-07')).toHaveLength(1);
    expect((await run(teen, 'health.get_visit', { id })).taskId).toBeNull();
  });
});

describe('a health file', () => {
  it('on records for different eyes is as private as the most private, in any order', async () => {
    const { id: draw } = await run(owner, 'health.save_test', { collectedOn: '2026-05-01', visibility: 'adults' });
    const { id: visit } = await run(owner, 'health.save_visit', { visitOn: '2026-05-01', visibility: 'only_me' });
    const [t, v] = [
      { type: 'test', id: draw },
      { type: 'visit', id: visit },
    ];
    for (const records of [
      [t, v],
      [v, t],
    ]) {
      const { id } = await run(owner, 'health.upload_document', {
        name: 'r.pdf',
        documentType: 'other',
        contentBase64: Buffer.from('%PDF-1.7 r').toString('base64'),
        records,
      });
      await run(owner, 'health.update_document', { id, title: 'Report' });
      const list = await run(owner, 'health.list_documents', {});
      expect(list.find((d: any) => d.id === id)).toMatchObject({ visibility: 'only_me', title: 'Report' });
      await refused(run(owner, 'health.update_document', { id, visibility: 'adults' }), 400);
    }
  });
});

describe('an optimal range', () => {
  it('for one pair of eyes doesn’t refuse one for others', async () => {
    const { id: biomarkerId } = await run(owner, 'health.save_biomarker', {
      key: 'ferritin-x',
      name: 'Ferritin X',
      domain: 'blood',
      category: 'other',
      canonicalUnit: 'ng/mL',
    });
    const range = { biomarkerId, startsOn: '2026-01-01', optimalLow: 30 };
    await run(teen, 'health.save_target', { ...range, visibility: 'only_me' });
    await run(owner, 'health.save_target', { ...range, memberId: teen.memberId, optimalLow: 50 });
    await refused(run(owner, 'health.save_target', { ...range, memberId: teen.memberId, optimalLow: 60 }), 409);
    // Whoever sees both goes by the more private one, on every page.
    const { id: testId } = await run(teen, 'health.save_test', { collectedOn: '2026-02-01', visibility: 'only_me' });
    await run(teen, 'health.save_result', { testId, biomarkerId, value: 40, unit: 'ng/mL' });
    const marker = await run(teen, 'health.get_biomarker', { id: biomarkerId });
    expect(marker.targets.map((t: any) => Number(t.optimalLow))).toEqual([30, 50]);
    expect(marker.results[0].inOptimalRange).toBe(true);
    expect((await run(teen, 'health.get_test', { id: testId })).results[0].inOptimalRange).toBe(true);
    // An adult's own comes before the adults'.
    await run(owner, 'health.save_target', { ...range, optimalLow: 50, visibility: 'adults' });
    await run(owner, 'health.save_target', { ...range, optimalLow: 30, visibility: 'only_me' });
    const own = await run(owner, 'health.get_biomarker', { id: biomarkerId });
    expect(own.targets.map((t: any) => t.visibility)).toEqual(['only_me', 'adults']);
  });
});

describe('an ID', () => {
  it('for the adults is never a Teen’s to see, whatever their role may do in Family', async () => {
    const { id } = await run(owner, 'ids.create', { memberId: teen.memberId, type: 'passport', visibility: 'adults' });
    const seen = await withLevel('family', 'view', () =>
      as(teen, () => db().selectFrom('identityDocuments').select('id').where('id', '=', id).execute()),
    );
    expect(seen).toEqual([]);
  });
  it('that is only its person’s reminds nobody else, and gives a task nobody else sees', async () => {
    const { id } = await run(teen, 'ids.create', {
      memberId: teen.memberId,
      type: 'state_id',
      visibility: 'only_me',
      expiresOn: '2027-08-15',
    });
    const { id: open } = await run(owner, 'ids.create', {
      memberId: teen.memberId,
      type: 'drivers_license',
      expiresOn: '2027-08-15',
    });
    expect([id, open]).toHaveLength(2);
    await dailyRound(owner.householdId, '2027-08-01');
    const told = async (who: Ctx) =>
      (
        await as(who, () => db().selectFrom('notifications').select('title').where('kind', '=', 'expiry').execute())
      ).map((n) => n.title);
    const [forTeen, forOwner, forKid] = [await told(teen), await told(owner), await told(kid)];
    expect(forTeen.some((t) => /state id/i.test(t))).toBe(true);
    expect(forTeen.some((t) => /driver/i.test(t))).toBe(true);
    expect(forOwner.some((t) => /state id/i.test(t))).toBe(false);
    expect(forOwner.some((t) => /driver/i.test(t))).toBe(true);
    expect(forKid).toEqual([]);
    await refused(run(teen, 'family.create_renewal_task', { id, assigneeId: adult.memberId }), 400);
    const { id: taskId } = await run(teen, 'family.create_renewal_task', { id });
    await refused(run(owner, 'tasks.get', { id: taskId }), 404);
    expect((await run(teen, 'tasks.get', { id: taskId })).title).toMatch(/^Renew Theo/);
  });
  it('for the adults gives a task for an adult', async () => {
    const { id } = await run(owner, 'ids.create', { memberId: kid.memberId, type: 'passport', visibility: 'adults' });
    await refused(run(owner, 'family.create_renewal_task', { id, assigneeId: teen.memberId }), 400);
    const { id: taskId } = await run(owner, 'family.create_renewal_task', { id, assigneeId: adult.memberId });
    await refused(run(teen, 'tasks.get', { id: taskId }), 404);
    expect((await run(adult, 'tasks.get', { id: taskId })).id).toBe(taskId);
  });
  it('for the adults has one task at a time, whoever has it', async () => {
    const { id } = await run(owner, 'ids.create', { memberId: kid.memberId, type: 'state_id', visibility: 'adults' });
    await run(owner, 'family.create_renewal_task', { id });
    await expect(run(adult, 'family.create_renewal_task', { id })).rejects.toMatchObject({
      status: 409,
      message: 'There is already a task to renew this.',
    });
  });
  it('made private takes its task from whoever no longer sees it, and gives its person one', async () => {
    const { id } = await run(owner, 'ids.create', {
      memberId: teen.memberId,
      type: 'passport',
      expiresOn: '2029-08-15',
      remindMonthsBefore: 2,
    });
    const { id: taskId } = await run(owner, 'family.create_renewal_task', { id });
    expect((await run(adult, 'tasks.get', { id: taskId })).id).toBe(taskId);
    await dailyRound(owner.householdId, '2029-08-01');
    const notices = (who: Ctx) =>
      as(who, () => db().selectFrom('notifications').select('id').where('sourceKey', 'like', `id:${id}:%`).execute());
    expect(await notices(owner)).toHaveLength(1);
    const { id: project } = await run(owner, 'projects.create', { name: 'Papers' });
    await run(owner, 'tasks.link', { id: taskId, to: { type: 'project', id: project } });
    await run(owner, 'work_items.create', { projectId: project, taskId, title: 'Take a photo' });
    // For the adults: the Owner keeps it, and nobody else sees it.
    await run(owner, 'ids.update', { id, visibility: 'adults' });
    expect((await run(owner, 'tasks.get', { id: taskId })).id).toBe(taskId);
    await refused(run(adult, 'tasks.get', { id: taskId }), 404);
    expect(await notices(teen)).toEqual([]);
    await run(owner, 'ids.update', { id, visibility: 'person_and_adults' });
    await dailyRound(owner.householdId, '2029-08-01');
    await system(() => db().updateTable('tasks').set({ private: false }).where('id', '=', taskId).execute());
    await run(teen, 'ids.update', { id, visibility: 'only_me' });
    expect([await notices(owner), await notices(teen)].map((n) => n.length)).toEqual([0, 1]);
    // What was to be done for it stays in the project.
    expect(JSON.stringify(await run(owner, 'projects.get', { id: project }))).toContain('Take a photo');
    await refused(run(owner, 'tasks.get', { id: taskId }), 404);
    expect(await openTasks(owner, '2029-06-15')).toEqual([]);
    expect(await openTasks(teen, '2029-06-15')).toMatchObject([{ assigneeId: teen.memberId }]);
  });
  it('that is only its person’s is in the security log without its kind', async () => {
    const { id } = await run(owner, 'ids.create', {
      memberId: owner.memberId,
      type: 'passport',
      visibility: 'only_me',
      number: 'X1',
    });
    expect((await logged('id.added'))[0]!.detail).toEqual({});
    await run(owner, 'ids.reveal', { id });
    expect((await logged('id.revealed'))[0]!.detail).toEqual({});
    await run(owner, 'ids.delete', { id });
    expect((await logged('id.deleted'))[0]!.detail).toEqual({});
    const { id: open } = await run(owner, 'ids.create', { memberId: owner.memberId, type: 'passport' });
    expect((await logged('id.added'))[0]!.detail).toEqual({ identityDocumentId: open, type: 'passport' });
  });
});

describe('files and folders', () => {
  it('go to a private contact’s folder only by whoever added them', async () => {
    const { id: contactId } = await run(adult, 'contacts.create', { displayName: 'Quiet', visibility: 'only_me' });
    await file(adult, { for: { type: 'contact', id: contactId } }, 'first.pdf');
    const folder = await folderOf(contactId);
    const { id } = await file(owner, {}, 'shared.pdf');
    await refused(run(adult, 'documents.update', { id, folderId: folder.id }));
    const { id: own } = await file(adult, {}, 'own.pdf');
    await run(adult, 'documents.update', { id: own, folderId: folder.id });
  });
  it('stay private when a private contact is deleted for good', async () => {
    const { id: contactId } = await run(adult, 'contacts.create', { displayName: 'Gone soon', visibility: 'only_me' });
    await file(adult, { for: { type: 'contact', id: contactId } }, 'letter.pdf');
    const folder = await folderOf(contactId);
    await system(() => db().deleteFrom('contacts').where('id', '=', contactId).execute());
    const kept = await system(() =>
      db().selectFrom('folders').select('privateTo').where('id', '=', folder.id).executeTakeFirstOrThrow(),
    );
    expect(kept.privateTo).toBe(adult.memberId);
    expect(
      await as(owner, () => db().selectFrom('folders').select('id').where('id', '=', folder.id).execute()),
    ).toEqual([]);
  });
  it('are deleted only by whoever made the folder, unless they have everyone’s documents', async () => {
    const { id } = await run(owner, 'documents.create_folder', { name: 'Taxes' });
    const now = { ...teen, access: { ...teen.access, documents: 'own' as const } };
    await withLevel('documents', 'own', async () => {
      await refused(run(now, 'documents.delete_folder', { id }));
      await refused(file(now, { for: { type: 'person', id: owner.memberId } }));
    });
    await run(owner, 'documents.delete_folder', { id });
  });
});

describe('refusals', () => {
  it('about a contact never say what the caller can’t see', async () => {
    const { id: org } = await run(owner, 'contacts.create', { displayName: 'Acme', kind: 'organization' });
    const { id: spy } = await run(adult, 'contacts.create', { displayName: 'Hush', visibility: 'only_me' });
    await run(adult, 'contacts.add_job', { contactId: spy, organizationId: org });
    await expect(run(owner, 'contacts.update', { id: org, kind: 'person' })).rejects.toMatchObject({
      status: 409,
      message: 'This contact has to stay an organization.',
    });
    const c = await doctor('Olga Rem');
    const blind = { ...owner, access: { ...owner.access, health: 'none' as const } };
    await expect(run(blind, 'contacts.update', { id: c, visibility: 'only_me' })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: 'This contact has to stay shared.',
    });
  });
  it('about a circle are the same whatever closes it', async () => {
    const task = async (who: Ctx, title: string, more: object = {}) =>
      (await run(who, 'tasks.create', { title, ...more })).id as string;
    const [a, b] = [await task(owner, 'A'), await task(owner, 'B')];
    await run(owner, 'tasks.wait_for', { id: a, on: { type: 'task', id: b } });
    const say = (id: string, on: string) =>
      run(owner, 'tasks.wait_for', { id, on: { type: 'task', id: on } }).then(
        () => 'fine',
        (e: Error) => e.message,
      );
    expect(await say(b, a)).toBe(await say(a, a));
    const { id: project } = await run(owner, 'projects.create', { name: 'Loop' });
    const { id: m } = await run(owner, 'milestones.create', { projectId: project, name: 'First' });
    const c = await task(owner, 'C', { links: [{ type: 'project', id: project }] });
    await run(owner, 'tasks.wait_for', { id: c, on: { type: 'milestone', id: m } });
    await expect(run(owner, 'tasks.set_milestone', { id: c, projectId: project, milestoneId: m })).rejects.toThrow(
      'This can’t go in that milestone.',
    );
  });
  it('a contact’s page says whether you added the doctor, never who did', async () => {
    const c = await doctor('Pia Holm');
    const mine = (await run(owner, 'contacts.get', { id: c })).provider;
    expect(mine).toMatchObject({ mine: true });
    const theirs = (await run(adult, 'contacts.get', { id: c })).provider;
    expect(theirs).toMatchObject({ mine: false });
    expect(JSON.stringify(theirs)).not.toContain(owner.memberId);
  });
});

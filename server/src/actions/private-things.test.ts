import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { addDocument } from './library.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { prepareUpload } from '../services/files.ts';
import { dailyRound } from '../services/jobs.ts';
import { addMember, freshHousehold } from '../test/helpers.ts';

// What is private shows no sign of itself, and what comes from it is as private as it is.
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
const as = <T>(ctx: Ctx, fn: () => Promise<T>) =>
  withScope({ kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId }, fn);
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
    await run(teen, 'health.save_care_team', { id: entry.id, visibility: 'person_and_adults' });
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
    const tasks = (who: Ctx) =>
      as(who, () =>
        db()
          .selectFrom('tasks')
          .select('dueOn')
          .where('dueOn', '=', '2027-04-05')
          .where('deletedAt', 'is', null)
          .execute(),
      );
    expect(await tasks(owner)).toHaveLength(1);
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await tasks(owner)).toEqual([]);
    expect(await tasks(teen)).toHaveLength(1);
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
  });
});

describe('an ID', () => {
  it('for the adults is never a Teen’s to see, whatever their role may do in Family', async () => {
    const { id } = await run(owner, 'ids.create', { memberId: teen.memberId, type: 'passport', visibility: 'adults' });
    const was = await system(() =>
      db().selectFrom('roleAccess').selectAll().where('role', '=', 'teen').where('area', '=', 'family').execute(),
    );
    const level = (l: string) =>
      system(() =>
        db()
          .updateTable('roleAccess')
          .set({ level: l as 'all' })
          .where('role', '=', 'teen')
          .where('area', '=', 'family')
          .execute(),
      );
    await level('view');
    try {
      expect(
        await as(teen, () => db().selectFrom('identityDocuments').select('id').where('id', '=', id).execute()),
      ).toEqual([]);
    } finally {
      await level(was[0]!.level);
    }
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
    const folder = await system(() =>
      db().selectFrom('folders').select('id').where('contactId', '=', contactId).executeTakeFirstOrThrow(),
    );
    const { id } = await file(owner, {}, 'shared.pdf');
    await refused(run(adult, 'documents.update', { id, folderId: folder.id }));
    const { id: own } = await file(adult, {}, 'own.pdf');
    await run(adult, 'documents.update', { id: own, folderId: folder.id });
  });
  it('stay private when a private contact is deleted for good', async () => {
    const { id: contactId } = await run(adult, 'contacts.create', { displayName: 'Gone soon', visibility: 'only_me' });
    await file(adult, { for: { type: 'contact', id: contactId } }, 'letter.pdf');
    const folder = await system(() =>
      db().selectFrom('folders').select('id').where('contactId', '=', contactId).executeTakeFirstOrThrow(),
    );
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
    const levels = (l: string) =>
      system(() =>
        db()
          .updateTable('roleAccess')
          .set({ level: l as 'all' })
          .where('role', '=', 'teen')
          .where('area', '=', 'documents')
          .execute(),
      );
    const was = teen.access.documents;
    await levels('own');
    const now = { ...teen, access: { ...teen.access, documents: 'own' as const } };
    try {
      await refused(run(now, 'documents.delete_folder', { id }));
      await expect(file(now, { for: { type: 'person', id: owner.memberId } })).rejects.toMatchObject({ status: 403 });
    } finally {
      await levels(was);
    }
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

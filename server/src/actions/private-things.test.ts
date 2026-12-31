import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { privateWith } from './health.ts';
import { addDocument } from './library.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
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
async function withLevel<T>(
  area: 'family' | 'documents' | 'health',
  to: 'view' | 'own' | 'all',
  fn: () => Promise<T>,
): Promise<T> {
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
    // Hiding is asked about first, and it is the Teen's own visit.
    const { approvalId } = await run(agent, 'health.save_visit', { id, visibility: 'only_me' });
    await decideApproval(teen, approvalId, true);
    expect(await openTasks(owner, '2027-04-07')).toHaveLength(1);
    expect((await run(teen, 'health.get_visit', { id })).taskId).toBeNull();
  });
});

describe('a change of who sees a visit', () => {
  const followed = async (dueOn: string) =>
    (await run(owner, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-06-01', followUpOn: dueOn }))
      .id as string;
  it('never fails for another draw with the same key, deleted or not', async () => {
    const draw = (key: string, more: object = {}) => ({
      days: [{ importKey: key, test: { collectedOn: '2026-06-02', ...more }, results: [] }],
    });
    for (const gone of [true, false]) {
      const key = `twin:${String(gone)}`;
      const { id: visitId } = await run(teen, 'health.save_visit', { visitOn: '2026-06-02' });
      await run(teen, 'health.import_results', draw(key, { visibility: 'only_me' }));
      const [mine] = await run(teen, 'health.list_tests', {}).then((r) => (r.tests ?? r) as { id: string }[]);
      await run(owner, 'health.import_results', { ...draw(key), memberId: teen.memberId });
      const all = await system(() =>
        db().selectFrom('healthTests').select(['id', 'visibility']).where('importKey', '=', key).execute(),
      );
      expect(all).toHaveLength(2);
      await system(() => db().updateTable('healthTests').set({ visitId }).where('importKey', '=', key).execute());
      if (gone) await run(teen, 'health.delete_test', { id: all.find((t) => t.visibility === 'only_me')!.id });
      expect(mine).toBeDefined();
      await run(teen, 'health.save_visit', { id: visitId, visibility: 'only_me' });
      const seen = await as(owner, () =>
        db().selectFrom('healthTests').select('id').where('visitId', '=', visitId).execute(),
      );
      expect(seen).toEqual([]);
    }
  });
  it('leaves the follow-up to whoever has it and sees the visit, with what is on it', async () => {
    const id = await followed('2027-06-03');
    const [task] = await openTasks(teen, '2027-06-03');
    await run(teen, 'tasks.update', { id: task!.id, notes: 'Ask about the knee' });
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await openTasks(teen, '2027-06-03')).toEqual([{ id: task!.id, assigneeId: teen.memberId }]);
    expect((await run(teen, 'tasks.get', { id: task!.id })).notes).toBe('Ask about the knee');
    await refused(run(owner, 'tasks.get', { id: task!.id }), 404);
  });
  it('leaves the follow-up to whoever has it and sees the visit, when their agent hides it too', async () => {
    const id = await followed('2027-06-07');
    const [task] = await openTasks(teen, '2027-06-07');
    const agent = await agentFor(teen, ['health:read', 'health:write', 'tasks:read', 'tasks:write'] as never);
    // Hiding is asked about first, and it is the Teen's own visit.
    const { approvalId } = await run(agent, 'health.save_visit', { id, visibility: 'only_me' });
    await decideApproval(teen, approvalId, true);
    expect(await openTasks(owner, '2027-06-07')).toEqual([]);
    expect(await openTasks(teen, '2027-06-07')).toEqual([{ id: task!.id, assigneeId: teen.memberId }]);
  });
  it('makes a follow-up that passes to someone else say whose it is', async () => {
    const id = await followed('2027-06-08');
    await run(owner, 'health.save_visit', { id, visibility: 'adults' });
    const [task] = await openTasks(owner, '2027-06-08');
    expect(await run(owner, 'tasks.get', { id: task!.id })).toMatchObject({ title: 'Book a follow-up visit for Theo' });
    await refused(run(teen, 'tasks.get', { id: task!.id }), 404);
  });
  it('is all that moves a task: one given away since stays with whoever has it', async () => {
    const { id } = await run(owner, 'health.save_visit', {
      visitOn: '2026-06-04',
      visibility: 'only_me',
      followUpOn: '2027-06-04',
    });
    const [task] = await openTasks(owner, '2027-06-04');
    await run(owner, 'tasks.update', { id: task!.id, assigneeId: adult.memberId });
    await run(owner, 'health.save_visit', { id, summary: 'All well', visibility: 'only_me' });
    expect(await openTasks(adult, '2027-06-04')).toMatchObject([{ id: task!.id }]);
  });
  it('leaves the person the doctor they added themselves', async () => {
    const c = await doctor('Cy Orr');
    const { id } = await run(teen, 'health.save_visit', { visitOn: '2026-06-05', contactId: c });
    await run(owner, 'health.save_visit', { id, visibility: 'adults' });
    expect(await teamOf(teen, teen, c)).toHaveLength(1);
  });
  it('leaves the adults an entry they keep for themselves, with what they wrote on it', async () => {
    const c = await doctor('Ed Quill');
    const { id } = await run(owner, 'health.save_visit', {
      memberId: teen.memberId,
      visitOn: '2026-06-05',
      contactId: c,
    });
    const [entry] = await teamOf(owner, teen, c);
    await run(owner, 'health.save_care_team', { id: entry.id, notes: 'Between us', visibility: 'adults' });
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await teamOf(teen, teen, c)).toEqual([]);
    expect(await teamOf(owner, teen, c)).toMatchObject([{ id: entry.id, notes: 'Between us', visibility: 'adults' }]);
  });
  it('leaves its person the follow-up they made themselves, and gives the adult who hid it another', async () => {
    const { id } = await run(teen, 'health.save_visit', { visitOn: '2026-06-09', followUpOn: '2027-06-09' });
    const [mine] = await openTasks(teen, '2027-06-09');
    await run(teen, 'tasks.update', { id: mine!.id, notes: 'My own words' });
    await run(owner, 'health.save_visit', { id, visibility: 'adults' });
    expect(await run(teen, 'tasks.get', { id: mine!.id })).toMatchObject({ notes: 'My own words' });
    const [theirs] = await openTasks(owner, '2027-06-09');
    expect(theirs).toMatchObject({ assigneeId: owner.memberId });
    expect((await run(owner, 'health.get_visit', { id })).taskId).toBe(theirs!.id);
    // Shown and hidden again, neither is made twice.
    await run(owner, 'health.save_visit', { id, visibility: 'person_and_adults' });
    await run(owner, 'health.save_visit', { id, visibility: 'adults' });
    expect(await openTasks(owner, '2027-06-09')).toEqual([theirs]);
    expect(await openTasks(teen, '2027-06-09')).toMatchObject([{ id: mine!.id }]);
  });
  it('reaches every turn of a follow-up that repeats', async () => {
    const id = await followed('2027-06-10');
    const [first] = await openTasks(teen, '2027-06-10');
    await run(owner, 'tasks.update', {
      id: first!.id,
      assigneeId: owner.memberId,
      repeat: { unit: 'day', every: 1 },
    });
    const { nextId } = await run(owner, 'tasks.complete', { id: first!.id });
    expect((await run(owner, 'tasks.get', { id: nextId })).id).toBe(nextId);
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    await refused(run(owner, 'tasks.get', { id: nextId }), 404);
  });
  it('waits for what is being put on it, and takes that along', async () => {
    const { id: visitId } = await run(owner, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-06-11' });
    let hiding: Promise<unknown> | undefined;
    const note = await as(owner, async () => {
      expect(await privateWith({ visitId }, undefined)).toBeUndefined();
      hiding = run(teen, 'health.save_visit', { id: visitId, visibility: 'only_me' });
      await new Promise((done) => setTimeout(done, 150));
      return db()
        .insertInto('healthNotes')
        .values({
          memberId: teen.memberId,
          noteType: 'observation',
          notedOn: '2026-06-11',
          body: 'Said at the desk',
          visitId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    });
    await hiding;
    const seenBy = (who: Ctx) =>
      as(who, () => db().selectFrom('healthNotes').select('visibility').where('id', '=', note.id).execute());
    expect(await seenBy(owner)).toEqual([]);
    expect(await seenBy(teen)).toEqual([{ visibility: 'only_me' }]);
  });
  it('leaves the adults a doctor one of them added, though it was merged with one a visit brought', async () => {
    const [a, b] = [await doctor('Dee Park'), await doctor('Dee Parks')];
    const { id } = await run(teen, 'health.save_visit', { visitOn: '2026-06-06', contactId: a });
    await run(owner, 'health.save_care_team', { memberId: teen.memberId, contactId: b, notes: 'Rang them' });
    await run(owner, 'contacts.merge', { keepId: a, mergeId: b });
    await run(teen, 'health.save_visit', { id, visibility: 'only_me' });
    expect(await teamOf(owner, teen, a)).toMatchObject([{ notes: 'Rang them' }]);
  });
});

describe('a doctor on someone’s care team', () => {
  it('is no secret kept by a refusal, and is there once for whoever sees both', async () => {
    const c = await doctor('Eli Marsh');
    await run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: c });
    const now = { ...teen, access: { ...teen.access, health: 'all' as const } };
    await withLevel('health', 'all', async () => {
      expect(await teamOf(now, kid, c)).toEqual([]);
      await run(now, 'health.save_care_team', { memberId: kid.memberId, contactId: c, visibility: 'everyone' });
      expect(await teamOf(now, kid, c)).toHaveLength(1);
    });
    const d = await doctor('Fay Marsh');
    await run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: d });
    await refused(
      run(owner, 'health.save_care_team', { memberId: kid.memberId, contactId: d, visibility: 'everyone' }),
      409,
    );
  });
});

describe('two records that whoever sees both would see twice', () => {
  const of = () => ({ memberId: kid.memberId });
  it('aren’t made by a change either', async () => {
    const [a, b] = [await doctor('Gia Marsh'), await doctor('Hal Marsh')];
    await run(owner, 'health.save_care_team', { ...of(), contactId: a });
    const { id } = await run(owner, 'health.save_care_team', { ...of(), contactId: b, visibility: 'everyone' });
    await refused(run(owner, 'health.save_care_team', { id, contactId: a }), 409);
    await run(owner, 'health.save_test', { ...of(), collectedOn: '2026-05-01', accessionNumber: 'T-1' });
    const { id: draw } = await run(owner, 'health.save_test', {
      ...of(),
      collectedOn: '2026-05-01',
      visibility: 'everyone',
    });
    await refused(run(owner, 'health.save_test', { id: draw, accessionNumber: 'T-1' }), 409);
    await run(owner, 'health.save_test', { id: draw, accessionNumber: 'T-2' });
  });
  it('and are there already don’t keep either from being changed', async () => {
    const c = await doctor('Ivy Marsh');
    await run(owner, 'health.save_care_team', { ...of(), contactId: c });
    const now = { ...teen, access: { ...teen.access, health: 'all' as const } };
    const { id } = await withLevel('health', 'all', () =>
      run(now, 'health.save_care_team', { ...of(), contactId: c, visibility: 'everyone' }),
    );
    await run(owner, 'health.save_care_team', { id, contactId: c, notes: 'Two doors down', visibility: 'everyone' });
    expect((await teamOf(owner, kid, c)).map((e: any) => e.notes)).toContain('Two doors down');
  });
  it('aren’t brought by an import', async () => {
    await run(owner, 'health.save_test', {
      ...of(),
      collectedOn: '2026-05-02',
      accessionNumber: 'T-3',
      visibility: 'everyone',
    });
    const day = { importKey: 'typed:1', test: { collectedOn: '2026-05-02', accessionNumber: 'T-3' }, results: [] };
    const send = (visibility: string) =>
      run(owner, 'health.import_results', { ...of(), days: [{ ...day, test: { ...day.test, visibility } }] });
    expect((await send('person_and_adults')).tests).toMatchObject({ failed: 1, problems: [{ code: 'CONFLICT' }] });
  });
  it('are one doctor once two contacts are merged, seen by no more than saw either', async () => {
    const pair = async (n: string, x: string, y: string) => {
      const [keepId, mergeId] = [await doctor(n), await doctor(`${n}s`)];
      await run(owner, 'health.save_care_team', { ...of(), contactId: keepId, visibility: x });
      await run(owner, 'health.save_care_team', { ...of(), contactId: mergeId, visibility: y, notes: 'Rang' });
      await run(owner, 'contacts.merge', { keepId, mergeId });
      return teamOf(owner, kid, keepId);
    };
    const one = [{ visibility: 'person_and_adults', notes: 'Rang' }];
    expect(await pair('Jo Lind', 'everyone', 'person_and_adults')).toMatchObject(one);
    expect(await pair('Kay Lind', 'person_and_adults', 'everyone')).toMatchObject(one);
    expect(await pair('Lou Lind', 'adults', 'everyone')).toHaveLength(2);
  });
});

describe('what a person wrote', () => {
  it('can’t be put where only the adults would see it', async () => {
    const { id: visitId } = await run(owner, 'health.save_visit', {
      memberId: teen.memberId,
      visitOn: '2026-06-07',
      visibility: 'adults',
    });
    const { id: testId } = await run(teen, 'health.save_test', { collectedOn: '2026-06-07' });
    const { id: note } = await run(teen, 'health.save_note', {
      noteType: 'observation',
      notedOn: '2026-06-07',
      body: 'Mine',
    });
    await refused(run(owner, 'health.save_test', { id: testId, visitId }), 400);
    await refused(run(owner, 'health.save_note', { id: note, visitId }), 400);
    expect((await run(teen, 'health.get_test', { id: testId })).id).toBe(testId);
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
  it('go on two records of a visit while it is hidden, and both are done', async () => {
    for (let n = 0; n < 12; n++) {
      const { id: visitId } = await run(owner, 'health.save_visit', { memberId: teen.memberId, visitOn: '2026-05-02' });
      const records: { type: string; id: string }[] = [];
      for (const day of ['2026-05-02', '2026-05-03', '2026-05-04']) {
        const { id } = await run(owner, 'health.save_test', { memberId: teen.memberId, collectedOn: day, visitId });
        records.unshift({ type: 'test', id });
      }
      const [put, hid] = await Promise.allSettled([
        run(owner, 'health.upload_document', {
          memberId: teen.memberId,
          name: 'r.pdf',
          documentType: 'other',
          contentBase64: Buffer.from('%PDF-1.7 r').toString('base64'),
          records: n % 2 ? records : [...records, { type: 'visit', id: visitId }],
        }),
        new Promise((done) => setTimeout(done, n)).then(() =>
          run(teen, 'health.save_visit', { id: visitId, visibility: 'only_me' }),
        ),
      ]);
      expect(hid).toMatchObject({ status: 'fulfilled' });
      if (put.status === 'rejected') expect(put.reason).toMatchObject({ status: 404 });
      else
        expect(
          (await run(owner, 'health.list_documents', { memberId: teen.memberId })).filter(
            (d: any) => d.id === put.value.id,
          ),
        ).toEqual([]);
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
  it('made private takes along every task it ever had', async () => {
    const { id } = await run(owner, 'ids.create', {
      memberId: teen.memberId,
      type: 'passport',
      expiresOn: '2031-01-10',
    });
    const { id: first } = await run(owner, 'family.create_renewal_task', { id });
    await run(owner, 'tasks.complete', { id: first });
    const { id: second } = await run(owner, 'family.create_renewal_task', { id });
    await run(owner, 'tasks.update', { id: second, repeat: { unit: 'year', every: 1 } });
    const { nextId } = await run(owner, 'tasks.complete', { id: second });
    for (const t of [first, second, nextId]) expect((await run(adult, 'tasks.get', { id: t })).id).toBe(t);
    // What it is for stays with the server.
    expect(JSON.stringify(await run(adult, 'tasks.get', { id: first }))).not.toContain(id);
    await run(owner, 'ids.update', { id, visibility: 'adults' });
    for (const t of [first, second, nextId]) await refused(run(adult, 'tasks.get', { id: t }), 404);
    expect((await run(owner, 'tasks.get', { id: nextId })).id).toBe(nextId);
    await run(owner, 'ids.update', { id, visibility: 'person_and_adults' });
    await run(teen, 'ids.update', { id, visibility: 'only_me' });
    await refused(run(owner, 'tasks.get', { id: nextId }), 404);
  });
  it('made private while someone adds its task leaves nobody else the task', async () => {
    const seen: string[] = [];
    for (let n = 0; n < 8; n++) {
      const { id } = await run(owner, 'ids.create', { memberId: teen.memberId, type: 'other' });
      const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
      const [made] = await Promise.allSettled([
        run(owner, 'family.create_renewal_task', { id }),
        wait(n * 2).then(() => run(teen, 'ids.update', { id, visibility: 'only_me' })),
      ]);
      if (made.status === 'fulfilled')
        await run(adult, 'tasks.get', { id: made.value.id }).then(
          () => seen.push(made.value.id),
          (e: unknown) => expect(e).toMatchObject({ status: 404 }),
        );
    }
    expect(seen).toEqual([]);
  });
  it('made private while its repeating task is finished, moved or copied lets both be done', async () => {
    const { id: project } = await run(owner, 'projects.create', { name: 'Papers' });
    const seen: unknown[] = [];
    for (let n = 0; n < 18; n++) {
      const { id } = await run(owner, 'ids.create', { memberId: teen.memberId, type: 'passport' });
      const { id: task } = await run(owner, 'family.create_renewal_task', { id });
      const { id: other } = await run(owner, 'tasks.create', { title: 'Beside it' });
      await run(owner, 'tasks.update', { id: task, repeat: { unit: 'year', every: 1 } });
      await run(owner, 'tasks.link', { id: task, to: { type: 'project', id: project } });
      const [name, input] = [
        ['tasks.complete', { id: task }],
        ['tasks.rank', { id: task, after: other }],
        ['projects.copy', { id: project, name: 'Again', startedOn: '2026-07-01' }],
      ][n % 3] as [string, object];
      const [did, hid] = await Promise.allSettled([
        new Promise((done) => setTimeout(done, n % 5)).then(() => run(owner, name, input)),
        run(teen, 'ids.update', { id, visibility: 'only_me' }),
      ]);
      expect(hid).toMatchObject({ status: 'fulfilled' });
      // Hidden first, there is no such task any more.
      if (did.status === 'rejected') expect(did.reason).toMatchObject({ status: 404 });
      seen.push(
        ...(await as(adult, () =>
          db()
            .selectFrom('tasks')
            .select(['id', 'title'])
            .where('identityDocumentId', '=', id)
            .where('completedAt', 'is', null)
            .execute(),
        )),
      );
    }
    expect(seen).toEqual([]);
  });
  it('is waited for by a copy of the project its task is in, and hides the copy’s too', async () => {
    const { id: project } = await run(owner, 'projects.create', { name: 'Visa' });
    const { id } = await run(owner, 'ids.create', { memberId: teen.memberId, type: 'passport' });
    const { id: task } = await run(owner, 'family.create_renewal_task', { id });
    await run(owner, 'tasks.link', { id: task, to: { type: 'project', id: project } });
    const named = (who: Ctx, projectId: string) =>
      as(who, () =>
        db()
          .selectFrom('tasks as t')
          .innerJoin('taskProjects as l', 'l.taskId', 't.id')
          .select('t.title')
          .where('l.projectId', '=', projectId)
          .where('t.deletedAt', 'is', null)
          .execute(),
      );
    const before = await run(adult, 'projects.copy', { id: project, name: 'Before', startedOn: '2026-07-01' });
    expect(await named(adult, before.id)).toHaveLength(1);
    let copying: Promise<{ id: string }> | undefined;
    await as(teen, async () => {
      await db().updateTable('identityDocuments').set({ visibility: 'only_me' }).where('id', '=', id).execute();
      copying = run(adult, 'projects.copy', { id: project, name: 'During', startedOn: '2026-07-01' });
      await new Promise((done) => setTimeout(done, 200));
      await db().updateTable('identityDocuments').set({ visibility: 'everyone' }).where('id', '=', id).execute();
    });
    const during = await copying!;
    await run(teen, 'ids.update', { id, visibility: 'only_me' });
    for (const c of [before.id, during.id]) expect(await named(adult, c)).toEqual([]);
  });
  it('for the adults can have a task again once the one who had it has left', async () => {
    const gone = await addMember(owner, 'Gil', 'adult');
    const { id } = await run(owner, 'ids.create', { memberId: kid.memberId, type: 'passport', visibility: 'adults' });
    await run(gone, 'family.create_renewal_task', { id });
    const { id: open } = await run(owner, 'ids.create', { memberId: kid.memberId, type: 'state_id' });
    const { id: shared } = await run(gone, 'family.create_renewal_task', { id: open });
    await run(owner, 'tasks.update', { id: shared, assigneeId: null });
    await system(() =>
      db().updateTable('members').set({ deletedAt: new Date() }).where('id', '=', gone.memberId).execute(),
    );
    await run(owner, 'family.create_renewal_task', { id });
    await run(owner, 'ids.update', { id: open, visibility: 'adults' });
    await expect(run(owner, 'family.create_renewal_task', { id: open })).rejects.toMatchObject({ status: 409 });
    const now = await as(owner, () =>
      db().selectFrom('identityDocuments').select('renewalTaskId').where('id', '=', open).executeTakeFirstOrThrow(),
    );
    expect((await run(owner, 'tasks.get', { id: now.renewalTaskId })).id).toBe(now.renewalTaskId);
  });
  it('made private takes along what says its task can start', async () => {
    const { id } = await run(owner, 'ids.create', { memberId: teen.memberId, type: 'state_id' });
    const { id: taskId } = await run(owner, 'family.create_renewal_task', { id, assigneeId: adult.memberId });
    const { id: first } = await run(owner, 'tasks.create', { title: 'Find the old one' });
    await run(owner, 'tasks.wait_for', { id: taskId, on: { type: 'task', id: first } });
    await run(owner, 'tasks.complete', { id: first });
    const told = () =>
      as(adult, () =>
        db().selectFrom('notifications').select('id').where('sourceKey', 'like', `ready:${taskId}:%`).execute(),
      );
    expect(await told()).toHaveLength(1);
    await run(teen, 'ids.update', { id, visibility: 'only_me' });
    expect(await told()).toEqual([]);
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

import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { memberScope, runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { isPrivateFile, lockFolders } from '../services/folders.ts';
import { namesPrivate } from '../services/requests.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// People arrange files in folders of their own, in the library and inside an item's folder.
let owner: Ctx, adult: Ctx, teen: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
const upload = (ctx: Ctx, name: string, extra: object = {}): Promise<string> =>
  run(ctx, 'documents.upload', { name, contentBase64: PDF, ...extra }).then((d) => d.id);
const folder = (ctx: Ctx, name: string, extra: object = {}): Promise<string> =>
  run(ctx, 'documents.create_folder', { name, ...extra }).then((d) => d.id);
const tree = (ctx: Ctx, of?: object) => run(ctx, 'documents.tree', of ? { for: of } : {});
const names = async (ctx: Ctx, input: object) =>
  (await run(ctx, 'documents.list', input)).files.map((f: any) => f.name).sort();
const place = async (ctx: Ctx, id: string, of?: object) => (await tree(ctx, of)).folders.find((f: any) => f.id === id);
const section = async (root: string): Promise<string> =>
  (await tree(owner)).folders.find((f: any) => f.root === root).id;
const purchase = async (item: string) => ({
  type: 'purchase',
  id: (await run(owner, 'purchases.create', { item })).id as string,
});

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen] = [await addMember(owner, 'Ash', 'adult'), await addMember(owner, 'Tee', 'teen')];
});

describe('folders in an item', () => {
  it('are made before it has any file, and their files are still the item’s', async () => {
    const of = await purchase('House');
    expect(await tree(owner, of)).toEqual({ home: null, all: 0, loose: 0, elsewhere: 0, folders: [] });
    const closing = await folder(owner, 'Closing', { for: of }),
      deeds = await folder(owner, 'Deeds', { parentId: closing });
    await upload(owner, 'survey.pdf', { for: of });
    await upload(owner, 'deed.pdf', { folderId: deeds, kind: 'deed' });
    const policy = await upload(owner, 'policy.pdf');
    await run(owner, 'documents.link', { id: policy, to: of });
    const t = await tree(owner, of);
    expect(t).toMatchObject({ all: 3, loose: 1, elsewhere: 1 });
    expect(t.folders).toMatchObject([
      { id: closing, parentId: t.home, files: 0, item: null },
      { id: deeds, parentId: closing, files: 1 },
    ]);
    expect(await names(owner, { for: of })).toEqual(['deed.pdf', 'policy.pdf', 'survey.pdf']);
    expect(await names(owner, { for: of, place: 'loose' })).toEqual(['survey.pdf']);
    expect(await names(owner, { for: of, place: 'kept' })).toEqual(['deed.pdf', 'survey.pdf']);
    expect(await names(owner, { for: of, place: 'elsewhere' })).toEqual(['policy.pdf']);
    expect(await names(owner, { for: of, folderId: closing })).toEqual([]);
    expect(await names(owner, { for: of, folderId: closing, search: 'DEED' })).toEqual(['deed.pdf']);
    const all = await run(owner, 'documents.of_item', { for: of });
    expect(all.files.map((f: any) => [f.name, f.linked]).sort()).toEqual([
      ['deed.pdf', false],
      ['policy.pdf', true],
      ['survey.pdf', false],
    ]);
    // One in a folder inside it is there already.
    const deed = all.files.find((f: any) => f.name === 'deed.pdf').id;
    await refused(run(owner, 'documents.link', { id: deed, to: of }), 409);
    const listed = (await run(owner, 'purchases.list', { limit: 50 })).purchases.find((p: any) => p.id === of.id);
    expect(listed.hasClosingPapers).toBe(true);
    // They go with it when it goes with its files.
    await run(owner, 'purchases.delete', { id: of.id, files: 'delete' });
    expect((await run(owner, 'documents.search', { search: 'deed' })).files).toEqual([]);
    expect(await place(owner, deeds)).toBeUndefined();
  });
  it('are never for an item someone can’t reach', async () => {
    const agent = await agentFor(owner);
    for (const [who, id] of [
      [agent, owner.memberId],
      [teen, owner.memberId],
    ] as const)
      await refused(run(who, 'documents.create_folder', { name: 'x', for: { type: 'person', id } }));
    await refused(run(agent, 'documents.tree', { for: { type: 'person', id: owner.memberId } }));
    await refused(run(agent, 'documents.list', { for: { type: 'person', id: owner.memberId } }));
    const hidden = await run(adult, 'contacts.create', { displayName: 'Secret', visibility: 'only_me' });
    await refused(run(owner, 'documents.create_folder', { name: 'x', for: { type: 'contact', id: hidden.id } }), 400);
  });
});

describe('files that can be shown on an item too', () => {
  it('leave out its own, those on it already and health files', async () => {
    const of = await purchase('Boiler'),
      inside = await folder(owner, 'Papers', { for: of });
    await upload(owner, 'boiler home.pdf', { for: of });
    await upload(owner, 'boiler inside.pdf', { folderId: inside });
    await run(owner, 'documents.link', { id: await upload(owner, 'boiler linked.pdf'), to: of });
    await upload(owner, 'boiler loose.pdf');
    await run(owner, 'health.upload_document', { name: 'boiler burn.pdf', documentType: 'other', contentBase64: PDF });
    const found = async (more: object) =>
      (await run(owner, 'documents.search', { search: 'boiler', ...more })).files.map((f: any) => f.name);
    expect(await found({})).toHaveLength(5);
    expect(await found({ notOn: of })).toEqual(['boiler loose.pdf']);
  });
});

describe('moving files', () => {
  it('moves all of them, or none', async () => {
    const to = await folder(owner, 'Taxes'),
      [a, b] = [await upload(owner, 'a.pdf'), await upload(owner, 'b.pdf')];
    await run(owner, 'documents.move', { ids: [a, b, a], folderId: to });
    expect(await names(owner, { folderId: to })).toEqual(['a.pdf', 'b.pdf']);
    const labs = (
      await run(owner, 'health.upload_document', { name: 'l.pdf', documentType: 'lab_report', contentBase64: PDF })
    ).id;
    const scan = (await run(owner, 'documents.search', { search: 'l.pdf' })).files[0].id;
    expect(labs).toBeTruthy();
    await refused(run(owner, 'documents.move', { ids: [a, scan], folderId: null }), 400);
    await refused(run(owner, 'documents.move', { ids: [a, scan], folderId: to }), 400);
    await refused(run(owner, 'documents.move', { ids: [a], folderId: await section('trips') }), 400);
    expect(await names(owner, { folderId: to })).toEqual(['a.pdf', 'b.pdf']);
    await run(owner, 'documents.move', { ids: [a, b], folderId: null });
    expect(await names(owner, { place: 'loose' })).toEqual(expect.arrayContaining(['a.pdf', 'b.pdf']));
  });
  it('keeps someone else’s file out of a private folder', async () => {
    const { id } = await run(adult, 'contacts.create', { displayName: 'Quiet', visibility: 'only_me' }),
      inside = await folder(adult, 'Inside', { for: { type: 'contact', id } }),
      theirs = await upload(owner, 'theirs.pdf'),
      own = await upload(adult, 'own.pdf');
    await refused(run(adult, 'documents.move', { ids: [own, theirs], folderId: inside }));
    await run(adult, 'documents.move', { ids: [own], folderId: inside });
    expect(await names(owner, { search: 'own.pdf' })).toEqual([]);
    // Out again is sharing it, which an agent asks for first.
    const agent = await agentFor(adult);
    await refused(run(owner, 'documents.move', { ids: [own], folderId: null }), 404);
    expect(await run(agent, 'documents.move', { ids: [own], folderId: null })).toMatchObject({
      status: 'pending_approval',
    });
    expect(await run(agent, 'documents.move_folder', { id: inside, parentId: null })).toMatchObject({
      status: 'pending_approval',
    });
    expect(await names(owner, { search: 'own.pdf' })).toEqual([]);
  });
});

describe('a contact made private', () => {
  it('takes nobody else’s files with it', async () => {
    const { id } = await run(adult, 'contacts.create', { displayName: 'Plumber' }),
      of = { type: 'contact', id },
      taxes = await folder(owner, 'Taxes of ours');
    await upload(owner, 'return.pdf', { folderId: taxes });
    await upload(adult, 'quote.pdf', { for: of });
    await run(adult, 'documents.move_folder', { id: taxes, parentId: (await tree(adult, of)).home });
    await refused(run(adult, 'contacts.update', { id, visibility: 'only_me' }), 409);
    await refused(run(await agentFor(adult), 'contacts.update', { id, visibility: 'only_me' }), 409);
    expect(await names(owner, { search: 'return.pdf' })).toEqual(['return.pdf']);
    // An agent that may not see Documents is told the same.
    const blind = await agentFor(adult, [
      'contacts:read',
      'contacts:write',
      'private_contacts:read',
      'private_contacts:write',
    ]);
    await refused(run(blind, 'contacts.update', { id, visibility: 'only_me' }), 409);
    await run(owner, 'documents.move_folder', { id: taxes, parentId: null });
    await run(adult, 'contacts.update', { id, visibility: 'only_me' });
    await run(adult, 'contacts.update', { id, visibility: 'only_me', notes: 'Rings twice' });
    expect(await names(owner, { search: 'quote.pdf' })).toEqual([]);
  });
});

describe('moving folders', () => {
  it('takes what is in them, and never inside themselves', async () => {
    const [a, b] = [await folder(owner, 'Outer'), await folder(owner, 'Inner')];
    await upload(owner, 'inner.pdf', { folderId: b });
    await run(owner, 'documents.move_folder', { id: b, parentId: a });
    expect(await place(owner, b)).toMatchObject({ parentId: a, files: 1 });
    await refused(run(owner, 'documents.move_folder', { id: a, parentId: b }), 400);
    await refused(run(owner, 'documents.move_folder', { id: a, parentId: a }), 400);
    const of = await purchase('Boat');
    await upload(owner, 'title.pdf', { for: of });
    await run(owner, 'documents.move_folder', { id: a, parentId: (await tree(owner, of)).home });
    expect(await names(owner, { for: of })).toEqual(['inner.pdf', 'title.pdf']);
  });
  it('at the same time never puts two inside each other', async () => {
    const [a, b] = [await folder(owner, 'Left'), await folder(owner, 'Right')];
    const done = await Promise.allSettled([
      run(owner, 'documents.move_folder', { id: a, parentId: b }),
      run(owner, 'documents.move_folder', { id: b, parentId: a }),
    ]);
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
  it('keeps the order people give them', async () => {
    const top = await folder(owner, 'Order'),
      [x, y, z] = [
        await folder(owner, 'X', { parentId: top }),
        await folder(owner, 'Y', { parentId: top }),
        await folder(owner, 'Z', { parentId: top }),
      ];
    const order = async () =>
      (await tree(owner)).folders.filter((f: any) => f.parentId === top).map((f: any) => f.name);
    expect(await order()).toEqual(['X', 'Y', 'Z']);
    await run(owner, 'documents.move_folder', { id: z, parentId: top, before: x });
    expect(await order()).toEqual(['Z', 'X', 'Y']);
    await run(owner, 'documents.move_folder', { id: z, parentId: top, before: null });
    expect(await order()).toEqual(['X', 'Y', 'Z']);
    await run(owner, 'documents.move_folder', { id: y, parentId: null });
    await run(owner, 'documents.move_folder', { id: y, parentId: top, before: x });
    // A new one goes last.
    await folder(owner, 'A', { parentId: top });
    expect(await order()).toEqual(['Y', 'X', 'Z', 'A']);
    await refused(run(owner, 'documents.move_folder', { id: z, parentId: top, before: top }), 404);
    // Alike in name, they still have one order, whatever the database gives first.
    const alike = await folder(owner, 'Alike'),
      twins = [];
    for (let n = 0; n < 4; n++) twins.push(await folder(owner, 'Same', { parentId: alike }));
    await run(owner, 'documents.rename_folder', { id: twins[0], name: 'Other' });
    await run(owner, 'documents.rename_folder', { id: twins[0], name: 'Same' });
    expect((await tree(owner)).folders.filter((f: any) => f.parentId === alike).map((f: any) => f.id)).toEqual(twins);
    // Put where it already is, it keeps its place.
    const before = (await tree(owner)).folders.map((f: any) => f.id);
    await run(owner, 'documents.move_folder', { id: before.find((f: string) => [x, y, z].includes(f)), parentId: top });
    expect((await tree(owner)).folders.map((f: any) => f.id)).toEqual(before);
  });
  it('leaves the app’s sections, and items’ folders in theirs', async () => {
    const [trips, purchases] = [await section('trips'), await section('purchases')];
    await refused(run(owner, 'documents.move_folder', { id: trips, parentId: null }), 400);
    const of = await purchase('Tent'),
      other = await purchase('Stove');
    for (const i of [of, other]) await upload(owner, 'r.pdf', { for: i });
    const [home, next] = [(await tree(owner, of)).home, (await tree(owner, other)).home];
    for (const parentId of [null, trips, next])
      await refused(run(owner, 'documents.move_folder', { id: home, parentId }), 400);
    const old = await folder(owner, 'Camping', { parentId: purchases });
    await run(owner, 'documents.move_folder', { id: home, parentId: old });
    expect((await tree(owner, of)).home).toBe(home);
    // Nor by way of the folder it is in.
    for (const parentId of [null, trips, next])
      await refused(run(owner, 'documents.move_folder', { id: old, parentId }), 400);
    await run(owner, 'documents.delete_folder', { id: old });
    expect(await place(owner, home)).toMatchObject({ parentId: purchases });
  });
  it('keeps health folders with their person', async () => {
    const health = (await tree(owner)).folders.filter((f: any) => f.item?.type === 'health');
    const of = (who: Ctx) => health.find((f: any) => f.item.id === who.memberId).id;
    const labs = await folder(owner, 'Labs', { parentId: of(owner) }),
      plain = await folder(owner, 'Plain');
    for (const [id, parentId] of [
      [labs, of(adult)],
      [labs, null],
      [labs, plain],
      [plain, labs],
      [plain, await section('health')],
      [labs, await section('health')],
    ])
      await refused(run(owner, 'documents.move_folder', { id, parentId }), 400);
    await run(owner, 'documents.move_folder', { id: labs, parentId: of(owner), before: null });
    await refused(run(teen, 'documents.move_folder', { id: labs, parentId: of(owner), before: null }), 404);
  });
  it('never hides what someone else added in a private folder', async () => {
    const { id } = await run(adult, 'contacts.create', { displayName: 'Hush', visibility: 'only_me' });
    await upload(adult, 'h.pdf', { for: { type: 'contact', id } });
    const { home } = await tree(adult, { type: 'contact', id }),
      shared = await folder(adult, 'Shared');
    const theirs = await upload(owner, 'theirs2.pdf', { folderId: shared });
    await refused(run(adult, 'documents.move_folder', { id: shared, parentId: home }));
    await run(owner, 'documents.delete', { id: theirs });
    await run(adult, 'documents.move_folder', { id: shared, parentId: home });
    expect(await place(owner, shared)).toBeUndefined();
  });
  it('stops at the same depth as making one does', async () => {
    let parentId = await folder(owner, 'Deep 1');
    for (let n = 2; n < 20; n++) parentId = await folder(owner, `Deep ${n}`, { parentId });
    const two = await folder(owner, 'Two');
    await folder(owner, 'Levels', { parentId: two });
    await refused(run(owner, 'documents.move_folder', { id: two, parentId }), 400);
    await run(owner, 'documents.move_folder', { id: await folder(owner, 'One'), parentId });
  });
});

describe('a Teen, who has only their own files', () => {
  it('sees what is filed inside their Family folder', async () => {
    const me = { type: 'person', id: teen.memberId };
    const inside = await folder(owner, 'School', { for: me });
    await upload(owner, 'report.pdf', { folderId: inside });
    await upload(owner, 'talk.pdf', { folderId: inside, visibility: 'adults' });
    expect(await names(teen, { for: me })).toEqual(['report.pdf']);
    expect(await tree(teen, me)).toMatchObject({ all: 1, folders: [{ name: 'School', files: 1 }] });
    // Someone they didn't make a folder for keeps theirs.
    await refused(run(teen, 'documents.move_folder', { id: inside, parentId: null }));
  });
  it('never sees more by moving a folder into their own', async () => {
    const box = await folder(teen, 'Box');
    await upload(owner, 'not yours.pdf', { folderId: box });
    const mine = await folder(teen, 'Mine', { for: { type: 'person', id: teen.memberId } });
    await refused(run(teen, 'documents.move_folder', { id: box, parentId: mine }));
    expect(await names(teen, { search: 'not yours' })).toEqual([]);
    // Deleting it shows them no more either.
    await run(teen, 'documents.delete_folder', { id: box });
    expect(await names(teen, { search: 'not yours' })).toEqual([]);
    expect(await names(owner, { place: 'loose', search: 'not yours' })).toEqual(['not yours.pdf']);
  });
});

describe('deleting a folder', () => {
  it('moves what is in it up, what is hidden included', async () => {
    const outer = await folder(owner, 'Papers'),
      gone = await folder(owner, 'Old', { parentId: outer }),
      sub = await folder(owner, 'Sub', { parentId: gone });
    await upload(owner, 'seen.pdf', { folderId: gone });
    await upload(adult, 'hidden.pdf', { folderId: gone, visibility: 'only_me' });
    await run(owner, 'documents.delete_folder', { id: gone });
    expect(await place(owner, sub)).toMatchObject({ parentId: outer });
    expect(await names(owner, { folderId: outer })).toEqual(['seen.pdf']);
    expect(await names(adult, { folderId: outer })).toEqual(['hidden.pdf', 'seen.pdf']);
  });
  it('puts files in no folder where only a section is above', async () => {
    const old = await folder(owner, 'Past trips', { parentId: await section('trips') });
    await upload(owner, 'map.pdf', { folderId: old });
    await run(owner, 'documents.delete_folder', { id: old });
    expect(await names(owner, { place: 'loose', search: 'map' })).toEqual(['map.pdf']);
  });
  it('never opens what is left of a private contact’s', async () => {
    const { id } = await run(adult, 'contacts.create', { displayName: 'Left', visibility: 'only_me' });
    await upload(adult, 'letter.pdf', { for: { type: 'contact', id } });
    const { home } = await tree(adult, { type: 'contact', id });
    await run(adult, 'contacts.delete', { id, files: 'keep' });
    await refused(run(adult, 'documents.delete_folder', { id: home }), 409);
    expect(await names(owner, { search: 'letter' })).toEqual([]);
  });
});

describe('the folders the app keeps', () => {
  it('list items by day, the newest first, and people by name', async () => {
    const days = ['2024-03-01', '2026-01-05', '2025-07-09', '2023-11-30', '2026-02-01'];
    for (const purchasedOn of days) {
      const { id } = await run(owner, 'purchases.create', { item: `Lamp ${purchasedOn}`, purchasedOn });
      await upload(owner, 'lamp.pdf', { for: { type: 'purchase', id } });
    }
    for (const m of [owner, teen, adult])
      await upload(owner, 'school.pdf', { for: { type: 'person', id: m.memberId } });
    const { folders } = await tree(owner),
      under = async (root: string) => {
        const top = await section(root);
        return folders.filter((f: any) => f.parentId === top).map((f: any) => f.name as string);
      };
    const lamps = (await under('purchases')).filter((n: string) => n.includes('Lamp'));
    expect(lamps.map((n: string) => n.slice(0, 10))).toEqual(
      days
        .toSorted()
        .reverse()
        .map((d) => d.replaceAll('-', '.')),
    );
    const people = await under('family');
    expect(people).toEqual(people.toSorted((a: string, b: string) => a.localeCompare(b, 'en')));
    expect(people).toHaveLength(3);
  });
});

describe('two changes at the same time', () => {
  it('never leave anything in a folder that is gone', async () => {
    // One may find the folder gone, never be cut off because each waited for the other.
    const together = async (...all: Promise<unknown>[]) => {
      for (const r of await Promise.allSettled(all))
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: expect.toBeOneOf([400, 404]) });
    };
    for (let n = 0; n < 8; n++) {
      const of = await purchase(`Race ${n}`),
        top = await folder(owner, 'Top', { for: of }),
        [loose, held] = [await upload(owner, 'loose.pdf'), await upload(owner, 'held.pdf', { folderId: top })],
        other = await folder(owner, 'Other');
      await together(
        run(owner, 'documents.delete_folder', { id: top }),
        folder(owner, 'Late', { parentId: top }),
        upload(owner, 'late.pdf', { folderId: top }),
        run(owner, 'documents.move', { ids: [loose], folderId: top }),
        run(owner, 'documents.update', { id: held, name: 'renamed.pdf', folderId: other }),
      );
      const next = await folder(owner, 'Next', { for: of }),
        contact = { type: 'contact', id: (await run(owner, 'contacts.create', { displayName: `Race ${n}` })).id };
      await together(
        run(owner, 'purchases.delete', { id: of.id, files: 'delete' }),
        run(owner, 'documents.move_folder', { id: other, parentId: next }),
        upload(owner, 'theirs.pdf', { for: contact }),
        run(owner, 'contacts.delete', { id: contact.id, files: 'delete' }),
      );
      const same = await Promise.all(Array.from({ length: 6 }, (_, k) => upload(owner, `same ${k}.pdf`))),
        into = await folder(owner, 'Into'),
        project = (await run(owner, 'projects.create', { name: `Race ${n}` })).id;
      await upload(owner, 'plan.pdf', { for: { type: 'project', id: project } });
      await together(
        run(owner, 'documents.move', { ids: same, folderId: into }),
        run(adult, 'documents.move', { ids: same.toReversed(), folderId: into }),
        run(owner, 'projects.update', { id: project, name: 'Renamed' }),
        run(adult, 'projects.delete', { id: project, files: 'delete' }),
      );
    }
    const lost = await withScope({ kind: 'system', householdId: owner.householdId }, () =>
      sql`select f.name from folders f join folders p on p.id = f.parent_id where f.deleted_at is null and p.deleted_at is not null
        union all select d.name from documents d join folders p on p.id = d.folder_id where d.deleted_at is null and p.deleted_at is not null`.execute(
        db(),
      ),
    );
    expect(lost.rows).toEqual([]);
  });
});

describe('what an agent asks', () => {
  it('about a Teen’s private folder goes to the Teen, never to the adults', async () => {
    const agent = await agentFor(teen),
      { id } = await run(teen, 'contacts.create', { displayName: 'Crush', visibility: 'only_me' });
    const poems = await folder(agent, 'Love poems', { for: { type: 'contact', id } });
    await run(agent, 'documents.rename_folder', { id: poems, name: 'Poems' });
    await run(agent, 'documents.create_folder', { name: 'Drafts', parentId: poems });
    expect(JSON.stringify(await run(adult, 'approvals.list'))).not.toMatch(/poems|drafts/i);
    // Naming that folder doesn't put a file somewhere shared unasked.
    await refused(upload(agent, 'x.pdf', { folderId: poems, for: await purchase('Shared') }), 400);
    expect(await run(agent, 'documents.delete_folder', { id: poems })).toMatchObject({ status: 'pending_approval' });
    expect(JSON.stringify(await run(teen, 'approvals.list'))).toContain('Poems');
    expect(JSON.stringify(await run(adult, 'approvals.list'))).not.toContain('documents.delete_folder');
  });
  it('names the files that would be shared, to its own person', async () => {
    const agent = await agentFor(adult),
      { id } = await run(adult, 'contacts.create', { displayName: 'Hush', visibility: 'only_me' }),
      [a, b] = [
        await upload(adult, 'letter one.pdf', { for: { type: 'contact', id } }),
        await upload(adult, 'letter two.pdf', { for: { type: 'contact', id } }),
      ];
    await run(agent, 'documents.move', { ids: [a, b], folderId: null });
    const asked = JSON.stringify(await run(adult, 'approvals.list'));
    for (const said of ['letter one.pdf', 'letter two.pdf', 'Moves 2 of these files out'])
      expect(asked).toContain(said);
    // However many go along with it, and whatever they are called.
    const many = await Promise.all(Array.from({ length: 10 }, (_, n) => upload(adult, `a shared one ${n}.pdf`))),
      long = `${'z'.repeat(79)}\u{1f600}.pdf`;
    const hidden = await upload(adult, long, { for: { type: 'contact', id } });
    expect(await run(agent, 'documents.move', { ids: [...many, hidden], folderId: null })).toMatchObject({
      status: 'pending_approval',
    });
    expect(JSON.stringify(await run(adult, 'approvals.list'))).toContain(long);
  });
  it('names a health file to delete, and never asks for what can’t be done', async () => {
    const agent = await agentFor(adult);
    const { id } = await run(adult, 'health.upload_document', {
      name: 'thyroid panel.pdf',
      documentType: 'lab_report',
      contentBase64: PDF,
    });
    expect(await run(agent, 'health.delete_document', { id })).toMatchObject({ status: 'pending_approval' });
    expect(JSON.stringify(await run(adult, 'approvals.list'))).toContain('thyroid panel.pdf');
    const both = { folderId: await folder(owner, 'Both'), for: await purchase('Both') };
    await refused(upload(await agentFor(teen), 'x.pdf', both), 400);
  });
  it('tells the adults nothing of what goes along with something private', async () => {
    const agent = await agentFor(teen),
      { id } = await run(teen, 'contacts.create', { displayName: 'Hidden', visibility: 'only_me' }),
      inside = await folder(teen, 'Secret plans', { for: { type: 'contact', id } }),
      files = [await upload(teen, 'homework.pdf'), await upload(teen, 'diary.pdf', { for: { type: 'contact', id } })];
    const health = await run(teen, 'health.upload_document', {
      name: 'visit.pdf',
      documentType: 'other',
      visibility: 'only_me',
      contentBase64: PDF,
    });
    const visit = (await run(teen, 'documents.search', { search: 'visit.pdf' })).files[0].id;
    expect(health.id).toBeTruthy();
    // Nobody could be asked: an adult would read what is private, and a Teen doesn't answer for what is shared.
    await refused(run(agent, 'documents.move', { ids: files, folderId: inside }));
    // An agent never changes a health file here, so nobody is asked about it.
    await refused(run(agent, 'documents.update', { id: visit, name: 'Whatisit' }));
    const adults = JSON.stringify(await run(adult, 'approvals.list'));
    expect(adults).not.toMatch(/homework|diary|secret plans|whatisit/i);
    // Its own person is told which file is to go.
    await run(await agentFor(adult), 'documents.delete', { id: await upload(adult, 'old lease.pdf') });
    expect(JSON.stringify(await run(adult, 'approvals.list'))).toContain('old lease.pdf');
  });
  it('says what a move would hide, asks for no more than is shown, and for nothing that is refused', async () => {
    const agent = await agentFor(adult),
      { id } = await run(adult, 'contacts.create', { displayName: 'Shh', visibility: 'only_me' }),
      inside = await folder(adult, 'Kept', { for: { type: 'contact', id } }),
      open = await folder(adult, 'Open to all'),
      [own, theirs] = [await upload(adult, 'own page.pdf', { folderId: open }), await upload(owner, 'theirs.pdf')];
    const said = async (action: string, input: object) => {
      const { approvalId } = await run(agent, action, input);
      return (await run(adult, 'approvals.list')).find((a: any) => a.id === approvalId).reason;
    };
    expect(await said('documents.move', { ids: [own], folderId: inside })).toMatch(/^Hides 1 of these files/);
    expect(await said('documents.move_folder', { id: open, parentId: inside })).toMatch(/^Hides this folder/);
    expect(await said('documents.move_folder', { id: inside, parentId: null })).toMatch(/^Moves this folder/);
    await refused(run(agent, 'documents.move', { ids: [own, theirs], folderId: inside }));
    await refused(run(agent, 'documents.move_folder', { id: open, parentId: open }), 400);
    const many = Array.from({ length: 21 }, () => own);
    await refused(run(agent, 'documents.move', { ids: many, folderId: null }), 400);
    // What was added since would be hidden or shown too, so it is asked again.
    const { approvalId } = await run(agent, 'documents.move_folder', { id: inside, parentId: null });
    await upload(adult, 'since.pdf', { folderId: inside });
    await refused(decideApproval(adult, approvalId, true), 409);
    const again = await run(agent, 'documents.move_folder', { id: inside, parentId: null });
    await decideApproval(adult, again.approvalId, true);
    expect(await place(owner, inside)).toMatchObject({ parentId: null, files: 1 });
  });
  it('asks nobody for what would be refused, and says a folder private itself stays so', async () => {
    const agent = await agentFor(owner),
      own = { type: 'purchase', id: (await run(owner, 'purchases.create', { item: 'Lawn mower' })).id };
    await upload(owner, 'manual.pdf', { for: own });
    const kept = (await tree(owner, own)).home,
      others = await folder(adult, 'Of the adults');
    await refused(run(agent, 'documents.delete_folder', { id: kept }), 400);
    await refused(run(agent, 'documents.rename_folder', { id: kept, name: 'Mine' }), 400);
    await refused(run(agent, 'documents.move_folder', { id: others, parentId: null, before: kept }), 404);
    const teens = await agentFor(teen);
    await refused(run(teens, 'documents.move_folder', { id: others, parentId: await folder(teen, 'Teen') }));
    await refused(run(teens, 'documents.delete_folder', { id: others }));
    const { id } = await run(owner, 'contacts.create', { displayName: 'Own doctor', visibility: 'only_me' });
    await upload(owner, 'letter.pdf', { for: { type: 'contact', id } });
    const doctors = await folder(owner, 'Doctors', { parentId: await section('contacts') });
    expect(
      await run(agent, 'documents.move_folder', {
        id: (await tree(owner, { type: 'contact', id })).home,
        parentId: doctors,
      }),
    ).toMatchObject({ ok: true });
  });
  it('of a Teen about something shared is never the Teen’s to approve', async () => {
    const agent = await agentFor(teen),
      { id } = await run(teen, 'contacts.create', { displayName: 'Diary keeper', visibility: 'only_me' }),
      diary = await upload(teen, 'diary page.pdf', { for: { type: 'contact', id } }),
      homework = await upload(teen, 'essay.pdf'),
      school = await folder(teen, 'School');
    await refused(run(agent, 'documents.move', { ids: [diary, homework], folderId: school }));
    expect(await run(agent, 'documents.move', { ids: [homework], folderId: school })).toMatchObject({
      status: 'pending_approval',
    });
    expect(JSON.stringify(await run(adult, 'approvals.list'))).toContain('essay.pdf');
    // A health file is as private as its record.
    const kept = await run(teen, 'health.upload_document', {
      name: 'own result.pdf',
      documentType: 'other',
      contentBase64: PDF,
    });
    await run(teen, 'health.update_document', { id: kept.id, visibility: 'only_me' });
    const result = (await run(teen, 'documents.search', { search: 'own result.pdf' })).files[0].id;
    await withScope(memberScope(teen), async () => {
      expect(await isPrivateFile(result)).toBe(true);
      expect(await namesPrivate({ id: result }, [])).toBe('item');
    });
    // And the adults aren't asked for what would then be refused.
    const health = await section('health');
    await refused(folder(agent, 'Labs', { parentId: health }), 400);
    await refused(folder(agent, 'Mine', { for: { type: 'person', id: teen.memberId } }));
    await refused(folder(agent, 'Lost', { for: { type: 'project', id: school } }), 400);
    await refused(upload(agent, 'x.pdf', { for: { type: 'person', id: teen.memberId } }));
    await refused(upload(agent, 'x.pdf', { folderId: health }), 400);
  });
  it('is asked again once something else would be shown or hidden', async () => {
    const agent = await agentFor(adult),
      { id } = await run(adult, 'contacts.create', { displayName: 'Swap', visibility: 'only_me' }),
      inside = await folder(adult, 'Inside', { for: { type: 'contact', id } }),
      ask = async (name: string, input: object) => (await run(agent, name, input)).approvalId as string,
      [a, b] = [await upload(adult, 'a.pdf', { folderId: inside }), await upload(adult, 'b.pdf')];
    // As many files as before, and not the same ones.
    const shows = await ask('documents.move', { ids: [a, b], folderId: null });
    await run(adult, 'documents.move', { ids: [a], folderId: null });
    await run(adult, 'documents.move', { ids: [b], folderId: inside });
    await refused(decideApproval(adult, shows, true), 409);
    const hides = await ask('documents.move', { ids: [a, b], folderId: inside });
    await run(adult, 'documents.move', { ids: [a], folderId: inside });
    await run(adult, 'documents.move', { ids: [b], folderId: null });
    await refused(decideApproval(adult, hides, true), 409);
    const open = await folder(adult, 'Open'),
      away = await ask('documents.move_folder', { id: open, parentId: inside });
    await upload(adult, 'since then.pdf', { folderId: open });
    await refused(decideApproval(adult, away, true), 409);
    // The name of a folder says something too, with nothing in it.
    const out = await ask('documents.move_folder', { id: inside, parentId: null });
    await folder(adult, 'Named after a secret', { parentId: inside });
    await refused(decideApproval(adult, out, true), 409);
  });
  it('never waits for a person who waits for it', async () => {
    const agent = await agentFor(owner),
      teens = await agentFor(teen);
    /** Both are under way, one and then the other, before either has the folders. */
    const behind = async (what: string, ...both: (() => Promise<unknown>)[]) => {
      const done: Promise<unknown>[] = [];
      await withScope({ kind: 'system', householdId: owner.householdId }, async () => {
        await lockFolders();
        for (const start of both) {
          const p = start();
          p.catch(() => undefined);
          done.push(p);
          await new Promise((r) => setTimeout(r, 100));
        }
      });
      const codes = (await Promise.allSettled(done)).map((r) => (r.status === 'rejected' ? r.reason.code : null));
      expect(codes, what).not.toContain('CHANGED_AT_ONCE');
      expect(codes, what).toContain(null);
    };
    for (const [type, name, input] of [
      ['project', 'projects', { name: 'At once' }],
      ['trip', 'trips', { name: 'At once' }],
      ['purchase', 'purchases', { item: 'At once' }],
      ['auto', 'autos', { name: 'At once' }],
      ['contact', 'contacts', { displayName: 'At once' }],
    ] as const) {
      const made = async () => {
        const { id } = await run(owner, `${name}.create`, input);
        await upload(owner, 'plan.pdf', { for: { type, id } });
        return id as string;
      };
      let id = await made();
      const deleted = () => run(owner, `${name}.delete`, { id, files: 'delete' });
      let { approvalId } = await run(agent, `${name}.delete`, { id, files: 'delete' });
      await behind(`${type}, deleted twice`, () => decideApproval(owner, approvalId, true), deleted);
      id = await made();
      ({ approvalId } = await run(teens, 'documents.create_folder', { name: 'New', for: { type, id } }));
      await behind(`${type}, added to`, deleted, () => decideApproval(owner, approvalId, true));
    }
  });
  it('is done while others change the same things, with nothing left behind', async () => {
    const agent = await agentFor(owner);
    for (let n = 0; n < 6; n++) {
      const { id } = await run(owner, 'projects.create', { name: `Approved ${n}` }),
        of = { type: 'project', id };
      await upload(owner, 'plan.pdf', { for: of });
      const { approvalId } = await run(agent, 'projects.delete', { id, files: 'delete' });
      const loose = await upload(adult, 'loose.pdf'),
        other = await folder(adult, 'Elsewhere');
      const done = await Promise.allSettled([
        decideApproval(owner, approvalId, true),
        upload(adult, 'late.pdf', { for: of }),
        folder(adult, 'Late', { for: of }),
        run(adult, 'documents.move', { ids: [loose], folderId: other }),
      ]);
      // Refused because it is gone, or because more is in it now: never because each waited for the other.
      const codes = done.map((r) => (r.status === 'rejected' ? (r.reason as { code?: string }).code : null));
      expect(codes).not.toContain('CHANGED_AT_ONCE');
    }
  });
});

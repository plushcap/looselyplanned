import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';

// A file lives in one folder and may show on other items too: projects, trips, purchases, contacts and people.
let owner: Ctx, adult: Ctx, teen: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
const upload = (ctx: Ctx, name: string, extra: object = {}) =>
  run(ctx, 'documents.upload', { name, contentBase64: PDF, ...extra }).then((d) => d.id as string);
const ids = (r: { files: { id: string }[] }) => r.files.map((f) => f.id);

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen] = [await addMember(owner, 'Ash', 'adult'), await addMember(owner, 'Tee', 'teen')];
});

describe('a file on several items', () => {
  let project: string, purchase: string, trip: string, contact: string;
  beforeAll(async () => {
    project = (await run(owner, 'projects.create', { name: 'Kitchen' })).id;
    purchase = (await run(owner, 'purchases.create', { item: 'Dishwasher' })).id;
    trip = (await run(owner, 'trips.create', { name: 'Lake' })).id;
    contact = (await run(owner, 'contacts.create', { displayName: 'Appliance Store', kind: 'organization' })).id;
  });
  it('stays in its folder and shows on each item it is linked to', async () => {
    const receipt = await upload(owner, 'receipt.pdf', { kind: 'receipt', for: { type: 'purchase', id: purchase } });
    await run(owner, 'documents.link', { id: receipt, to: { type: 'project', id: project } });
    await run(owner, 'documents.link', { id: receipt, to: { type: 'contact', id: contact } });
    // Linking twice is the same link.
    await run(owner, 'documents.link', { id: receipt, to: { type: 'project', id: project } });
    const onProject = await run(owner, 'documents.of_item', { for: { type: 'project', id: project } });
    expect(onProject.folder).toBeNull();
    expect(onProject.files).toMatchObject([
      { id: receipt, linked: true, home: { name: expect.stringMatching(/Dishwasher Purchase$/) } },
    ]);
    expect(onProject.files[0].links.map((l: any) => l.type).sort()).toEqual(['contact']);
    const onPurchase = await run(owner, 'documents.of_item', { for: { type: 'purchase', id: purchase } });
    expect(onPurchase.files).toMatchObject([{ id: receipt, linked: false }]);
    expect(onPurchase.files[0].links.map((l: any) => l.name).sort()).toEqual(['Appliance Store', 'Kitchen']);
    // A contact's files are the ones attached to it.
    expect((await run(owner, 'contacts.get', { id: contact })).documents.map((d: any) => d.documentId)).toEqual([
      receipt,
    ]);
    // In Documents it says where else it shows.
    const folder = await run(owner, 'documents.folder', { id: onPurchase.folder.id });
    expect(folder.files[0].links).toHaveLength(2);
    await refused(run(owner, 'documents.link', { id: receipt, to: { type: 'purchase', id: purchase } }), 409);
    await run(owner, 'documents.unlink', { id: receipt, from: { type: 'project', id: project } });
    expect(ids(await run(owner, 'documents.of_item', { for: { type: 'project', id: project } }))).toEqual([]);
    await refused(run(owner, 'documents.unlink', { id: receipt, from: { type: 'project', id: project } }), 404);
    await run(owner, 'documents.unlink', { id: receipt, from: { type: 'contact', id: contact } });
    expect((await run(owner, 'contacts.get', { id: contact })).documents).toEqual([]);
  });
  it('never links an ID scan, and leaves health files to Health', async () => {
    const health = (
      await run(owner, 'health.upload_document', { name: 'labs.pdf', documentType: 'lab_report', contentBase64: PDF })
    ).id;
    await refused(run(owner, 'documents.link', { id: health, to: { type: 'trip', id: trip } }), 400);
  });
  it('shows a link only to whoever sees the file', async () => {
    const mine = await upload(owner, 'mine.pdf', { visibility: 'only_me', for: { type: 'trip', id: trip } });
    await run(owner, 'documents.link', { id: mine, to: { type: 'project', id: project } });
    expect(ids(await run(owner, 'documents.of_item', { for: { type: 'project', id: project } }))).toContain(mine);
    expect(ids(await run(adult, 'documents.of_item', { for: { type: 'project', id: project } }))).not.toContain(mine);
    await refused(run(adult, 'documents.unlink', { id: mine, from: { type: 'project', id: project } }), 404);
  });
  it('lets a Teen link only their own files', async () => {
    const shared = await upload(owner, 'shared.pdf', { for: { type: 'trip', id: trip } });
    await refused(run(teen, 'documents.link', { id: shared, to: { type: 'project', id: project } }), 404);
    const own = await upload(teen, 'own.pdf');
    await run(teen, 'documents.link', { id: own, to: { type: 'trip', id: trip } });
    expect(ids(await run(owner, 'documents.of_item', { for: { type: 'trip', id: trip } }))).toContain(own);
  });
  it('keeps people’s files from agents', async () => {
    const agent = await agentFor(owner);
    const file = await upload(owner, 'plan.pdf', { for: { type: 'project', id: project } });
    await refused(run(agent, 'documents.link', { id: file, to: { type: 'person', id: owner.memberId } }));
    await run(owner, 'documents.link', { id: file, to: { type: 'person', id: owner.memberId } });
    await refused(run(agent, 'documents.of_item', { for: { type: 'person', id: owner.memberId } }));
    // Taking a file off a contact waits for a person's approval, through the contact's own action.
    const card = await upload(owner, 'card.pdf', { for: { type: 'project', id: project } });
    await run(owner, 'documents.link', { id: card, to: { type: 'contact', id: contact } });
    await refused(run(agent, 'documents.unlink', { id: card, from: { type: 'contact', id: contact } }));
    const seen = await run(agent, 'documents.of_item', { for: { type: 'project', id: project } });
    expect(seen.files.find((f: any) => f.id === file).links).toEqual([]);
    expect(
      ids(await run(owner, 'documents.of_item', { for: { type: 'person', id: owner.memberId } })).includes(file),
    ).toBe(true);
  });
  it('keeps a file linked elsewhere when its item goes with its files', async () => {
    const kitchen = (await run(owner, 'purchases.create', { item: 'Range hood' })).id;
    const kept = await upload(owner, 'hood.pdf', { for: { type: 'purchase', id: kitchen } });
    const gone = await upload(owner, 'box.pdf', { for: { type: 'purchase', id: kitchen } });
    await run(owner, 'documents.link', { id: kept, to: { type: 'project', id: project } });
    const other = (await run(owner, 'projects.create', { name: 'Garage' })).id;
    await run(owner, 'documents.link', { id: gone, to: { type: 'project', id: other } });
    await run(owner, 'projects.delete', { id: other, files: 'keep' });
    await run(owner, 'purchases.delete', { id: kitchen, files: 'delete' });
    const onProject = await run(owner, 'documents.of_item', { for: { type: 'project', id: project } });
    expect(ids(onProject)).toContain(kept);
    expect((await run(owner, 'documents.search', { search: 'box' })).files).toEqual([]);
  });
});

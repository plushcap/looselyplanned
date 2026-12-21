import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, pool, withScope } from '../db/db.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';

// Purchases sit in the household's categories, which only the Owner changes.
// oxlint-disable-next-line typescript/no-explicit-any
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
interface Category {
  id: string;
  name: string;
}
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const categories = (): Promise<Category[]> => run(owner, 'purchases.list_categories');
const idOf = async (name: string) => (await categories()).find((c) => c.name === name)!.id;
beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Ash', 'adult');
  teen = await addMember(owner, 'Tam', 'teen');
  kid = await addMember(owner, 'Kit', 'kid');
});
afterAll(() => pool.end());

describe('purchase categories', () => {
  it('start with a set every new household gets, homes first', async () => {
    expect((await categories()).map((c) => c.name)).toEqual([
      'Homes',
      'Vehicles',
      'Appliances',
      'Electronics',
      'Furniture',
      'Tools',
      'Outdoor',
    ]);
  });
  it('are read by whoever sees purchases, and changed only by the Owner', async () => {
    const id = await idOf('Tools');
    for (const who of [adult, teen]) {
      expect(await run(who, 'purchases.list_categories')).toHaveLength(7);
      await refused(run(who, 'purchases.create_category', { name: 'Mine' }));
      await refused(run(who, 'purchases.update_category', { id, name: 'Mine' }));
      await refused(run(who, 'purchases.rank_category', { id, after: null }));
      await refused(run(who, 'purchases.delete_category', { id, moveTo: null }));
      // The database says the same.
      await expect(
        as(who, () => db().insertInto('purchaseCategories').values({ name: 'Mine', rank: 'z0' }).execute()),
      ).rejects.toThrow(/row-level security/);
      expect(
        await as(who, () =>
          db().updateTable('purchaseCategories').set({ name: 'Mine' }).where('id', '=', id).returning('id').execute(),
        ),
      ).toEqual([]);
    }
    await refused(run(kid, 'purchases.list_categories'));
    expect(await as(kid, () => db().selectFrom('purchaseCategories').select('id').execute())).toEqual([]);
  });
  it('are added by the Owner’s agent only where the household lets agents, and never by a client that only reads', async () => {
    const agent = await agentFor(owner, ['purchases:write']);
    await refused(run(agent, 'purchases.create_category', { name: 'Agent made' }));
    const insert = (scopes: string[]) =>
      withScope({ kind: 'member', householdId: owner.householdId, memberId: owner.memberId, agentScopes: scopes }, () =>
        db().insertInto('purchaseCategories').values({ name: 'Agent made', rank: 'z0' }).execute(),
      );
    await expect(insert(['purchases:write'])).rejects.toThrow(/row-level security/);
    const id = await idOf('Tools');
    await run(agent, 'purchases.update_category', { id, icon: 'package' });
    await refused(run(await agentFor(owner, ['purchases:read']), 'purchases.update_category', { id, icon: 'wrench' }));
    await refused(run(await agentFor(owner, ['trips:read']), 'purchases.list_categories'));
  });
  it('move, and refuse a name already there', async () => {
    await run(owner, 'purchases.rank_category', { id: await idOf('Outdoor'), after: await idOf('Homes') });
    expect((await categories()).map((c) => c.name).slice(0, 3)).toEqual(['Homes', 'Outdoor', 'Vehicles']);
    await run(owner, 'purchases.rank_category', { id: await idOf('Outdoor'), after: null });
    expect((await categories())[0]!.name).toBe('Outdoor');
    await refused(run(owner, 'purchases.create_category', { name: 'homes' }), 409);
    await Promise.all(['Q1', 'Q2', 'Q3'].map((name) => run(owner, 'purchases.create_category', { name })));
    const ranks = await as(owner, () => db().selectFrom('purchaseCategories').select('rank').execute());
    expect(new Set(ranks.map((r) => r.rank)).size).toBe(ranks.length);
  });
  it('hand their purchases on when deleted, to another or to none', async () => {
    const q1 = await idOf('Q1'),
      q2 = await idOf('Q2');
    const p = await run(adult, 'purchases.create', { item: 'Lamp', categoryId: q1 });
    await refused(run(owner, 'purchases.delete_category', { id: q1, moveTo: q1 }), 400);
    await run(owner, 'purchases.delete_category', { id: q1, moveTo: q2 });
    expect((await run(adult, 'purchases.get', p)).category).toMatchObject({ id: q2, name: 'Q2' });
    await run(owner, 'purchases.delete_category', { id: q2, moveTo: null });
    expect(await run(adult, 'purchases.get', p)).toMatchObject({ category: null, categoryId: null });
    await refused(run(adult, 'purchases.update', { id: p.id, categoryId: q2 }), 404);
    await refused(run(adult, 'purchases.create', { item: 'Shade', categoryId: q2 }), 404);
    await run(owner, 'purchases.delete', { id: p.id, files: 'delete' });
  });
  it('never leave purchases unfiled when two are deleted into each other at once', async () => {
    const [a, b] = [
      (await run(owner, 'purchases.create_category', { name: 'Left' })).id,
      (await run(owner, 'purchases.create_category', { name: 'Right' })).id,
    ];
    const p = await run(adult, 'purchases.create', { item: 'Rug', categoryId: a });
    const done = await Promise.allSettled([
      run(owner, 'purchases.delete_category', { id: a, moveTo: b }),
      run(owner, 'purchases.delete_category', { id: b, moveTo: a }),
    ]);
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await run(adult, 'purchases.get', p)).category).not.toBeNull();
    await run(owner, 'purchases.delete', { id: p.id, files: 'delete' });
  });
});

describe('the list of purchases', () => {
  it('goes by category, and never asks a home for a receipt', async () => {
    const homes = await idOf('Homes'),
      appliances = await idOf('Appliances');
    const add = (item: string, categoryId: string | null, purchasedOn: string, priceCents: number) =>
      run(adult, 'purchases.create', { item, categoryId, purchasedOn, priceCents });
    await add('Stool', null, '2026-12-01', 5_000);
    await add('Old oven', appliances, '2024-01-01', 60_000);
    await add('New oven', appliances, '2026-01-01', 90_000);
    const house = await add('The house', homes, '2020-06-01', 45_000_000);
    const all = await run(teen, 'purchases.list');
    expect(all.purchases.map((p: { item: string }) => p.item)).toEqual(['The house', 'New oven', 'Old oven', 'Stool']);
    expect(all.categories.filter((c: { count: number }) => c.count)).toMatchObject([
      { name: 'Homes', kind: 'property', count: 1, valueCents: 45_000_000 },
      { name: 'Appliances', count: 2, valueCents: 150_000 },
      { id: null, name: 'No category', count: 1 },
    ]);
    expect(all.totals).toMatchObject({ noReceipt: 3, valueCents: 45_155_000 });
    const missing = await run(adult, 'purchases.list', { status: 'no_receipt' });
    expect(missing.purchases).toHaveLength(3);
    // One category, or those in none, with totals of its own.
    const some = await run(adult, 'purchases.list', { categoryId: appliances });
    expect(some).toMatchObject({ total: 2, totals: { valueCents: 150_000, noReceipt: 2 } });
    expect((await run(adult, 'purchases.list', { categoryId: null })).purchases).toMatchObject([{ item: 'Stool' }]);
    // Closing papers count, those one can't open included.
    expect(all.purchases[0].hasClosingPapers).toBe(false);
    await run(owner, 'documents.upload', {
      name: 'closing.pdf',
      contentBase64: Buffer.from('%PDF-1.7 closing').toString('base64'),
      kind: 'closing',
      visibility: 'adults',
      for: { type: 'purchase', id: house.id },
    });
    expect((await run(teen, 'purchases.list', { categoryId: homes })).purchases[0].hasClosingPapers).toBe(true);
    // So does one filed elsewhere and linked here.
    const stool = (await run(adult, 'purchases.list', { categoryId: null })).purchases[0];
    const receipt = await run(owner, 'documents.upload', {
      name: 'stool.pdf',
      contentBase64: Buffer.from('%PDF-1.7 stool').toString('base64'),
      kind: 'receipt',
    });
    await run(owner, 'documents.link', { id: receipt.id, to: { type: 'purchase', id: stool.id } });
    expect((await run(adult, 'purchases.list', { categoryId: null })).purchases[0].hasReceipt).toBe(true);
  });
});

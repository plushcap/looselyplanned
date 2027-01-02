import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../core/context.ts';
import { runAction } from '../core/action.ts';
import { db } from '../db/db.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { registry } from './registry.ts';

let owner: Ctx, other: Ctx, contactId: string;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  other = await addMember(owner, 'Ash');
  contactId = (await run(owner, 'contacts.create', { displayName: 'Uncle Bo' })).id;
});

describe('a note', () => {
  it('is about a contact, or about someone’s health, and says what fits there', async () => {
    const met = await run(owner, 'notes.save', { contactId, body: 'Met at the market' });
    const gift = await run(other, 'notes.save', { contactId, body: 'Crosswords', noteType: 'gift_idea' });
    const ache = await run(owner, 'notes.save', { memberId: other.memberId, body: 'Sore knee', noteType: 'symptom' });
    expect((await run(owner, 'notes.list', { contactId })).map((n: any) => [n.id, n.noteType])).toEqual([
      [gift.id, 'gift_idea'],
      [met.id, 'general'],
    ]);
    expect((await run(other, 'notes.list')).map((n: any) => n.id)).toEqual([ache.id]);
    expect((await run(owner, 'contacts.get', { id: contactId })).notesLog).toHaveLength(2);
    await refused(run(owner, 'notes.save', { contactId, body: 'x', noteType: 'symptom' }), 400);
    await refused(run(owner, 'notes.save', { body: 'x', noteType: 'gift_idea' }), 400);
    await refused(run(owner, 'notes.save', { contactId, memberId: other.memberId, body: 'x' }), 400);
    await refused(run(owner, 'notes.save', { id: met.id, memberId: other.memberId }), 400);
    await refused(run(owner, 'notes.save', { contactId }), 400);
    await run(owner, 'notes.save', { id: met.id, status: 'resolved' });
    expect(await run(owner, 'notes.list', { contactId, status: 'resolved' })).toMatchObject([
      { body: 'Met at the market' },
    ]);
    await run(other, 'notes.delete', { id: gift.id });
    expect(await run(owner, 'notes.list', { contactId })).toHaveLength(1);
    await refused(run(owner, 'notes.delete', { id: gift.id }), 404);
  });

  it('goes with the contact it is merged into', async () => {
    const twin = (await run(owner, 'contacts.create', { displayName: 'Bo' })).id;
    const { id } = await run(owner, 'notes.save', { contactId: twin, body: 'Likes fishing' });
    await run(owner, 'contacts.merge', { keepId: contactId, mergeId: twin });
    expect((await run(owner, 'notes.list', { contactId })).map((n: any) => n.id)).toContain(id);
  });

  it('can’t be changed once its contact is deleted', async () => {
    const gone = (await run(owner, 'contacts.create', { displayName: 'Old Plumber' })).id;
    const { id } = await run(owner, 'notes.save', { contactId: gone, body: 'Fixed the sink' });
    await run(owner, 'contacts.delete', { id: gone });
    await refused(run(owner, 'notes.save', { id, body: 'x' }), 404);
    await refused(run(owner, 'notes.delete', { id }), 404);
  });

  it('shows a client only those of the areas it was given, in the database too', async () => {
    const about = await run(owner, 'notes.save', { contactId, body: 'About Bo' }),
      health = await run(owner, 'notes.save', { body: 'About me' });
    const contacts = await agentFor(owner, ['shared_contacts:read', 'shared_contacts:write']),
      healthcare = await agentFor(owner, ['health:read']);
    const seen = (who: Ctx) => as(who, () => db().selectFrom('notes').select(['contactId', 'memberId']).execute());
    expect((await seen(contacts)).every((n) => n.contactId && !n.memberId)).toBe(true);
    expect((await seen(healthcare)).every((n) => n.memberId && !n.contactId)).toBe(true);
    await refused(run(contacts, 'notes.list'), 403);
    await refused(run(healthcare, 'notes.list', { contactId }), 403);
    await refused(run(contacts, 'notes.save', { id: health.id, body: 'x' }), 404);
    await refused(run(healthcare, 'notes.save', { id: health.id, body: 'x' }), 403);
    await refused(run(healthcare, 'notes.delete', { id: health.id }), 403);
    expect(await run(contacts, 'notes.delete', { id: about.id })).toMatchObject({ status: 'pending_approval' });
  });
});

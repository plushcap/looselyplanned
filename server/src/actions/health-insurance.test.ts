import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { registry } from './registry.ts';
import { setCardPhoto } from './health-insurance.ts';
import { readDocument } from './library.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { ownerClient } from '../db/migrate.ts';
import { prepareUpload } from '../services/files.ts';
import { fillCardDigits } from '../services/jobs.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';

// Everything on this card is made up.
const CARD = {
  insurer: 'Example Mutual',
  groupName: 'Acme Robotics',
  planName: 'Gold Plan',
  network: 'Example PPO',
  memberName: 'ASH EXAMPLE',
  memberPrefix: 'XYZ',
  memberNumber: 'MEMBERNUM-0042',
  memberSuffix: '01',
  groupNumber: '1234567',
  planCode: '999',
  rxGroup: 'ACMERX',
  rxBin: '000001',
  rxPcn: 'Z9',
  primaryCareCents: 2500,
  preventiveCents: 0,
  deductibleFamilyOutCents: 300_000,
  contactLines: 'Customer service: 800-555-0100',
  printedOn: '2026-01-02',
};
let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx, photo: Buffer;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status = 403) => expect(p).rejects.toMatchObject({ status });
const add = async (who: Ctx, input: object = {}) =>
  (await run(who, 'health.save_insurance', { ...CARD, ...input })).id as string;
const snap = async (who: Ctx, id: string, side: 'front' | 'back' = 'front') => {
  const file = await prepareUpload(who, photo);
  return (await as(who, () => setCardPhoto(who, id, side, `Insurance card ${side}.png`, file))).id;
};
const cardOf = async (who: Ctx, id: string, memberId?: string) =>
  (await run(who, 'health.list_insurance', memberId ? { memberId } : {})).find((c: any) => c.id === id);
const opens = (who: Ctx, did: string) => as(who, () => readDocument(who, did));

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  teen = await addMember(owner, 'Tee');
  [adult, kid] = [await addMember(owner, 'Ash'), await addMember(owner, 'Kit')];
  photo = await sharp({ create: { width: 8, height: 5, channels: 3, background: 'navy' } })
    .png()
    .toBuffer();
});

describe('an insurance card', () => {
  it('keeps what is printed on it, and changes only the fields sent', async () => {
    const id = await add(owner, { memberId: kid.memberId });
    expect(await cardOf(adult, id, kid.memberId)).toMatchObject({ ...CARD, kind: 'medical', hasMemberNumber: true });
    await run(adult, 'health.save_insurance', { id, planName: 'Silver Plan' });
    expect(await cardOf(owner, id, kid.memberId)).toMatchObject({ ...CARD, planName: 'Silver Plan' });
    await run(owner, 'health.save_insurance', { id, memberNumber: '' });
    expect(await cardOf(owner, id, kid.memberId)).toMatchObject({ memberNumber: null, hasMemberNumber: false });
    await refused(run(owner, 'health.save_insurance', { planName: 'No insurer' }), 400);
  });

  it('shares what it says of the plan with everyone on it, until it has a plan of its own', async () => {
    const mine = await add(owner),
      { planId } = await cardOf(owner, mine);
    const hers = (await run(adult, 'health.save_insurance', { planId, memberNumber: 'MEMBERNUM-0043' })).id;
    expect(await cardOf(adult, hers)).toMatchObject({
      insurer: CARD.insurer,
      memberNumber: 'MEMBERNUM-0043',
      memberName: null,
      alsoOn: [{ id: owner.memberId }],
    });
    await run(adult, 'health.save_insurance', { id: hers, specialistCents: 4000, memberName: 'KIT EXAMPLE' });
    expect(await cardOf(owner, mine)).toMatchObject({ specialistCents: 4000, memberName: CARD.memberName });
    await run(adult, 'health.save_insurance', { id: hers, planId: null, specialistCents: 5000 });
    expect(await cardOf(adult, hers)).toMatchObject({ insurer: CARD.insurer, specialistCents: 5000, alsoOn: [] });
    expect(await cardOf(owner, mine)).toMatchObject({ specialistCents: 4000, alsoOn: [] });
    const plans = async () => (await run(owner, 'health.list_insurance_plans')).map((p: any) => p.id);
    const own = (await cardOf(adult, hers)).planId;
    await run(adult, 'health.save_insurance', { id: hers, planId });
    expect(await plans()).not.toContain(own);
    await run(owner, 'health.delete_insurance', { id: mine });
    expect(await plans()).toContain(planId);
    await run(owner, 'ids.delete', { id: hers });
    expect(await plans()).not.toContain(planId);
    await refused(run(owner, 'health.save_insurance', { planId }), 404);
  });

  it('stays on the plan it has alone, and shares one with another card of the same person', async () => {
    const one = await add(teen),
      { planId } = await cardOf(teen, one);
    await run(teen, 'health.save_insurance', { id: one, planId: null, planName: 'Alone' });
    expect(await cardOf(teen, one)).toMatchObject({ planId, planName: 'Alone', alsoOn: [] });
    const two = (await run(teen, 'health.save_insurance', { planId })).id;
    for (const c of [one, two]) expect((await cardOf(teen, c)).alsoOn).toEqual([{ id: teen.memberId, name: 'Tee' }]);
    const on = (await run(teen, 'health.list_insurance_plans')).find((p: any) => p.id === planId);
    expect(on.people).toEqual([{ id: teen.memberId, name: 'Tee' }]);
  });

  it('lets a plan go when the only other card on it is of somebody who has left', async () => {
    const gone = await addMember(owner, 'Gil'),
      mine = await add(owner),
      { planId } = await cardOf(owner, mine),
      plan = () =>
        as(owner, () =>
          db().selectFrom('insurancePlans').select('deletedAt').where('id', '=', planId).executeTakeFirst(),
        );
    await run(gone, 'health.save_insurance', { planId });
    await run(owner, 'members.remove', { id: gone.memberId });
    expect((await plan())?.deletedAt).toBeNull();
    await run(owner, 'health.delete_insurance', { id: mine });
    expect((await plan())?.deletedAt ?? 'gone').not.toBeNull();
  });

  it('lets two cards swap plans at the same time', async () => {
    const [a, b, c, d] = [await add(owner), await add(adult), await add(teen), await add(kid)];
    const one = (await cardOf(owner, a)).planId,
      two = (await cardOf(adult, b)).planId;
    // Somebody stays on each, so neither goes.
    await run(teen, 'health.save_insurance', { id: c, planId: one });
    await run(kid, 'health.save_insurance', { id: d, planId: two });
    for (let i = 0; i < 6; i++)
      await Promise.all([
        run(owner, 'health.save_insurance', { id: a, planId: i % 2 ? one : two }),
        run(adult, 'health.save_insurance', { id: b, planId: i % 2 ? two : one }),
      ]);
    expect([(await cardOf(owner, a)).planId, (await cardOf(adult, b)).planId]).toEqual([one, two]);
  });

  it('never shows an agent what is printed before or after the member number', async () => {
    const id = await add(owner, { memberPrefix: 'PREFIX-XQ', memberSuffix: 'SUFFIX-XQ' }),
      seen = await cardOf(await agentFor(owner), id);
    expect(seen).toMatchObject({ insurer: CARD.insurer, hasMemberNumber: true });
    expect(JSON.stringify(seen)).not.toMatch(/-XQ/);
    expect(await cardOf(owner, id)).toMatchObject({ memberPrefix: 'PREFIX-XQ', memberSuffix: 'SUFFIX-XQ' });
  });

  it('keeps its photo to itself: it can’t be put on a contact', async () => {
    const documentId = await snap(owner, await add(owner)),
      contactId = (await run(owner, 'contacts.create', { displayName: 'Dr. Wren' })).id;
    await refused(run(owner, 'contacts.attach_document', { contactId, kind: 'other', documentId }), 400);
  });

  it('asks before an agent takes the last card off a plan, saying which card and plan', async () => {
    const own = await add(teen),
      to = (await cardOf(owner, await add(owner))).planId,
      was = (await cardOf(teen, own)).planId,
      agent = await agentFor(owner);
    expect(await run(agent, 'health.save_insurance', { id: own, planId: to })).toMatchObject({
      status: 'pending_approval',
    });
    expect((await cardOf(teen, own)).planId).toBe(was);
    expect(await run(agent, 'health.delete_insurance', { id: own })).toMatchObject({ status: 'pending_approval' });
    const asked = JSON.stringify(await run(owner, 'approvals.list'));
    expect(asked).toContain('Deletes the plan the card is on now, as nobody else is on it.');
    expect(asked).toContain('Deletes the plan too, as nobody else is on it.');
    expect(asked).toContain('health insurance · Example Mutual · medical · Tee');
  });

  it('shows the last digits of a card from before cards were IDs once the server has started', async () => {
    const id = await add(kid),
      system = { kind: 'system', householdId: owner.householdId } as const;
    await withScope(system, () =>
      db().updateTable('identityDocuments').set({ numberLast4: null }).where('id', '=', id).execute(),
    );
    await fillCardDigits();
    const listed = (await run(owner, 'family.list_ids', { memberId: kid.memberId })).find((d: any) => d.id === id);
    expect(listed.last4).toBe(CARD.memberNumber.slice(-4));
  });

  it('is one of the person’s IDs', async () => {
    const id = await add(kid, { expiresOn: '2027-12-31' });
    const listed = (await run(owner, 'family.list_ids', { memberId: kid.memberId })).find((d: any) => d.id === id);
    expect(listed).toMatchObject({
      type: 'health_insurance',
      label: 'Example Mutual insurance card',
      hasNumber: true,
      last4: CARD.memberNumber.slice(-4),
      expiresOn: '2027-12-31',
    });
    await refused(run(owner, 'ids.update', { id, expiresOn: null }), 400);
    await refused(run(owner, 'ids.create', { memberId: kid.memberId, type: 'health_insurance' }), 400);
    const fresh = { ...owner, reauthenticatedAt: new Date() };
    expect(await run(fresh, 'ids.reveal', { id })).toEqual({ value: CARD.memberNumber });
  });

  it('has one open renewal task at a time', async () => {
    const id = await add(kid, { expiresOn: '2027-12-31' }),
      renew = () => run(owner, 'family.create_renewal_task', { id });
    const first = (await renew()).id;
    await refused(renew(), 409);
    await run(owner, 'tasks.complete', { id: first });
    expect((await renew()).id).not.toBe(first);
  });

  it('is there for a client given Family or Healthcare, and no other', async () => {
    const id = await add(owner);
    const family = await agentFor(owner, ['family:read']),
      healthcare = await agentFor(owner, ['health:read', 'health:write']),
      files = await agentFor(owner, ['documents:read', 'documents:write']);
    expect((await run(family, 'family.list_ids')).some((d: any) => d.id === id)).toBe(true);
    expect(await cardOf(healthcare, id)).toMatchObject({ insurer: CARD.insurer });
    const seen = (who: Ctx) =>
      as(who, async () => [
        await db().selectFrom('identityDocuments').select('type').execute(),
        await db().selectFrom('insurancePlans').select('id').execute(),
      ]);
    expect(await seen(files)).toEqual([[], []]);
    const [ids] = await seen(healthcare);
    expect(new Set(ids!.map((r: any) => r.type))).toEqual(new Set(['health_insurance']));
  });

  it('is stored with its member number sealed', async () => {
    await add(owner);
    const c = ownerClient();
    await c.connect();
    const { rows } = await c.query<{ row: string }>('select to_jsonb(h)::text as row from identity_documents h');
    await c.end();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((r) => r.row).join('')).not.toContain('MEMBERNUM');
  });

  it('replace each other, one for each side, and stay out of the other documents', async () => {
    const id = await add(owner),
      first = await snap(owner, id),
      back = await snap(owner, id, 'back'),
      second = await snap(owner, id);
    expect(await cardOf(owner, id)).toMatchObject({ frontDocumentId: second, backDocumentId: back });
    await refused(opens(owner, first), 404);
    expect((await opens(adult, second)).mime).toBe('image/png');
    const listed = (await run(owner, 'health.list_documents')).map((d: any) => d.id);
    expect(listed).not.toContain(second);
    expect(listed).not.toContain(back);
    await run(owner, 'documents.delete', { id: back });
    expect(await cardOf(owner, id)).toMatchObject({ frontDocumentId: second, backDocumentId: null });
    await run(owner, 'health.delete_insurance', { id });
    expect(await cardOf(owner, id)).toBeUndefined();
    await refused(opens(owner, second), 404);
  });

  it('never outlive a card deleted, or changed, as they are added', async () => {
    for (let n = 0; n < 8; n++) {
      const id = await add(owner);
      const first = await snap(owner, id);
      const [gone, added] = await Promise.allSettled([
        run(owner, 'health.delete_insurance', { id }),
        snap(owner, id),
        run(owner, 'documents.delete', { id: first }),
      ]);
      expect(gone.status).toBe('fulfilled');
      if (added.status === 'fulfilled') await refused(opens(owner, added.value), 404);
      else expect(added.reason).toMatchObject({ status: 404 });
    }
  });

  it('are pictures', async () => {
    const id = await add(owner),
      pdf = await prepareUpload(owner, Buffer.from('%PDF-1.7 x'));
    await refused(
      as(owner, () => setCardPhoto(owner, id, 'front', 'card.pdf', pdf)),
      400,
    );
  });
});

describe('an agent', () => {
  it('reads the plan, never the member number or a photo, and never sets either', async () => {
    const id = await add(owner),
      front = await snap(owner, id),
      agent = await agentFor(owner),
      approved = { ...agent, approved: { memberId: owner.memberId, reason: '' } };
    const seen = await cardOf(agent, id);
    expect(seen).toMatchObject({
      insurer: 'Example Mutual',
      primaryCareCents: 2500,
      hasMemberNumber: true,
      frontDocumentId: null,
    });
    for (const [a, i] of [
      ['health.list_insurance', {}],
      ['health.list_documents', {}],
      ['documents.search', { search: 'Insurance' }],
      ['search.all', { search: 'MEMBERNUM' }],
    ] as const)
      expect(JSON.stringify(await run(agent, a, i)), a).not.toContain('MEMBERNUM');
    for (const [a, i] of [
      ['health.save_insurance', { id, memberNumber: '1' }],
      ['health.download_document', { id: front }],
      ['documents.download', { id: front }],
      ['health.update_document', { id: front, name: 'x' }],
      ['health.delete_document', { id: front }],
      ['documents.delete', { id: front }],
    ] as const)
      await expect(run(approved, a, i), a).rejects.toThrow();
    await refused(
      as(agent, () => readDocument(agent, front)),
      404,
    );
    await run(agent, 'health.save_insurance', { id, planName: 'Bronze Plan' });
    expect(await cardOf(owner, id)).toMatchObject({ memberNumber: CARD.memberNumber, planName: 'Bronze Plan' });
    // The photos go with the card, though the agent that deletes it can't see them.
    await run(owner, 'health.save_insurance', { planId: seen.planId });
    await run(approved, 'health.delete_insurance', { id });
    await refused(opens(owner, front), 404);
  });
});

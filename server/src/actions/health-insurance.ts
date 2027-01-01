import { randomUUID } from 'node:crypto';
import { INSURANCE_KINDS } from '@lp/shared';
import { z } from 'zod';
import { action, byId, cents, date, drops, given, id, name } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db } from '../db/db.ts';
import type { Upload } from '../services/files.ts';
import { insertDocument } from '../services/folders.ts';
import { auditId, deleteId, lastFour, numberContext } from '../services/ids.ts';
import { keys, notes, opt, person, personOf } from './health.ts';

// Insurance cards: each is one of a person's IDs, with its number, its dates and a photo of each side, and what it says of
// the plan is the plan's, shared by everyone on it. The number is sealed like any ID's. A person sees the card whole,
// without confirming who they are again, since it is there to be shown at a front desk. An agent gets neither number nor photos.

const amount = cents.nullable().optional();
/** What is the plan's: the same for everyone on it. */
const planFields = {
  kind: z.enum(keys(INSURANCE_KINDS)).optional(),
  insurer: name(200).optional().describe('The company on the card'),
  groupName: opt(200).describe('The employer or group the plan comes through'),
  planName: opt(200),
  network: opt(200),
  groupNumber: opt(60),
  planCode: opt(60).describe('A plan code, such as the BCBS number'),
  rxGroup: opt(60),
  rxBin: opt(60),
  rxPcn: opt(60),
  primaryCareCents: amount,
  preventiveCents: amount,
  mentalHealthCents: amount,
  specialistCents: amount,
  urgentCareCents: amount,
  emergencyCents: amount,
  deductibleIndividualInCents: amount,
  deductibleIndividualOutCents: amount,
  deductibleFamilyInCents: amount,
  deductibleFamilyOutCents: amount,
  outOfPocketIndividualInCents: amount,
  outOfPocketIndividualOutCents: amount,
  outOfPocketFamilyInCents: amount,
  outOfPocketFamilyOutCents: amount,
  contactLines: z
    .string()
    .max(4000)
    .optional()
    .describe('Phone numbers and websites, one on each line: “Customer service: 800-555-0100”'),
  claimsAddress: opt(500),
  notes,
};
/** What is this person's own card's. */
const cardFields = {
  memberName: opt(200).describe('The name as printed on the card'),
  memberPrefix: opt(20),
  memberNumber: opt(60).describe('Only a person can enter it, in the app'),
  memberSuffix: opt(20),
  printedOn: date.nullable().optional(),
  expiresOn: date.nullable().optional(),
};
const PLAN_KEYS = Object.keys(planFields) as (keyof typeof planFields)[];
export type CardSide = 'front' | 'back';

/** A card, held until this is done, so a photo added as another is, or as the card is deleted, never outlives the card. */
async function lockCard(cardId: string) {
  const card = await db()
    .selectFrom('identityDocuments')
    .select(['id', 'memberId', 'planId'])
    .where('id', '=', cardId)
    .where('type', '=', 'health_insurance')
    .where('deletedAt', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!card?.planId) throw notFound('insurance card');
  return { ...card, planId: card.planId };
}
async function lockPlan(planId: string) {
  const plan = await db()
    .selectFrom('insurancePlans')
    .selectAll()
    .where('id', '=', planId)
    .where('deletedAt', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!plan) throw notFound('insurance plan');
  return plan;
}
/** The plan a card is on and the one it goes to, in one order, so two people who swap plans don't wait for each other. */
async function lockPlans(...planIds: string[]): Promise<void> {
  for (const p of [...new Set(planIds)].sort()) await lockPlan(p);
}
/** Whether this is the only card on its plan, which then goes with it. One of somebody who is gone from here doesn't count. */
const isLast = async (planId: string, cardId: string): Promise<boolean> =>
  !(await db()
    .selectFrom('identityDocuments as i')
    .innerJoin('members as m', 'm.id', 'i.memberId')
    .select('i.id')
    .where('i.planId', '=', planId)
    .where('i.id', '!=', cardId)
    .where('i.deletedAt', 'is', null)
    .where('m.deletedAt', 'is', null)
    .executeTakeFirst());
/** A plan goes with the last card on it. This one has left it, or is deleted. */
async function dropUnused(planId: string, cardId: string): Promise<void> {
  await lockPlan(planId);
  if (await isLast(planId, cardId))
    await db().updateTable('insurancePlans').set({ deletedAt: new Date() }).where('id', '=', planId).execute();
}

/** Add or replace the photo of one side of a card. It is the card's scan, and shows only on it. */
export async function setCardPhoto(
  ctx: Ctx,
  cardId: string,
  side: CardSide,
  fileName: string,
  file: Upload,
): Promise<{ id: string }> {
  requireAccess(ctx, 'health', 'change');
  // The page shows it as a picture, so it has to be one every browser can show.
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mime))
    throw invalid('Choose a photo of the card: JPEG, PNG or WebP.');
  await lockCard(cardId);
  await db()
    .updateTable('documents')
    .set({ deletedAt: new Date() })
    .where('identityDocumentId', '=', cardId)
    .where('cardSide', '=', side)
    .where('deletedAt', 'is', null)
    .execute();
  return insertDocument({ identityDocumentId: cardId, cardSide: side, kind: 'id', name: fileName }, file);
}
/** A card and its photos, and its plan where nobody else is on it. */
export async function deleteCard(ctx: Ctx, cardId: string): Promise<void> {
  const { planId } = await lockCard(cardId);
  await deleteId(ctx, cardId);
  await dropUnused(planId, cardId);
}
/** Whose cards are on each of these plans, by name: each person once. But one card, where it is said, doesn't count. */
async function holdersOf(planIds: string[]): Promise<(planId: string, but?: string) => { id: string; name: string }[]> {
  const rows = planIds.length
    ? await db()
        .selectFrom('identityDocuments as i')
        .innerJoin('members as m', 'm.id', 'i.memberId')
        .select(['i.planId', 'i.id as cardId', 'm.id', 'm.name'])
        .where('i.planId', 'in', planIds)
        .where('i.deletedAt', 'is', null)
        .where('m.deletedAt', 'is', null)
        .orderBy('m.name')
        .orderBy('m.id')
        .execute()
    : [];
  return (planId, but) => [
    ...new Map(
      rows.filter((r) => r.planId === planId && r.cardId !== but).map((r) => [r.id, { id: r.id, name: r.name }]),
    ).values(),
  ];
}

export const healthInsurance = {
  'health.list_insurance': action({
    summary:
      'A person’s insurance cards: insurer, plan, group and pharmacy numbers, copays, deductibles, who to call, and who else is on the plan. The member number, with what is printed before and after it, and the photos show only in the app',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const cards = await db()
        .selectFrom('identityDocuments as i')
        .innerJoin('insurancePlans as p', 'p.id', 'i.planId')
        .select(PLAN_KEYS.map((k) => `p.${k}` as const))
        .select([
          'i.id',
          'i.planId',
          'i.memberId',
          'i.nameOnCard as memberName',
          'i.numberPrefix',
          'i.numberSuffix',
          'i.numberSealed',
          'i.issuedOn as printedOn',
          'i.expiresOn',
        ])
        .where('i.memberId', '=', memberId)
        .where('i.deletedAt', 'is', null)
        .orderBy('i.createdAt')
        .orderBy('i.id')
        .execute();
      const photos = cards.length
        ? await db()
            .selectFrom('documents')
            .select(['id', 'identityDocumentId', 'cardSide'])
            .where(
              'identityDocumentId',
              'in',
              cards.map((c) => c.id),
            )
            .where('cardSide', 'is not', null)
            .where('deletedAt', 'is', null)
            .execute()
        : [];
      const holders = await holdersOf(cards.map((c) => c.planId!));
      const photo = (cardId: string, side: CardSide) =>
        photos.find((p) => p.identityDocumentId === cardId && p.cardSide === side)?.id ?? null;
      return cards.map(({ numberSealed, numberPrefix, numberSuffix, ...c }) => ({
        ...c,
        hasMemberNumber: !!numberSealed,
        alsoOn: holders(c.planId!, c.id),
        frontDocumentId: photo(c.id, 'front'),
        backDocumentId: photo(c.id, 'back'),
        ...(ctx.agent
          ? {}
          : {
              memberPrefix: numberPrefix,
              memberSuffix: numberSuffix,
              memberNumber: numberSealed
                ? openSealed(numberSealed, numberContext('health_insurance', c.id)).toString()
                : null,
            }),
      }));
    },
  }),
  'health.list_insurance_plans': action({
    summary:
      'The insurance plans the household’s cards are on, and who is on each: one is entered once for everyone on it',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async () => {
      const plans = await db()
        .selectFrom('insurancePlans')
        .select(['id', 'insurer', 'kind', 'planName', 'groupName'])
        .where('deletedAt', 'is', null)
        .orderBy('insurer')
        .orderBy('id')
        .execute();
      const holders = await holdersOf(plans.map((p) => p.id));
      // One left by somebody who is gone from here is nobody's to choose.
      return plans.map((p) => ({ ...p, people: holders(p.id) })).filter((p) => p.people.length);
    },
  }),
  'health.save_insurance': action({
    summary:
      'Add an insurance card for a person, or change one: only the fields sent. What it says of the plan (the insurer, group, pharmacy numbers, copays, deductibles, who to call, notes) changes for everyone on the plan. A person adds the member number and the photos in the app',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      ...person,
      planId: id
        .nullable()
        .optional()
        .describe(
          'A plan from health.list_insurance_plans, to put the card on it. Null gives a card that shares its plan a plan of its own',
        ),
      ...cardFields,
      ...planFields,
    }),
    consent: async (_ctx, i) => {
      if (!i.id || !i.planId) return null;
      const was = await lockCard(i.id);
      await lockPlans(was.planId, i.planId);
      return i.planId !== was.planId && (await isLast(was.planId, was.id))
        ? drops('Deletes the plan the card is on now, as nobody else is on it.', [was.planId])
        : null;
    },
    run: async (ctx, { id: cid, memberId, planId, ...v }) => {
      const { memberName, memberPrefix, memberNumber, memberSuffix, printedOn, expiresOn, ...rest } = v;
      if (ctx.agent && memberNumber !== undefined)
        throw forbidden('Agents can never set a member number. A person enters it in the app.');
      const was = cid ? await lockCard(cid) : undefined;
      if (was && memberId && memberId !== was.memberId) throw invalid('A card stays with the person it belongs to.');
      const plan = given(rest);
      if (!was && !planId && !plan.insurer) throw invalid('Give the insurance company.');
      const cardId = cid ?? randomUUID();
      if (was && planId) await lockPlans(was.planId, planId);
      let on = planId ?? was?.planId;
      // Alone on its plan, it has one of its own already.
      if (on && (planId !== null || (was && (await isLast(was.planId, was.id))))) {
        await lockPlan(on);
        if (Object.keys(plan).length) await db().updateTable('insurancePlans').set(plan).where('id', '=', on).execute();
      } else {
        // A plan of its own starts from what the shared one said.
        const from = was ? await lockPlan(was.planId) : undefined;
        on = (
          await db()
            .insertInto('insurancePlans')
            .values({
              ...(from ? Object.fromEntries(PLAN_KEYS.map((k) => [k, from[k]])) : {}),
              ...plan,
              insurer: plan.insurer ?? from!.insurer,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
      }
      const card = given({
        planId: on,
        nameOnCard: memberName,
        numberPrefix: memberPrefix,
        numberSuffix: memberSuffix,
        issuedOn: printedOn,
        expiresOn,
        ...(memberNumber === undefined
          ? {}
          : {
              numberSealed: memberNumber ? seal(memberNumber, numberContext('health_insurance', cardId)) : null,
              numberLast4: lastFour(memberNumber),
            }),
      });
      if (was) {
        await db().updateTable('identityDocuments').set(card).where('id', '=', cardId).execute();
        if (on !== was.planId) await dropUnused(was.planId, cardId);
      } else
        await db()
          .insertInto('identityDocuments')
          .values({
            ...card,
            id: cardId,
            memberId: await personOf(ctx, memberId),
            type: 'health_insurance',
            remindMonthsBefore: 1,
          })
          .execute();
      await auditId(was ? 'id.changed' : 'id.added', ctx, cardId, was ? {} : { type: 'health_insurance' });
      return { id: cardId };
    },
  }),
  'health.delete_insurance': action({
    summary: 'Delete an insurance card and its photos. The plan stays while someone else is on it',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    consent: async (_ctx, i) => {
      const { planId } = await lockCard(i.id);
      return (await isLast(planId, i.id)) ? drops('Deletes the plan too, as nobody else is on it.', [planId]) : null;
    },
    run: (ctx, i) => deleteCard(ctx, i.id),
  }),
};

import { randomUUID } from 'node:crypto';
import { INSURANCE_KINDS } from '@lp/shared';
import { z } from 'zod';
import { action, byId, cents, date, id, name } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db } from '../db/db.ts';
import type { Upload } from '../services/files.ts';
import {
  insertHealthFile,
  keys,
  notes,
  opt,
  ownRecord,
  person,
  personOf,
  saveRecord,
  shares,
  softDelete,
  visibility,
} from './health.ts';

// Insurance cards: what a card says, and a photo of each side. The member number is sealed like an ID's. A person who
// sees the card sees it whole, since it is there to be shown at a front desk. An agent gets neither number nor photos.

const amount = cents.nullable().optional();
const cardFields = {
  kind: z.enum(keys(INSURANCE_KINDS)).optional(),
  insurer: name(200).optional().describe('The company on the card'),
  groupName: opt(200).describe('The employer or group the plan comes through'),
  planName: opt(200),
  network: opt(200),
  memberName: opt(200).describe('The name as printed on the card'),
  memberPrefix: opt(20),
  memberNumber: opt(60).describe('Only a person can enter it, in the app'),
  memberSuffix: opt(20),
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
  printedOn: date.nullable().optional(),
  notes,
  visibility: visibility.optional(),
};
const numberContext = (cardId: string) => `health_insurance.member_number:${cardId}`;
export type CardSide = 'front' | 'back';
const PHOTO = { front: 'frontDocumentId', back: 'backDocumentId' } as const;

const photosOf = (cardId: string) =>
  db()
    .selectFrom('healthInsurance')
    .select(['frontDocumentId', 'backDocumentId'])
    .where('id', '=', cardId)
    .executeTakeFirstOrThrow();

/**
 * A card, held until this is done, so a photo added as another is, or as the card is deleted, never outlives its place
 * on the card. Only whoever may change the card can hold it.
 */
async function lockCard(cardId: string) {
  const card = await db()
    .selectFrom('healthInsurance')
    .select(['memberId', 'visibility', 'frontDocumentId', 'backDocumentId'])
    .where('id', '=', cardId)
    .where('deletedAt', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!card) throw notFound('insurance card');
  return card;
}

/** Add or replace the photo of one side of a card. It is a health file, seen by whoever sees the card. */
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
  const card = await lockCard(cardId);
  const old = card[PHOTO[side]];
  if (old) await softDelete('healthDocuments', old);
  const made = await insertHealthFile(
    { memberId: card.memberId, visibility: card.visibility, documentType: 'insurance' },
    { ...file, name: fileName },
  );
  await db()
    .updateTable('healthInsurance')
    .set({ [PHOTO[side]]: made.id })
    .where('id', '=', cardId)
    .execute();
  return made;
}

export const healthInsurance = {
  'health.list_insurance': action({
    summary:
      'A person’s insurance cards: insurer, plan, group and pharmacy numbers, copays, deductibles and who to call. The member number and the photos show only in the app',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) => {
      const memberId = await personOf(ctx, i.memberId);
      const cards = await db()
        .selectFrom('healthInsurance')
        .selectAll()
        .where('memberId', '=', memberId)
        .where('deletedAt', 'is', null)
        .orderBy('createdAt')
        .orderBy('id')
        .execute();
      return cards.map(
        ({
          memberNumberSealed,
          householdId: _h,
          createdBy: _c,
          deletedAt: _d,
          updatedAt: _u,
          createdAt: _a,
          ...c
        }) => ({
          ...c,
          hasMemberNumber: !!memberNumberSealed,
          ...(ctx.agent
            ? {}
            : {
                memberNumber: memberNumberSealed
                  ? openSealed(memberNumberSealed, numberContext(c.id)).toString()
                  : null,
              }),
        }),
      );
    },
  }),
  'health.save_insurance': action({
    summary:
      'Add an insurance card for a person, or change one: only the fields sent. A person adds the member number and the photos in the app',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), ...person, ...cardFields }),
    ownOnly: ownRecord('healthInsurance'),
    consent: shares('healthInsurance'),
    run: async (ctx, { id: cid, memberId, memberNumber, ...v }) => {
      if (ctx.agent && memberNumber !== undefined)
        throw forbidden('Agents can never set a member number. A person enters it in the app.');
      if (!cid && !v.insurer) throw invalid('Give the insurance company.');
      const cardId = cid ?? randomUUID();
      const saved = await saveRecord(
        ctx,
        'healthInsurance',
        { id: cid, memberId, visibility: v.visibility },
        {
          ...v,
          ...(cid ? {} : { id: cardId }),
          ...(memberNumber === undefined
            ? {}
            : { memberNumberSealed: memberNumber ? seal(memberNumber, numberContext(cardId)) : null }),
        },
      );
      // The photos show to whoever sees the card, no more and no fewer.
      if (cid && v.visibility) {
        const photos = Object.values(await photosOf(cid)).filter((x) => x !== null);
        if (photos.length)
          await db()
            .updateTable('healthDocuments')
            .set({ visibility: v.visibility })
            .where('id', 'in', photos)
            .execute();
      }
      return saved;
    },
  }),
  'health.delete_insurance': action({
    summary: 'Delete an insurance card and its photos',
    area: 'health',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ownRecord('healthInsurance'),
    run: async (_ctx, i) => {
      const { frontDocumentId, backDocumentId } = await lockCard(i.id);
      for (const photo of [frontDocumentId, backDocumentId]) if (photo) await softDelete('healthDocuments', photo);
      await softDelete('healthInsurance', i.id);
    },
  }),
};

import type { Ctx } from '../core/context.ts';
import { db, elevate } from '../db/db.ts';
import { audit } from './audit.ts';

// What an ID and an insurance card, which is one, have in common.

/** What was done with an ID, for the security log. */
export const auditId = (event: string, ctx: Ctx, iid: string, detail: Record<string, unknown> = {}): Promise<void> =>
  audit(event, ctx, { identityDocumentId: iid, ...detail });
/** What an ID's number is sealed to. A card's is not as others': cards came from a table of their own, already sealed. */
export const numberContext = (type: string, iid: string): string =>
  type === 'health_insurance' ? `health_insurance.member_number:${iid}` : `identity_documents.number:${iid}`;
/** What is shown of a number without asking: nothing of one so short that it would give most of it away. */
export const lastFour = (number: string | null | undefined): string | null =>
  number && number.length >= 7 ? number.slice(-4) : null;
/** An ID and its scans. An agent that may delete a card never sees its photos, so they go in elevate. */
export async function deleteId(ctx: Ctx, iid: string): Promise<void> {
  const deletedAt = new Date();
  const gone = await db()
    .updateTable('identityDocuments')
    .set({ deletedAt })
    .where('id', '=', iid)
    .where('deletedAt', 'is', null)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return;
  await elevate('system', () =>
    db().updateTable('documents').set({ deletedAt }).where('identityDocumentId', '=', iid).execute(),
  );
  await auditId('id.deleted', ctx, iid);
}

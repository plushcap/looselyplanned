import { db } from '../db/db.ts';
import type { Ctx } from '../core/context.ts';

/** Append to the audit log, in the current transaction. Never put a secret or an ID number in `detail`. */
export async function audit(
  event: string,
  who: Partial<Ctx> | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db()
    .insertInto('auditLog')
    .values({
      event,
      householdId: who?.householdId ?? null,
      memberId: who?.memberId ?? null,
      agentId: who?.agent?.id ?? null,
      detail: JSON.stringify(detail),
    })
    .execute();
}

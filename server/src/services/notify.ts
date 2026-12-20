import type { Area } from '@lp/shared';
import { db } from '../db/db.ts';

export interface Notice {
  kind: string;
  title: string;
  body?: string;
  link?: string;
  sourceKey?: string;
  /** What it tells about. An agent sees only notices from areas it was given. */ area?: Area;
}
/** Leave a notice for these people, if they are still here. Phones are told by the push job afterwards: no network in a transaction. */
export async function notify(memberIds: string[], notice: Notice): Promise<void> {
  if (!memberIds.length) return;
  const here = await db()
    .selectFrom('members')
    .select('id')
    .where('id', 'in', memberIds)
    .where('deletedAt', 'is', null)
    .execute();
  if (!here.length) return;
  const insert = db()
    .insertInto('notifications')
    .values(here.map((m) => ({ memberId: m.id, ...notice })));
  await (
    notice.sourceKey ? insert.onConflict((oc) => oc.columns(['memberId', 'sourceKey']).doNothing()) : insert
  ).execute();
}

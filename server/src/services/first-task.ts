import { generateKeyBetween } from 'fractional-indexing';
import { db } from '../db/db.ts';
import { lockRanks } from './planning.ts';

/**
 * A task the app adds by itself, before every other, in the first category everyone sees. Run as the household. Null when
 * its source key has had its task already, or there is no category for it.
 */
export async function addTaskFirst(t: {
  title: string;
  notes?: string;
  dueOn: string;
  assigneeId: string | null;
  createdBy: string | null;
  sourceKey: string;
  private?: boolean;
}): Promise<string | null> {
  const category = await db()
    .selectFrom('taskCategories')
    .select(['id', 'defaultPriority'])
    .where('deletedAt', 'is', null)
    .where('visibility', '=', 'everyone')
    .orderBy('rank')
    .limit(1)
    .executeTakeFirst();
  if (!category) return null;
  await lockRanks();
  // Before every task, and every place someone gave one in a list.
  const [task, place] = await Promise.all([
    db()
      .selectFrom('tasks')
      .select((eb) => eb.fn.min('rank').as('r'))
      .executeTakeFirst(),
    db()
      .selectFrom('taskRanks')
      .select((eb) => eb.fn.min('rank').as('r'))
      .executeTakeFirst(),
  ]);
  const first = [task?.r, place?.r].filter((x): x is string => !!x).sort()[0] ?? null;
  const made = await db()
    .insertInto('tasks')
    .values({
      ...t,
      categoryId: category.id,
      priority: category.defaultPriority,
      rank: generateKeyBetween(null, first),
    })
    .onConflict((oc) => oc.columns(['householdId', 'sourceKey']).doNothing())
    .returning('id')
    .executeTakeFirst();
  return made?.id ?? null;
}

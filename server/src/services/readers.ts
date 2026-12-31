import { db } from '../db/db.ts';

/**
 * The members who see what an area keeps for the adults, as its policies decide it: an adult whose role sees everyone's,
 * and who hasn't left.
 * For the system scope.
 */
export async function adultsWhoSee(area: 'health' | 'family'): Promise<string[]> {
  const rows = await db()
    .selectFrom('members as m')
    .innerJoin('roleAccess as a', (j) => j.onRef('a.role', '=', 'm.role').on('a.area', '=', area))
    .select('m.id')
    .where('m.deletedAt', 'is', null)
    .where('m.role', 'in', ['owner', 'adult'])
    .where('a.level', 'in', ['all', 'view'])
    .execute();
  return rows.map((r) => r.id);
}
/** Who still sees something hidden: its person alone, or the adults. For the system scope. */
export const whoSeesHidden = async (
  area: 'health' | 'family',
  item: { memberId: string; visibility: string },
): Promise<string[]> => (item.visibility === 'only_me' ? [item.memberId] : adultsWhoSee(area));
/** Whether the adults' health records about someone are kept from them. For the system scope. */
export const keptFromPerson = async (memberId: string): Promise<boolean> =>
  !(await adultsWhoSee('health')).includes(memberId);

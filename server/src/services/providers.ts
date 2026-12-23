import { sql } from 'kysely';
import { db, elevate } from '../db/db.ts';

// A doctor, clinic, lab or program in Health is a shared contact with a health_providers row for what only Health needs
// to know. These keep the two together when the contact changes. The caller's right to change the contact is checked
// before any of them: what they read and write here is the household's, past what the caller sees, so none of it is
// ever answered.

/** Every column that names a provider on someone's record. A test holds it to the database's own foreign keys. */
export const PROVIDER_COLUMNS = [
  ['health_care_team', 'provider_id'],
  ['health_visits', 'provider_id'],
  ['health_tests', 'performing_lab_id'],
  ['health_tests', 'ordering_provider_id'],
  ['health_medication_courses', 'prescriber_id'],
  ['health_vision_prescriptions', 'provider_id'],
  ['health_conditions', 'provider_id'],
  ['health_notes', 'provider_id'],
] as const;

/** Whether anyone's care team, archived or not, or a kept record of anyone's names one of these providers. */
export async function providersInUse(providerIds: string[]): Promise<boolean> {
  if (!providerIds.length) return false;
  const ids = sql.join(providerIds);
  const uses = PROVIDER_COLUMNS.map(
    ([table, column]) =>
      sql`exists (select 1 from ${sql.table(table)} x where x.${sql.ref(column)} in (${ids})${
        table === 'health_care_team' ? sql`` : sql` and x.deleted_at is null`
      })`,
  );
  const { rows } = await elevate('system', () =>
    sql<{ used: boolean }>`select ${sql.join(uses, sql` or `)} as used`.execute(db()),
  );
  return !!rows[0]?.used;
}
const livingOf = (contactId: string) =>
  db()
    .selectFrom('healthProviders')
    .selectAll()
    .where('contactId', '=', contactId)
    .where('deletedAt', 'is', null)
    .orderBy('active', 'desc')
    .orderBy('createdAt')
    .execute();
/** The providers a contact is, whoever asks. */
export const providersOf = async (contactId: string): Promise<string[]> =>
  (await elevate('system', () => livingOf(contactId))).map((p) => p.id);

/** The provider goes with its contact. */
export const retireProviders = (contactId: string): Promise<unknown> =>
  elevate('system', () =>
    db()
      .updateTable('healthProviders')
      .set({ deletedAt: new Date() })
      .where('contactId', '=', contactId)
      .where('deletedAt', 'is', null)
      .execute(),
  );

/** Its name before stays among its other names, which imports match on. */
const renamed = (name: string) => ({
  name,
  aliases: sql<string[]>`case when name = ${name} or name = any(aliases) or cardinality(aliases) >= 50
    then aliases else aliases || name end`,
});
export const renameProviders = (contactId: string, name: string): Promise<unknown> =>
  elevate('system', () =>
    db()
      .updateTable('healthProviders')
      .set(renamed(name))
      .where('contactId', '=', contactId)
      .where('deletedAt', 'is', null)
      .execute(),
  );

/** When a contact is merged into another, its provider becomes the other's, with every record that names it. */
export async function mergeProviders(fromContactId: string, to: { id: string; displayName: string }): Promise<void> {
  await elevate('system', async () => {
    for (const loser of await livingOf(fromContactId)) {
      const [keep] = await livingOf(to.id);
      if (!keep) {
        await db()
          .updateTable('healthProviders')
          .set({ contactId: to.id, ...renamed(to.displayName) })
          .where('id', '=', loser.id)
          .execute();
        continue;
      }
      // Someone who has both keeps the one place on their care team, current if either was.
      await sql`update health_care_team k set ended_on = null from health_care_team l where k.provider_id = ${keep.id}
        and l.provider_id = ${loser.id} and l.member_id = k.member_id and l.ended_on is null`.execute(db());
      await sql`delete from health_care_team l using health_care_team k where l.provider_id = ${loser.id}
        and k.provider_id = ${keep.id} and k.member_id = l.member_id`.execute(db());
      for (const [table, column] of PROVIDER_COLUMNS)
        await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${keep.id}
          where ${sql.ref(column)} = ${loser.id}`.execute(db());
      await db()
        .updateTable('healthProviders')
        .set({
          cliaNumber: keep.cliaNumber ?? loser.cliaNumber,
          aliases: [...new Set([...keep.aliases, ...loser.aliases, loser.name])]
            .filter((a) => a !== keep.name)
            .slice(0, 50),
          notes: [keep.notes, loser.notes]
            .filter((n) => n.trim())
            .join('\n\n')
            .slice(0, 10_000),
        })
        .where('id', '=', keep.id)
        .execute();
      await db().updateTable('healthProviders').set({ deletedAt: new Date() }).where('id', '=', loser.id).execute();
    }
  });
}

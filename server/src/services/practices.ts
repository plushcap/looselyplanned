import { sql } from 'kysely';
import { db } from '../db/db.ts';

// A practice is an organization that is also a provider in Health, and a doctor works at one through an ordinary job
// (contact_employment), whose title is the doctor's specialty there. All of this reads with the caller's own access:
// without Health nobody is a doctor here, and a job shows only to someone who sees both of its contacts.

export interface Practice {
  id: string;
  name: string;
  phone: string | null;
  booking: string | null;
  address: string | null;
}

/** How to reach each of these practices. An archived one counts too: it is still where the doctor is. */
export async function practiceDetails(contactIds: string[]): Promise<Map<string, Practice>> {
  if (!contactIds.length) return new Map();
  const reach = (kind: 'phone' | 'booking') =>
    sql<string | null>`(select m.value from contact_methods m where m.contact_id = c.id and m.kind = ${kind}
      order by m.is_primary desc, m.sort_order nulls last, m.created_at limit 1)`.as(kind);
  const rows = await db()
    .selectFrom('contacts as c')
    .select(['c.id', 'c.displayName as name', reach('phone'), reach('booking')])
    .select(
      sql<string | null>`(select nullif(a.formatted, '') from contact_addresses a where a.contact_id = c.id
        order by a.is_primary desc, a.created_at limit 1)`.as('address'),
    )
    .where('c.id', 'in', contactIds)
    .where('c.deletedAt', 'is', null)
    .execute();
  return new Map(rows.map((r) => [r.id, { ...r, address: r.address?.split('\n').join(', ') ?? null }]));
}

/** The jobs these people hold now at a practice, each person's first one first: that one is "their practice". */
export const practiceJobs = (contactIds: string[]) =>
  db()
    .selectFrom('contactEmployment as e')
    .innerJoin('contacts as o', (j) => j.onRef('o.id', '=', 'e.organizationId').on('o.deletedAt', 'is', null))
    .select(['e.id', 'e.contactId', 'e.organizationId', 'e.jobTitle'])
    .where('e.contactId', 'in', contactIds)
    .where('e.isCurrent', '=', true)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('healthProviders as p')
          .select('p.id')
          .whereRef('p.contactId', '=', 'o.id')
          .where('p.deletedAt', 'is', null),
      ),
    )
    .orderBy('e.createdAt')
    .orderBy('e.id')
    .execute();

/** Each doctor's practice, with the job there and their specialty. */
export async function practicesOf(
  contactIds: string[],
): Promise<Map<string, Practice & { jobId: string; specialty: string }>> {
  if (!contactIds.length) return new Map();
  const first = new Map<string, Awaited<ReturnType<typeof practiceJobs>>[number]>();
  for (const j of await practiceJobs(contactIds)) if (!first.has(j.contactId)) first.set(j.contactId, j);
  const details = await practiceDetails([...new Set([...first.values()].map((j) => j.organizationId))]);
  return new Map(
    [...first].flatMap(([who, j]) => {
      const p = details.get(j.organizationId);
      return p ? [[who, { ...p, jobId: j.id, specialty: j.jobTitle }] as const] : [];
    }),
  );
}

/** How many doctors work at each of these practices now. Archived ones aren't counted. */
export async function doctorCounts(contactIds: string[]): Promise<Map<string, number>> {
  if (!contactIds.length) return new Map();
  const rows = await db()
    .selectFrom('contactEmployment as e')
    .innerJoin('contacts as d', 'd.id', 'e.contactId')
    .innerJoin('healthProviders as p', 'p.contactId', 'd.id')
    .select(['e.organizationId as id', sql<string>`count(distinct d.id)`.as('n')])
    .where('e.organizationId', 'in', contactIds)
    .where('e.isCurrent', '=', true)
    .where('d.deletedAt', 'is', null)
    .where('d.status', '=', 'active')
    .where('p.deletedAt', 'is', null)
    .where('p.kind', '=', 'physician')
    .groupBy('e.organizationId')
    .execute();
  return new Map(rows.map((r) => [r.id, Number(r.n)]));
}

/** Of these contacts, the ones who are doctors, each with whom they see now among the people whose health the caller sees. */
export async function whomTheySee(contactIds: string[], now: string): Promise<Map<string, string[]>> {
  if (!contactIds.length) return new Map();
  const rows = await db()
    .selectFrom('healthProviders as p')
    .leftJoin('healthCareTeam as t', (j) =>
      j.onRef('t.providerId', '=', 'p.id').on((eb) => eb.or([eb('t.endedOn', 'is', null), eb('t.endedOn', '>', now)])),
    )
    .leftJoin('members as m', (j) => j.onRef('m.id', '=', 't.memberId').on('m.deletedAt', 'is', null))
    .select(['p.contactId', 'm.name'])
    .where('p.contactId', 'in', contactIds)
    .where('p.deletedAt', 'is', null)
    .where('p.kind', '=', 'physician')
    .orderBy('m.name')
    .execute();
  const seen = new Map<string, string[]>();
  for (const r of rows) {
    const names = seen.get(r.contactId!) ?? [];
    if (r.name && !names.includes(r.name)) names.push(r.name);
    seen.set(r.contactId!, names);
  }
  return seen;
}

import { sql } from 'kysely';
import { z } from 'zod';
import { action, date, id, name } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import {
  coursesOf,
  freeKey,
  notes,
  ownRecord,
  person,
  personOf,
  providerForContact,
  providerName,
  saveRecord,
  shares,
  visibility,
} from './health.ts';
import { insertContact } from './contacts.ts';

// Vaccines: each dose is a finished course of a medication of kind vaccine, on the day it was given, so visits, files,
// notes and the vaccine record see it as they see any other. Here it is recorded by names: what, where and when.

/** A person's doses, newest first. One that is planned, or dated later than today, hasn't been given yet. */
export async function dosesOf(memberId: string) {
  const [now, courses] = await Promise.all([today(), coursesOf(memberId, { kind: 'vaccine' })]);
  return courses.map((c) => ({ ...c, given: c.status !== 'planned' && c.startedOn <= now }));
}

/** The catalogue's vaccine of this name, added when it isn't there and the caller keeps the catalogue. */
async function vaccineNamed(ctx: Ctx, vaccine: string): Promise<string> {
  const had = await db()
    .selectFrom('healthMedications')
    .select('id')
    .where('kind', '=', 'vaccine')
    .where('deletedAt', 'is', null)
    .where(
      sql<boolean>`(lower(name) = lower(${vaccine})
        or exists (select 1 from unnest(aliases || brand_names) a where lower(a) = lower(${vaccine})))`,
    )
    .orderBy(sql`lower(name) = lower(${vaccine})`, 'desc')
    .orderBy('createdAt')
    .executeTakeFirst();
  if (had) return had.id;
  if (ctx.access.health !== 'all')
    throw forbidden('That vaccine isn’t on the household’s list yet. Choose one that is, or ask an adult to add it.');
  const made = await db()
    .insertInto('healthMedications')
    .values({ key: await freeKey('healthMedications', vaccine), name: vaccine, kind: 'vaccine' })
    .returning('id')
    .executeTakeFirstOrThrow();
  return made.id;
}

/**
 * Whether the caller may add a shared contact on the way, by the rules contacts.create goes by. A Teen's agent asks first
 * there, so it adds none here.
 */
const addsContacts = (ctx: Ctx) =>
  ctx.access.shared_contacts === 'all' &&
  (!ctx.agent || (ctx.role !== 'teen' && ctx.agent.scopes.includes('shared_contacts:write')));
/**
 * The place of this name: one Health has, else the shared contact, else a new shared contact. Someone who can't add
 * contacts adds the place to Health alone.
 */
async function placeNamed(ctx: Ctx, organization: string): Promise<string> {
  const had = await db()
    .selectFrom('healthProviders')
    .select('id')
    .where('deletedAt', 'is', null)
    .where('kind', 'not in', ['self', 'device'])
    .where(sql<boolean>`lower(name) = lower(${organization})`)
    .orderBy('active', 'desc')
    .orderBy('createdAt')
    .executeTakeFirst();
  if (had) return had.id;
  const contact = await db()
    .selectFrom('contacts')
    .select('id')
    .where('deletedAt', 'is', null)
    .where('visibility', '=', 'everyone')
    .where('status', '=', 'active')
    .where(sql<boolean>`lower(display_name) = lower(${organization})`)
    .orderBy(sql`kind = 'organization'`, 'desc')
    .orderBy('createdAt')
    .executeTakeFirst();
  if (contact) return providerForContact(contact.id);
  if (addsContacts(ctx)) {
    const medical = await db().selectFrom('contactTags').select('key').where('key', '=', 'medical').execute();
    const added = await insertContact({
      kind: 'organization',
      displayName: organization,
      tags: medical.map((t) => t.key),
    });
    return providerForContact(added.id);
  }
  const made = await db()
    .insertInto('healthProviders')
    .values({ key: await freeKey('healthProviders', organization), name: organization, kind: 'clinic' })
    .returning('id')
    .executeTakeFirstOrThrow();
  return made.id;
}

export const healthVaccines = {
  'health.list_vaccines': action({
    summary: 'The vaccines a person has had, newest first: what, where and the day. given is false for a planned one',
    area: 'health',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ ...person }),
    run: async (ctx, i) =>
      (await dosesOf(await personOf(ctx, i.memberId))).map((d) => ({
        id: d.id,
        vaccine: d.medication,
        organization: d.prescriber,
        givenOn: d.startedOn,
        given: d.given,
        notes: d.notes,
        visitId: d.visitId,
        visibility: d.visibility,
      })),
  }),
  'health.save_vaccine': action({
    summary:
      'Record a vaccine a person was given: what, the organization that gave it, and the day; or change one. A place not known yet becomes a shared contact. Delete one with health.delete_course',
    area: 'health',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional(),
      ...person,
      vaccine: name(200).optional().describe('What it was, such as Influenza or MMR'),
      organization: name(200).optional().describe('Where: the pharmacy, clinic or practice that gave it'),
      givenOn: date.optional(),
      visitId: id.nullable().optional().describe('The visit where it was given'),
      notes,
      visibility: visibility.optional(),
    }),
    ownOnly: ownRecord('healthMedicationCourses'),
    consent: shares('healthMedicationCourses'),
    run: async (ctx, { id: vid, memberId, vaccine, organization, givenOn, ...v }) => {
      // A name sent back unchanged stays the very same vaccine and place, even where two share a name.
      let same: { vaccine: string; organization: string | null } | undefined;
      if (vid) {
        same = await db()
          .selectFrom('healthMedicationCourses as c')
          .innerJoin('healthMedications as m', 'm.id', 'c.medicationId')
          .select('m.name as vaccine')
          .select(providerName('c.prescriberId').as('organization'))
          .where('c.id', '=', vid)
          .where('c.deletedAt', 'is', null)
          .where('m.kind', '=', 'vaccine')
          .executeTakeFirst();
        if (!same) throw notFound('vaccine');
      } else if (!vaccine || !organization || !givenOn)
        throw invalid('Give the vaccine, the organization that gave it, and the day.');
      if (givenOn && givenOn > (await today()))
        throw invalid('Record a vaccine once it has been given. For one to come, plan a visit.');
      return saveRecord(
        ctx,
        'healthMedicationCourses',
        { id: vid, memberId, visibility: v.visibility },
        {
          ...v,
          medicationId: vaccine && vaccine !== same?.vaccine ? await vaccineNamed(ctx, vaccine) : undefined,
          prescriberId:
            organization && organization !== same?.organization ? await placeNamed(ctx, organization) : undefined,
          // Given and done with in a day, so it never counts as something being taken.
          ...(givenOn ? { startedOn: givenOn, endedOn: givenOn, status: 'completed' } : {}),
        },
      );
    },
  }),
};

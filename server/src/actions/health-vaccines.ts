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
  privateWith,
  providerForContact,
  providerName,
  saveRecord,
  shares,
  visibility,
  type Visibility,
} from './health.ts';
import { insertContact } from './contacts.ts';

// Vaccines: each dose is a finished course of a medication of kind vaccine, on the day it was given, so visits, files,
// notes and the vaccine record see it as they see any other. Here it is recorded by names: what, where and when.

/** A person's doses, newest first. One that is planned, or dated later than today, hasn't been given yet. */
export async function dosesOf(memberId: string) {
  const [now, courses] = await Promise.all([today(), coursesOf(memberId, { kind: 'vaccine' })]);
  return courses.map((c) => ({ ...c, given: c.status !== 'planned' && c.startedOn <= now }));
}

/** The lists of vaccines and places are the household's: a private dose never puts a name of its own on them. */
function refuseNewName(hidden: boolean, called: string): void {
  if (hidden)
    throw invalid(
      `“${called}” isn’t on the household’s lists yet, and adding it would show its name to others. Use a name already there, or let more people see this vaccine.`,
    );
}
const sameButCase = (a: string, b: string | null | undefined) => a !== b && a.toLowerCase() === b?.toLowerCase();

/** The catalogue's vaccine of this name, added when it isn't there and the caller keeps the catalogue. */
async function vaccineNamed(ctx: Ctx, vaccine: string, hidden: boolean): Promise<string> {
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
  refuseNewName(hidden, vaccine);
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
 * The place of this name: one Health has, else the shared contact, else a new shared contact, for those who may
 * add one.
 */
async function placeNamed(ctx: Ctx, organization: string, hidden: boolean): Promise<string> {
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
    .where('status', '=', 'active')
    .where(sql<boolean>`lower(display_name) = lower(${organization})`)
    .orderBy(sql`visibility = 'everyone'`, 'desc')
    .orderBy(sql`kind = 'organization'`, 'desc')
    .orderBy('createdAt')
    .executeTakeFirst();
  // The caller's own private contact is refused there: a shared copy would give its name away.
  if (contact) return providerForContact(contact.id);
  if (!addsContacts(ctx))
    throw forbidden('That place isn’t in shared Contacts yet. Choose one that is, or ask someone who can add it.');
  refuseNewName(hidden, organization);
  const medical = await db().selectFrom('contactTags').select('key').where('key', '=', 'medical').execute();
  const added = await insertContact({
    kind: 'organization',
    displayName: organization,
    tags: medical.map((t) => t.key),
  });
  return providerForContact(added.id);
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
      let same:
        | {
            medicationId: string;
            vaccine: string;
            organization: string | null;
            givenOn: string;
            visibility: Visibility;
          }
        | undefined;
      if (vid) {
        same = await db()
          .selectFrom('healthMedicationCourses as c')
          .innerJoin('healthMedications as m', 'm.id', 'c.medicationId')
          .select(['c.medicationId', 'm.name as vaccine', 'c.startedOn as givenOn', 'c.visibility'])
          .select(providerName('c.prescriberId').as('organization'))
          .where('c.id', '=', vid)
          .where('c.deletedAt', 'is', null)
          .where('m.kind', '=', 'vaccine')
          .executeTakeFirst();
        if (!same) throw notFound('vaccine');
      } else if (!vaccine || !organization || !givenOn)
        throw invalid('Give the vaccine, the organization that gave it, and the day.');
      // One planned for a day to come can be changed and stay planned.
      const given = !!givenOn && givenOn <= (await today());
      if (givenOn && !given && givenOn !== same?.givenOn)
        throw invalid('Record a vaccine once it has been given. For one to come, plan a visit.');
      const vis = (await privateWith({ visitId: v.visitId }, v.visibility)) ?? same?.visibility,
        hidden = vis === 'only_me' || vis === 'adults';
      if (organization && sameButCase(organization, same?.organization))
        throw invalid('Change how a place’s name is written on its contact.');
      let medicationId: string | undefined;
      if (same && vaccine && sameButCase(vaccine, same.vaccine)) {
        // The same vaccine, written better: its name on the list changes, for whoever keeps the list.
        if (ctx.access.health !== 'all') throw forbidden('An adult can change how a vaccine’s name is written.');
        await db()
          .updateTable('healthMedications')
          .set({ name: vaccine })
          .where('id', '=', same.medicationId)
          .execute();
      } else if (vaccine && vaccine !== same?.vaccine) medicationId = await vaccineNamed(ctx, vaccine, hidden);
      return saveRecord(
        ctx,
        'healthMedicationCourses',
        { id: vid, memberId, visibility: v.visibility },
        {
          ...v,
          medicationId,
          prescriberId:
            organization && organization !== same?.organization
              ? await placeNamed(ctx, organization, hidden)
              : undefined,
          // Given and done with in a day, so it never counts as something being taken.
          ...(given ? { startedOn: givenOn, endedOn: givenOn, status: 'completed' } : {}),
        },
      );
    },
  }),
};

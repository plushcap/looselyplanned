import { CONTACT_NOTE_TYPES, NOTE_STATUSES, NOTE_TYPES, type Area } from '@lp/shared';
import { z } from 'zod';
import { action, byId, given, id, page } from '../core/action.ts';
import { requireAccess, type Ctx } from '../core/context.ts';
import { invalid, notFound } from '../core/errors.ts';
import { db, today } from '../db/db.ts';
import { changeable as changeableContact, visible } from './contacts.ts';
import { hangsOn, keys, noteFields, noteTargets, partial, person, personOf } from './health.ts';

// Notes: one kind, about one contact or about one person's health. The journal has its own, with the day they are on.

const TYPES = { ...NOTE_TYPES, ...CONTACT_NOTE_TYPES };
type About = { contactId: string | null } | { contactId?: undefined; memberId: string | null };
const areaOf = (n: About): Area => (n.contactId ? 'shared_contacts' : 'health');
const TARGETS = Object.keys(noteTargets) as (keyof typeof noteTargets)[];

/** A note, which the caller may change. */
async function changeable(ctx: Ctx, nid: string) {
  const n = await db()
    .selectFrom('notes')
    .select(['contactId', 'memberId'])
    .where('id', '=', nid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!n) throw notFound('note');
  requireAccess(ctx, areaOf(n), 'change');
  // One on a contact that is deleted went with it.
  if (n.contactId) await changeableContact(ctx, n.contactId);
  return n;
}
/** What a note says it is has to be something a note on that can be. */
function checkType(ofContact: boolean, v: { noteType?: string | undefined } & Record<string, unknown>): void {
  if (v.noteType && !Object.hasOwn(ofContact ? CONTACT_NOTE_TYPES : NOTE_TYPES, v.noteType))
    throw invalid(
      `A note about ${ofContact ? 'a contact' : 'someone’s health'} is one of: ${keys(ofContact ? CONTACT_NOTE_TYPES : NOTE_TYPES).join(', ')}.`,
    );
  if (ofContact && TARGETS.some((k) => v[k]))
    throw invalid('Only a note about someone’s health is about a health record.');
}
const about = {
  contactId: id.optional().describe('The contact it is about. Leave it out for a note about someone’s health'),
  ...person,
};
const onlyOne = { message: 'A note is about a contact or about someone’s health, not both.' };

export const notes = {
  'notes.list': action({
    summary:
      'The notes about a contact, or about a person’s health, newest first. Questions for the doctor that are still open make the next visit’s list',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z
      .strictObject({
        ...about,
        noteType: z.enum(keys(TYPES)).optional(),
        status: z.enum(keys(NOTE_STATUSES)).optional(),
        ...page,
      })
      .refine((i) => !i.contactId || !i.memberId, onlyOne),
    run: async (ctx, i) => {
      requireAccess(ctx, areaOf({ contactId: i.contactId ?? null }), 'some');
      let q = db().selectFrom('notes').selectAll().where('deletedAt', 'is', null);
      q = i.contactId
        ? q.where('contactId', '=', (await visible.contact(i.contactId)).id)
        : q.where('memberId', '=', await personOf(ctx, i.memberId));
      if (i.noteType) q = q.where('noteType', '=', i.noteType);
      if (i.status) q = q.where('status', '=', i.status);
      return q.orderBy('notedOn', 'desc').orderBy('id', 'desc').limit(i.limit).offset(i.offset).execute();
    },
  }),
  'notes.save': action({
    summary:
      'Write a dated note, or change one: about a contact (a conversation, a gift idea, a follow-up), or about a person’s health, and then about one record if you like: a marker, draw, result, medication, course, eye prescription, visit or provider',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({
        id: id.optional(),
        ...about,
        ...partial(noteFields),
        noteType: z
          .enum(keys(TYPES))
          .optional()
          .describe(
            `About a contact: ${keys(CONTACT_NOTE_TYPES).join(', ')}. About health: ${keys(NOTE_TYPES).join(', ')}`,
          ),
      })
      .refine((i) => !i.contactId || !i.memberId, onlyOne),
    run: async (ctx, { id: nid, contactId, memberId, ...v }) => {
      const named = TARGETS.filter((k) => v[k]);
      if (named.length > 1) throw invalid('A note is about one record at most.');
      const set: typeof v = { ...v };
      // Pointing it at one record lets go of any other.
      if (named.length) for (const k of TARGETS) set[k] ??= null;
      if (nid) {
        const n = await changeable(ctx, nid);
        if ((contactId && contactId !== n.contactId) || (memberId && memberId !== n.memberId))
          throw invalid('A note stays with who it is about.');
        checkType(!!n.contactId, v);
        await hangsOn(v);
        const changed = given(set);
        if (Object.keys(changed).length) await db().updateTable('notes').set(changed).where('id', '=', nid).execute();
        return { id: nid };
      }
      requireAccess(ctx, areaOf({ contactId: contactId ?? null }), 'change');
      if (!v.body) throw invalid('Write the note.');
      checkType(!!contactId, v);
      await hangsOn(v);
      const on = contactId
        ? { contactId: (await changeableContact(ctx, contactId)).id }
        : { memberId: await personOf(ctx, memberId) };
      return db()
        .insertInto('notes')
        .values({
          ...given(set),
          ...on,
          noteType: v.noteType ?? (contactId ? 'general' : 'observation'),
          body: v.body,
          notedOn: v.notedOn ?? (await today()),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'notes.delete': action({
    summary: 'Delete a note',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,

    // Before anyone is asked to approve what would then be refused.
    consent: async (ctx, i) => (await changeable(ctx, i.id), null),
    run: async (ctx, i) => {
      await changeable(ctx, i.id);
      await db().updateTable('notes').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
};

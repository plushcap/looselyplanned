import { addDays, daysBetween, nextOccurrence, withScheme } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  action,
  asksAll,
  asksPerson,
  asksOnMove,
  asksToAdd,
  asksToShare,
  byId,
  date,
  drops,
  given,
  id,
  like,
  name,
  page,
  text,
} from '../core/action.ts';
import { requireWriteScope, type Ctx } from '../core/context.ts';
import { conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { afterCommit, db, elevate, today } from '../db/db.ts';
import { cutPhoto, discard, storePhoto } from '../services/files.ts';
import { assertMembers } from '../services/links.ts';
import {
  contentsOf,
  dropsFiles,
  findFolder,
  getDocument,
  isPrivateFile,
  lockFolders,
  renameFolder,
  settleFiles,
} from '../services/folders.ts';
import {
  holdContacts,
  mergeProviders,
  providersInUse,
  providersOf,
  renameProviders,
  retireProviders,
} from '../services/providers.ts';
import { doctorCounts, practicesOf, whomTheySee } from '../services/practices.ts';
import { allTasksOf, files } from './plans.ts';

// The address book: a contact is a person or an organization, and everything else hangs off it. What a contact's
// visibility allows decides who sees and changes every row on it; the policies are the boundary, these checks give a
// clear refusal.

// ── Values ───────────────────────────────────────────────────────────────────────────

const slug = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lower-case letters, digits and single hyphens, such as home-services.');
/** A handle made from a name: "Dr. Ana María O’Neil" is ana-maria-o-neil. */
export const slugify = (s: string, max = 60): string =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, max)
    .replace(/^-+|-+$/g, '') || 'contact';
const optionalText = (max: number) => z.string().trim().max(max).nullable();
const url = z
  .url({ protocol: /^https?$/ })
  .max(2000)
  .nullable();

const METHOD_KINDS = ['phone', 'email', 'url', 'booking', 'social', 'messaging', 'other'] as const;
/** What lookups and duplicates go by: + and digits for a phone, lower case for an email. */
export function normalizeMethod(kind: (typeof METHOD_KINDS)[number], value: string): string {
  const v = value.trim();
  if (kind === 'email') return v.toLowerCase();
  if (kind === 'phone') {
    const digits = v.replace(/\D/g, '');
    if (v.startsWith('+')) return `+${digits}`;
    // Ten digits are a North American number; a short code keeps its digits.
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
    return digits || v;
  }
  return kind === 'url' || kind === 'booking' || kind === 'social' ? v.toLowerCase() : v;
}
/** A website or booking link opens in a browser, so it is a web address: brightsmiles.com is https://brightsmiles.com. */
export function webAddress(value: string): string {
  const full = withScheme(value);
  const at = URL.canParse(full) ? new URL(full) : null;
  if (!at || !/^https?:$/.test(at.protocol) || !at.hostname.includes('.') || /\s/.test(full) || full.length > 500)
    throw invalid('Give a web address, such as https://brightsmiles.com.');
  return full;
}
const methodValue = (kind: (typeof METHOD_KINDS)[number], value: string) =>
  kind === 'url' || kind === 'booking' ? webAddress(value) : value;

const COUNTRIES: Record<string, string> = {
  USA: 'US',
  'U.S.': 'US',
  'U.S.A.': 'US',
  'UNITED STATES': 'US',
  'UNITED STATES OF AMERICA': 'US',
  AMERICA: 'US',
  CANADA: 'CA',
  MEXICO: 'MX',
  'UNITED KINGDOM': 'GB',
  UK: 'GB',
  'GREAT BRITAIN': 'GB',
};
const US_STATES: Record<string, string> = Object.fromEntries(
  (
    'AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,CO Colorado,CT Connecticut,DE Delaware,DC District of Columbia,' +
    'FL Florida,GA Georgia,HI Hawaii,ID Idaho,IL Illinois,IN Indiana,IA Iowa,KS Kansas,KY Kentucky,LA Louisiana,ME Maine,' +
    'MD Maryland,MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,NE Nebraska,NV Nevada,' +
    'NH New Hampshire,NJ New Jersey,NM New Mexico,NY New York,NC North Carolina,ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,' +
    'PA Pennsylvania,RI Rhode Island,SC South Carolina,SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,' +
    'WA Washington,WV West Virginia,WI Wisconsin,WY Wyoming,PR Puerto Rico'
  )
    .split(',')
    .map((s) => [s.slice(3).toUpperCase(), s.slice(0, 2)]),
);
/** ISO two-letter codes, such as US. */
export function normalizeCountry(country: string | null | undefined): string | null | undefined {
  if (country === undefined || country === null) return country;
  const c = country.trim().toUpperCase();
  if (!c) return null;
  const code = COUNTRIES[c] ?? c;
  if (!/^[A-Z]{2}$/.test(code)) throw invalid('Give the country as its two-letter code, such as US.');
  return code;
}
/** Upper case, and a US state by its postal code: South Carolina is SC. */
export const normalizeRegion = (region: string, country: string | null | undefined): string => {
  const r = region.trim().toUpperCase();
  return !country || country === 'US' ? (US_STATES[r] ?? r) : r;
};
type AddressParts = { street?: string; extended?: string; poBox?: string; city?: string; region?: string };
type AddressLines = AddressParts & { postalCode?: string; country?: string | null };
export const formatAddress = (a: AddressLines): string =>
  [
    a.street,
    a.extended,
    a.poBox ? `PO Box ${a.poBox}` : '',
    [[a.city, a.region].filter(Boolean).join(', '), a.postalCode].filter(Boolean).join(' '),
    a.country && a.country !== 'US' ? a.country : '',
  ]
    .map((l) => l?.trim())
    .filter(Boolean)
    .join('\n');

// ── Fields ───────────────────────────────────────────────────────────────────────────

/** A person's name as it shows: the name they go by, or their first name, then their last name. */
export const personName = (p: {
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  nickname?: string | null | undefined;
}) => [p.nickname || p.firstName, p.lastName].filter(Boolean).join(' ').slice(0, 120).trim();

const contactFields = {
  displayName: name().describe(
    'What shows everywhere, such as "Lowcountry Pediatrics". An organization needs one. Leave it out for a person: it is made from the name they go by, or their first name, and their last name.',
  ),
  kind: z.enum(['person', 'organization']),
  firstName: optionalText(80),
  middleName: optionalText(80),
  lastName: optionalText(80),
  prefix: optionalText(20).describe('Dr., Rev.'),
  suffix: optionalText(20).describe('Jr., III'),
  nickname: optionalText(80).describe('The name they go by, which shows in place of their first name.'),
  tags: z.array(slug(40)).max(20).describe('Keys from contacts.list_tags.'),
  isFavorite: z.boolean(),
  notes: text().describe('What this contact is, written once. A running log goes in contacts.add_note.'),
  status: z
    .enum(['active', 'archived'])
    .describe('archived keeps a contact without listing it. Merging is contacts.merge.'),
  source: z.enum(['google-contacts', 'linkedin', 'manual', 'import']),
  sourceRef: optionalText(200).describe('The id the source system gives, for matching on a later import.'),
  contactHouseholdId: id.nullable().describe('The household from contacts.list_households this contact belongs to.'),
  memberId: id.nullable().describe('The family member this contact is, for the few who are both.'),
  visibility: z.enum(['everyone', 'only_me']),
};
/** The first choice of each, set with the contact itself. A contact's other ways to be reached have actions of their own. */
const REACH = { phone: 'phone', email: 'email', website: 'url', booking: 'booking' } as const;
const reachFields = {
  phone: optionalText(500).describe('Their main phone.'),
  email: optionalText(500).describe('Their main email.'),
  website: optionalText(500).describe('Their website.'),
  booking: optionalText(500).describe('The page where an appointment with them is booked.'),
};
const methodFields = {
  kind: z.enum(METHOD_KINDS).describe('url is a website. booking is a page to book an appointment on.'),
  label: text(40).describe('Free text: Mobile, Work, Home, LinkedIn.'),
  value: z.string().trim().min(1).max(500),
  isPrimary: z.boolean(),
  sortOrder: z.number().int().min(0).max(10_000).nullable(),
  notes: text(1000),
};
const addressFields = {
  label: text(40),
  street: text(200),
  extended: text(200).describe('Apartment, suite or unit.'),
  poBox: text(40),
  city: text(100),
  region: text(40).describe('State or province. A US state is kept as its postal code.'),
  postalCode: text(20),
  country: z.string().max(60).nullable().describe('A two-letter code such as US.'),
  formatted: text(1000).describe('The whole address as it should print. Made from the parts when left out.'),
  isPrimary: z.boolean(),
  isMailing: z.boolean(),
  notes: text(1000),
};
const jobFields = {
  organizationId: id.describe('A contact whose kind is organization.'),
  jobTitle: text(120),
  department: text(120),
  employmentType: z
    .enum(['full-time', 'part-time', 'contract', 'internship', 'self-employed', 'volunteer', 'board', 'other'])
    .nullable(),
  location: text(120),
  startedOn: date.nullable(),
  endedOn: date.nullable(),
  isCurrent: z.boolean().describe('Still there. A job with an end date is not current.'),
  description: text(),
  source: z.enum(['google-contacts', 'linkedin', 'manual', 'conversation']),
  sourceUrl: url,
  notes: text(1000),
};
const noteFields = {
  notedOn: date,
  noteType: z.enum(['general', 'interaction', 'gift-idea', 'follow-up', 'other']),
  body: z.string().trim().min(1).max(10_000),
  followUpOn: date.nullable(),
  status: z.enum(['open', 'closed']).describe('For a follow-up.'),
};
const documentFields = {
  documentId: id.nullable().describe('A file in Documents.'),
  kind: z.enum(['business-card', 'correspondence', 'document', 'other']),
  title: text(200),
  isPrimary: z.boolean(),
  capturedOn: date.nullable(),
  sourceUrl: url,
  notes: text(1000),
};
const relationshipFields = {
  typeId: id.describe('A kind from contacts.list_relationship_types.'),
  startedOn: date.nullable(),
  endedOn: date.nullable(),
  notes: text(1000),
};
const dateFields = {
  kind: z.enum(['birthday', 'anniversary', 'death', 'work-anniversary', 'met-on', 'other']),
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
  year: z.number().int().min(1850).max(2200).nullable(),
  label: text(80),
  partnerName: text(120),
  notify: z.boolean().describe('Whether this date reminds anyone and shows on Home and the calendar.'),
  dayOfNudge: z.boolean(),
  notifyDaysBefore: z.number().int().min(0).max(365).nullable(),
  remindMemberIds: z
    .array(id)
    .max(20)
    .describe(
      'For a shared contact, who to remind. Everyone who can see it when that is nobody. A private contact’s reminders go to its owner.',
    ),
  taskTitle: text(200).nullable().describe('A task to make each year, such as "Send Grandma a card". null for none.'),
  taskLeadDays: z.number().int().min(0).max(365).nullable(),
  taskAssigneeId: id.nullable(),
  notes: text(1000),
};
/** One of each of these on a contact. */
const ONE_ONLY = new Set(['birthday', 'anniversary', 'death']);

// ── Access ───────────────────────────────────────────────────────────────────────────

type Contact = Awaited<ReturnType<typeof visible.contact>>;
const visible = {
  contact: async (cid: string) =>
    (await db()
      .selectFrom('contacts')
      .selectAll()
      .where('id', '=', cid)
      .where('deletedAt', 'is', null)
      .executeTakeFirst()) ??
    (() => {
      throw notFound('contact');
    })(),
};
/** Which of the two contact rows of the matrix applies decides who may change it. */
const mayChange = (ctx: Ctx, c: { visibility: string }) => {
  requireWriteScope(ctx, c.visibility === 'everyone' ? 'shared_contacts' : 'private_contacts');
  if (c.visibility === 'everyone' ? ctx.access.shared_contacts !== 'all' : ctx.access.private_contacts !== 'own')
    throw forbidden();
};
const anyContacts = (ctx: Ctx) => {
  if (ctx.access.shared_contacts === 'none' && ctx.access.private_contacts === 'none') throw forbidden();
};
/** The household's lists (tags, households, relationship kinds) are kept by whoever may change shared contacts. */
const keepsLists = (ctx: Ctx) => mayChange(ctx, { visibility: 'everyone' });
/** Whether any of these is private, of those there are. */
const isPrivate = async (...cids: (string | null | undefined)[]): Promise<boolean> => {
  const ids = cids.filter((c) => !!c) as string[];
  // One that is deleted counts too, and one that isn't there is nobody's.
  return (
    ids.length > 0 &&
    !!(await db()
      .selectFrom('contacts')
      .select('id')
      .where('id', 'in', ids)
      .where('visibility', '=', 'only_me')
      .limit(1)
      .executeTakeFirst())
  );
};
export const changeable = async (ctx: Ctx, cid: string) => {
  const c = await visible.contact(cid);
  mayChange(ctx, c);
  return c;
};

function canMerge(keep: Contact, loser: Contact): void {
  if (keep.id === loser.id) throw invalid('Choose two different contacts.');
  if (keep.status === 'merged' || loser.status === 'merged') throw conflict('One of these was already merged.');
  if (keep.kind !== loser.kind) throw invalid('A person and an organization can’t be merged.');
  // A shared contact merged into a private one would vanish for everyone else, and take their details with it.
  if (keep.visibility === 'only_me' && loser.visibility === 'everyone')
    throw invalid('Keep the shared contact, or share the one to keep first.');
}

async function assertTags(tags: string[] | undefined) {
  if (!tags?.length) return;
  const known = new Set(
    (await db().selectFrom('contactTags').select('key').where('key', 'in', tags).execute()).map((t) => t.key),
  );
  const missing = tags.find((t) => !known.has(t));
  if (missing) throw invalid(`There is no tag "${missing}". Add it with contacts.save_tag first.`);
}
async function assertHousehold(hid: string | null | undefined) {
  if (hid && !(await db().selectFrom('contactHouseholds').select('id').where('id', '=', hid).executeTakeFirst()))
    throw notFound('household');
}
/** A key nobody in the household has, made from the name. A private contact's key can't be seen, so ask the index. */
/**
 * Keys are unique among shared contacts, and among each person's private ones, so a taken key never gives away a contact
 * the person can't see. One they can see is never given the same key: the check runs on their own access.
 */
export async function insertContact(
  values: Record<string, unknown> & { displayName: string; visibility?: string | undefined },
  key?: string,
) {
  const base = key ?? slugify(values.displayName);
  const shared = (values.visibility ?? 'everyone') === 'everyone';
  for (let n = 1; n <= 6; n++) {
    const candidate = n === 1 ? base : n < 6 ? `${base}-${n}` : `${base}-${crypto.randomUUID().slice(0, 8)}`;
    const seen = await db()
      .selectFrom('contacts')
      .select('id')
      .where('key', '=', candidate)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    const row = seen
      ? undefined
      : await db()
          .insertInto('contacts')
          .values({ ...values, displayName: values.displayName, key: candidate })
          .onConflict((oc) =>
            (shared ? oc.columns(['householdId', 'key']) : oc.columns(['householdId', 'ownerId', 'key']))
              .where('deletedAt', 'is', null)
              .where('visibility', '=', shared ? 'everyone' : 'only_me')
              .doNothing(),
          )
          .returning(['id', 'key'])
          .executeTakeFirst();
    if (row) return row;
    if (key) throw conflict(`Another contact has the key "${key}".`);
  }
  throw conflict('Could not find a free key for this contact.');
}

// ── Reading ──────────────────────────────────────────────────────────────────────────

/** The important dates coming up. One contact's are all of them; everyone's leave out the quiet and the retired. */
export async function upcomingDates(days: number, contactId?: string) {
  const now = await today();
  const rows = await db()
    .selectFrom('contactDates as d')
    .innerJoin('contacts as c', 'c.id', 'd.contactId')
    .select([
      'd.id',
      'd.contactId',
      'c.displayName as contactName',
      'c.visibility',
      'c.tags',
      (eb) => eb('c.photoKey', 'is not', null).as('hasPhoto'),
      'd.kind',
      'd.month',
      'd.day',
      'd.year',
      'd.label',
      'd.partnerName',
      'd.notify',
      'd.dayOfNudge',
      'd.draftMessage',
      'd.draftYear',
    ])
    .where('c.deletedAt', 'is', null)
    .$if(!!contactId, (q) => q.where('c.id', '=', contactId!))
    .$if(!contactId, (q) => q.where('c.status', '=', 'active').where('d.notify', '=', true))
    .execute();
  return rows
    .map(({ draftMessage, draftYear, ...d }) => {
      const on = nextOccurrence(d.month, d.day, now),
        year = Number(on.slice(0, 4));
      return {
        ...d,
        on,
        daysUntil: daysBetween(now, on),
        turning: d.year ? year - d.year : null,
        draft: draftYear === year ? draftMessage : null,
      };
    })
    .filter((d) => d.daysUntil <= days)
    .sort((a, b) => a.daysUntil - b.daysUntil || a.contactName.localeCompare(b.contactName));
}
const ofDate = async (dateId: string) => {
  const d = await db()
    .selectFrom('contactDates as d')
    .innerJoin('contacts as c', 'c.id', 'd.contactId')
    .select(['d.id', 'd.contactId', 'd.month', 'd.day', 'c.visibility'])
    .where('d.id', '=', dateId)
    .where('c.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!d) throw notFound('date');
  return d;
};
const ofPrivate = async (_ctx: Ctx, i: { id: string }) => (await ofDate(i.id)).visibility === 'only_me';

/** Each relationship read from this contact's end: stored ones as said, the others through their kind's inverse. */
async function relationshipsOf(cid: string) {
  const rows = await db()
    .selectFrom('contactRelationships as r')
    .innerJoin('contactRelationshipTypes as t', 't.id', 'r.typeId')
    .innerJoin('contacts as f', 'f.id', 'r.fromContactId')
    .innerJoin('contacts as o', 'o.id', 'r.toContactId')
    .leftJoin('contactRelationshipTypes as it', 'it.key', 't.inverseKey')
    .select([
      'r.id',
      'r.typeId',
      'r.fromContactId',
      'r.toContactId',
      'r.startedOn',
      'r.endedOn',
      'r.notes',
      't.key',
      't.label',
      't.category',
      'it.key as inverseKey',
      'it.label as inverseLabel',
      'f.displayName as fromName',
      'o.displayName as toName',
    ])
    .where((eb) => eb.or([eb('r.fromContactId', '=', cid), eb('r.toContactId', '=', cid)]))
    .where('f.deletedAt', 'is', null)
    .where('o.deletedAt', 'is', null)
    .orderBy('t.sortOrder')
    .execute();
  return rows.map((r) => {
    const stated = r.fromContactId === cid;
    return {
      id: r.id,
      typeId: r.typeId,
      derived: !stated,
      key: stated ? r.key : (r.inverseKey ?? r.key),
      label: stated ? r.label : (r.inverseLabel ?? r.label),
      category: r.category,
      contactId: stated ? r.toContactId : r.fromContactId,
      contactName: stated ? r.toName : r.fromName,
      startedOn: r.startedOn,
      endedOn: r.endedOn,
      notes: r.notes,
    };
  });
}

// ── Actions ──────────────────────────────────────────────────────────────────────────

/** Add, change and remove for a table of rows on one contact. */
type ChildTable = 'contactMethods' | 'contactNotes' | 'contactEmployment' | 'contactDocuments';
const parentOf = async (table: ChildTable, rowId: string, what: string) => {
  const row = await db().selectFrom(table).select('contactId').where('id', '=', rowId).executeTakeFirst();
  if (!row) throw notFound(what);
  return visible.contact(row.contactId);
};
// What joins two things is as private as the more private of them: others see it only where they see both. So a Teen's
// agent never puts it to the adults.
const job = async (jid: string) => {
  const j = await db()
    .selectFrom('contactEmployment')
    .select(['contactId', 'organizationId'])
    .where('id', '=', jid)
    .executeTakeFirst();
  if (!j) throw notFound('job');
  return j;
};
const isPrivateJob = async (jid: string): Promise<boolean> => {
  const j = await job(jid);
  return isPrivate(j.contactId, j.organizationId);
};
const relationship = async (rid: string) => {
  const r = await db()
    .selectFrom('contactRelationships')
    .select(['fromContactId', 'toContactId'])
    .where('id', '=', rid)
    .executeTakeFirst();
  if (!r) throw notFound('relationship');
  return r;
};
const isPrivateRelationship = async (rid: string): Promise<boolean> => {
  const r = await relationship(rid);
  return isPrivate(r.fromContactId, r.toContactId);
};
const attachment = async (aid: string) => {
  const a = await db()
    .selectFrom('contactDocuments')
    .select(['contactId', 'documentId'])
    .where('id', '=', aid)
    .executeTakeFirst();
  if (!a) throw notFound('document');
  return a;
};
const isPrivatePair = async (cid: string, did: string | null | undefined): Promise<boolean> =>
  (await isPrivate(cid)) || (!!did && (await isPrivateFile(did)));
const isPrivateAttachment = async (aid: string): Promise<boolean> => {
  const a = await attachment(aid);
  return isPrivatePair(a.contactId, a.documentId);
};

/**
 * A contact is kept from others only while nobody else's files are in its folder, as nobody moves those into a private
 * one. The folders are held first, before the contact, as a file being added for it does.
 */
async function noOthersFiles(ctx: Ctx, cid: string): Promise<void> {
  await lockFolders();
  // Private already, it hides nothing more.
  if (await isPrivate(cid)) return;
  // Seen whole: an agent may not be allowed Documents.
  const folder = await elevate('system', () => findFolder({ type: 'contact', id: cid }));
  if (folder && (await contentsOf(folder.id)).owners.some((m) => m !== ctx.memberId))
    throw conflict('Someone else has files in this contact’s folder, so it stays shared. Move them out first.');
}

export const contacts = {
  'contacts.list': action({
    summary:
      'List contacts, with their current employer, first phone and email, city and next important date. A doctor has their practice, and a practice how many doctors work there',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      view: z.enum(['all', 'shared', 'private']).default('all'),
      status: z.enum(['active', 'archived']).default('active'),
      kind: z.enum(['person', 'organization']).optional(),
      tag: slug(40).optional(),
      favorites: z.boolean().default(false),
      doctors: z.boolean().default(false).describe('Only the doctors, clinics, labs and programs in Healthcare.'),
      search: text(200)
        .optional()
        .describe('Matches names, nicknames, employers, notes and any phone, email or handle.'),
      ...page,
    }),
    run: async (ctx, i) => {
      anyContacts(ctx);
      const q = like(i.search ?? '');
      // Active contacts come from the directory; archived ones lack its derived columns, which only describe the living.
      let rows = db()
        .selectFrom('contacts as c')
        .leftJoin('contactDirectory as v', 'v.id', 'c.id')
        .where('c.deletedAt', 'is', null)
        .where('c.status', '=', i.status);
      if (i.view !== 'all') rows = rows.where('c.visibility', '=', i.view === 'shared' ? 'everyone' : 'only_me');
      if (i.kind) rows = rows.where('c.kind', '=', i.kind);
      if (i.tag) rows = rows.where(sql<boolean>`${i.tag} = any(c.tags)`);
      if (i.favorites) rows = rows.where('c.isFavorite', '=', true);
      // Providers show only to someone with Health, under their own policy.
      if (i.doctors)
        rows = rows.where((eb) =>
          eb.exists(
            eb
              .selectFrom('healthProviders as p')
              .select('p.id')
              .whereRef('p.contactId', '=', 'c.id')
              .where('p.deletedAt', 'is', null),
          ),
        );
      if (i.search)
        rows = rows.where((eb) =>
          eb.or([
            eb('c.displayName', 'ilike', q),
            eb('c.nickname', 'ilike', q),
            // "Dr. Lane" finds Jo Lane, whose name shows without the prefix.
            eb(sql<string>`concat_ws(' ', c.prefix, c.last_name)`, 'ilike', q),
            eb(sql<string>`concat_ws(' ', c.prefix, c.first_name, c.last_name, c.suffix)`, 'ilike', q),
            eb('c.notes', 'ilike', q),
            eb('v.employer', 'ilike', q),
            eb.exists(
              eb
                .selectFrom('contactMethods as m')
                .select('m.id')
                .whereRef('m.contactId', '=', 'c.id')
                .where((m) => m.or([m('m.value', 'ilike', q), m('m.valueNormalized', 'ilike', q)])),
            ),
          ]),
        );
      const { n } = await rows.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
      const list = await rows
        .select([
          'c.id',
          'c.key',
          'c.displayName',
          'c.kind',
          'c.nickname',
          'c.tags',
          'c.isFavorite',
          'c.visibility',
          'c.status',
          'c.createdAt',
          (eb) => eb('c.photoKey', 'is not', null).as('hasPhoto'),
          'v.employer',
          'v.jobTitle',
          'v.phone',
          'v.email',
          'v.city',
          'v.household',
          'v.methodCount',
          'v.website',
          'v.booking',
          (eb) =>
            eb
              .selectFrom('healthProviders as p')
              .select('p.kind')
              .whereRef('p.contactId', '=', 'c.id')
              .where('p.deletedAt', 'is', null)
              .orderBy('p.active', 'desc')
              .orderBy('p.createdAt')
              .limit(1)
              .as('providerKind'),
        ])
        .orderBy(sql`lower(c.display_name)`)
        .orderBy('c.id')
        .limit(i.limit)
        .offset(i.offset)
        .execute();
      const dates = await upcomingDates(366);
      const tags = await db()
        .selectFrom('contactTags')
        .select(['key', 'label', 'color'])
        .orderBy('sortOrder')
        .orderBy('label')
        .execute();
      const counts = await doctorCounts(
        list.filter((c) => c.providerKind && c.kind === 'organization').map((c) => c.id),
      );
      const practices = await practicesOf(list.filter((c) => c.providerKind === 'physician').map((c) => c.id));
      return {
        total: Number(n),
        tags,
        contacts: list.map((c) => ({
          ...c,
          practice: practices.get(c.id)?.name ?? null,
          doctorCount: counts.get(c.id) ?? 0,
          nextDate: dates.find((d) => d.contactId === c.id) ?? null,
        })),
      };
    },
  }),
  'contacts.get': action({
    summary:
      'See a contact: names, ways to reach them, addresses, jobs, household, relationships, notes, documents, dates and links',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({ id: id.optional(), key: slug(80).optional() }).refine((i) => !!i.id !== !!i.key, {
      message: 'Give the id or the key.',
    }),
    run: async (ctx, i) => {
      anyContacts(ctx);
      const cid =
        i.id ??
        (
          await db()
            .selectFrom('contacts')
            .select('id')
            .where('key', '=', i.key!)
            .where('deletedAt', 'is', null)
            // A private contact's key is unique among its owner's, so one of theirs can share a shared one's.
            .orderBy('visibility')
            .executeTakeFirst()
        )?.id;
      if (!cid) throw notFound('contact');
      const { photoKey, ...c } = await visible.contact(cid);
      const [methods, addresses, jobs, employees, notes, documents, dates] = await Promise.all([
        db()
          .selectFrom('contactMethods')
          .selectAll()
          .where('contactId', '=', c.id)
          .orderBy('kind')
          .orderBy('isPrimary', 'desc')
          .orderBy(sql`sort_order nulls last`)
          .orderBy('createdAt')
          .execute(),
        db()
          .selectFrom('contactAddresses')
          .selectAll()
          .where((eb) =>
            eb.or([
              eb('contactId', '=', c.id),
              ...(c.contactHouseholdId ? [eb('contactHouseholdId', '=', c.contactHouseholdId)] : []),
            ]),
          )
          .orderBy('isPrimary', 'desc')
          .orderBy('createdAt')
          .execute(),
        db()
          .selectFrom('contactEmployment as e')
          .innerJoin('contacts as o', 'o.id', 'e.organizationId')
          // All but which is their own practice: that says they are a doctor, which is Health's to tell.
          .select([
            'e.contactId',
            'e.createdAt',
            'e.department',
            'e.description',
            'e.employmentType',
            'e.endedOn',
            'e.householdId',
            'e.id',
            'e.isCurrent',
            'e.jobTitle',
            'e.location',
            'e.notes',
            'e.organizationId',
            'e.source',
            'e.sourceUrl',
            'e.startedOn',
            'e.updatedAt',
          ])
          .select('o.displayName as organizationName')
          .where('e.contactId', '=', c.id)
          .where('o.deletedAt', 'is', null)
          .orderBy('e.isCurrent', 'desc')
          .orderBy(sql`e.started_on desc nulls last`)
          .execute(),
        c.kind === 'organization'
          ? db()
              .selectFrom('contactEmployment as e')
              .innerJoin('contacts as p', 'p.id', 'e.contactId')
              .select(['e.id', 'e.contactId', 'p.displayName as contactName', 'p.status', 'e.jobTitle', 'e.isCurrent'])
              .where('e.organizationId', '=', c.id)
              .where('p.deletedAt', 'is', null)
              .orderBy('e.isCurrent', 'desc')
              .orderBy('p.displayName')
              .execute()
          : [],
        db()
          .selectFrom('contactNotes')
          .selectAll()
          .where('contactId', '=', c.id)
          .orderBy('notedOn', 'desc')
          .orderBy('createdAt', 'desc')
          .execute(),
        db()
          .selectFrom('contactDocuments as x')
          .leftJoin('documents as d', 'd.id', 'x.documentId')
          .selectAll('x')
          .select(['d.name as documentName', 'd.mime as documentMime'])
          .where('x.contactId', '=', c.id)
          .orderBy('x.isPrimary', 'desc')
          .orderBy('x.createdAt')
          .execute(),
        db()
          .selectFrom('contactDates')
          .selectAll()
          .where('contactId', '=', c.id)
          .orderBy('month')
          .orderBy('day')
          .execute(),
      ]);
      const wishes = await db()
        .selectFrom('dateWishes')
        .select(['contactDateId', 'year', 'how'])
        .where('contactDateId', 'in', [...dates.map((d) => d.id), sql<string>`null`])
        .orderBy('year')
        .execute();
      const next = await upcomingDates(366, c.id);
      const household = c.contactHouseholdId
        ? ((await db()
            .selectFrom('contactHouseholds')
            .select(['id', 'key', 'name', 'cardList'])
            .where('id', '=', c.contactHouseholdId)
            .executeTakeFirst()) ?? null)
        : null;
      const householdMembers = household
        ? await db()
            .selectFrom('contacts')
            .select(['id', 'displayName'])
            .where('contactHouseholdId', '=', household.id)
            .where('id', '!=', c.id)
            .where('deletedAt', 'is', null)
            .where('status', '=', 'active')
            .orderBy('displayName')
            .execute()
        : [];
      const member = c.memberId
        ? ((await db().selectFrom('members').select(['id', 'name']).where('id', '=', c.memberId).executeTakeFirst()) ??
          null)
        : null;
      const mergedInto = c.mergedIntoId
        ? ((await db()
            .selectFrom('contacts')
            .select(['id', 'displayName'])
            .where('id', '=', c.mergedIntoId)
            .where('deletedAt', 'is', null)
            .executeTakeFirst()) ?? null)
        : null;
      const projects =
        ctx.access.projects === 'none'
          ? []
          : await db()
              .selectFrom('projectContacts as l')
              .innerJoin('projects as x', 'x.id', 'l.projectId')
              .select(['x.id', 'x.name'])
              .where('x.deletedAt', 'is', null)
              .where('l.contactId', '=', c.id)
              .execute();
      const trips = await db()
        .selectFrom('tripContacts as l')
        .innerJoin('trips as x', 'x.id', 'l.tripId')
        .select(['x.id', 'x.name'])
        .where('x.deletedAt', 'is', null)
        .where('l.contactId', '=', c.id)
        .execute();
      const purchasesOf = await db()
        .selectFrom('warranties as w')
        .innerJoin('purchases as p', 'p.id', 'w.purchaseId')
        .select(['p.id', 'p.item as name'])
        .distinct()
        .where('w.claimContactId', '=', c.id)
        .where('p.deletedAt', 'is', null)
        .execute();
      // What Health keeps about a doctor, clinic or lab, to someone with Health.
      const provider = await db()
        .selectFrom('healthProviders')
        .select(['id', 'kind', 'cliaNumber', 'aliases', 'notes', 'createdBy'])
        .where('contactId', '=', c.id)
        .where('deletedAt', 'is', null)
        .orderBy('active', 'desc')
        .orderBy('createdAt')
        .executeTakeFirst();
      const sees = await whomTheySee([...new Set(employees.map((e) => e.contactId))], await today());
      return {
        ...c,
        // Whether the caller added it, never who did: that is someone with a record that names this doctor.
        provider: provider ? { ...provider, createdBy: undefined, mine: provider.createdBy === ctx.memberId } : null,
        practice: (provider?.kind === 'physician' && (await practicesOf([c.id])).get(c.id)) || null,
        hasPhoto: !!photoKey,
        methods,
        addresses: addresses.map((a) => ({ ...a, fromHousehold: a.contactId === null })),
        jobs,
        // Whom a doctor sees is null for someone who isn't one.
        employees: employees.map((e) => ({ ...e, sees: sees.get(e.contactId) ?? null })),
        household: household && { ...household, members: householdMembers },
        member,
        mergedInto,
        relationships: await relationshipsOf(c.id),
        notesLog: notes,
        documents,
        dates: dates.map((d) => ({
          ...d,
          next: next.find((n) => n.id === d.id) ?? null,
          wished: wishes.filter((w) => w.contactDateId === d.id).map(({ year, how }) => ({ year, how })),
        })),
        projects,
        trips,
        purchases: purchasesOf,
        tasks: await allTasksOf(ctx, 'contact', c.id),
        folder: (await findFolder({ type: 'contact', id: c.id })) ?? null,
      };
    },
  }),
  'contacts.create': action({
    summary: 'Add a person or an organization. Ways to reach them can come along',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      ...z.strictObject(contactFields).partial().shape,
      key: slug(80).optional().describe('A stable handle such as ana-ruiz. Made from the name when left out.'),
      ...z.strictObject(reachFields).partial().shape,
      methods: z
        .array(z.strictObject(methodFields).partial().required({ kind: true, value: true }))
        .max(25)
        .optional(),
    }),
    ownOnly: (_ctx, i) => i.visibility === 'only_me',
    run: async (ctx, { key, methods, phone, email, website, booking, ...i }) => {
      mayChange(ctx, { visibility: i.visibility ?? 'everyone' });
      await assertTags(i.tags);
      await assertHousehold(i.contactHouseholdId);
      await assertMembers([i.memberId]);
      const displayName = i.displayName ?? (i.kind === 'organization' ? '' : personName(i));
      if (!displayName)
        throw invalid(i.kind === 'organization' ? 'Give the organization a name.' : 'Give a first or last name.');
      const row = await insertContact({ ...given(i), displayName }, key);
      // The main ones first. One of them given among the methods too is the same one, with its label.
      const main = Object.entries({ phone, email, website, booking }).flatMap(([field, value]) =>
        value ? [{ kind: REACH[field as keyof typeof REACH], value, isPrimary: true }] : [],
      );
      const same = (a: { kind: MethodInput['kind']; value: string }, b: typeof a) =>
        a.kind === b.kind &&
        normalizeMethod(a.kind, methodValue(a.kind, a.value)) === normalizeMethod(b.kind, methodValue(b.kind, b.value));
      for (const m of main) await addMethod(row.id, { ...methods?.find((x) => same(x, m)), ...m });
      for (const m of methods ?? [])
        if (!main.some((x) => same(x, m)))
          await addMethod(row.id, main.some((x) => x.kind === m.kind) ? { ...m, isPrimary: false } : m);
      return row;
    },
  }),
  'contacts.update': action({
    summary: 'Change a contact, with their main phone, email, website and booking link. Its key never changes',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      ...z.strictObject(contactFields).partial().shape,
      ...z.strictObject(reachFields).partial().shape,
    }),
    ownOnly: async (_ctx, i) => (await isPrivate(i.id)) && i.visibility !== 'everyone',
    // Sharing a private item needs the person's yes.
    consent: async (ctx, i) => {
      if (!i.visibility || (i.visibility === 'only_me') === (await isPrivate(i.id))) return null;
      if (i.visibility === 'only_me') {
        await noOthersFiles(ctx, i.id);
        return drops('Hides this contact, with everything on it, from everyone else.');
      }
      return asksToShare(ctx) ? asksPerson('Shows this private contact, with everything on it, to everyone.') : null;
    },
    run: async (ctx, { id: cid, phone, email, website, booking, ...i }) => {
      if (i.visibility === 'only_me') await noOthersFiles(ctx, cid);
      const c = await changeable(ctx, cid);
      if (i.visibility && i.visibility !== c.visibility) {
        mayChange(ctx, { visibility: i.visibility });
        if (c.ownerId !== ctx.memberId) throw forbidden('Only the person who added this contact can make it private.');
        // Health's doctors are the household's, named after their contact: a private one would still show by name.
        if (i.visibility === 'only_me') {
          await holdContacts([cid], 'change');
          if ((await providersOf(cid)).length)
            throw ctx.access.health === 'none'
              ? conflict('This contact has to stay shared.')
              : conflict('This contact is a doctor in Healthcare, so it stays shared.', 'CONTACT_IS_DOCTOR');
        }
      }
      if (c.status === 'merged' && i.status) throw conflict('This contact was merged into another.');
      // The trigger that keeps employers organizations sees only this person's jobs. Jobs they can't see count too.
      if (i.kind && i.kind !== 'organization' && c.kind === 'organization') {
        const employs = await elevate('system', async () =>
          db().selectFrom('contactEmployment').select('id').where('organizationId', '=', cid).executeTakeFirst(),
        );
        // Never why: whoever works there may be someone's private contact.
        if (employs) throw conflict('This contact has to stay an organization.');
      }
      await assertTags(i.tags);
      await assertHousehold(i.contactHouseholdId);
      await assertMembers([i.memberId]);
      const set = given(i);
      // A person's name follows the parts it is made from when one changes, unless a name to show is given.
      const parts = ['firstName', 'lastName', 'nickname'] as const;
      if ((i.kind ?? c.kind) === 'person' && !i.displayName && parts.some((k) => i[k] !== undefined && i[k] !== c[k])) {
        const made = personName({ ...c, ...set });
        if (!made) throw invalid('Give a first or last name.');
        if (made !== c.displayName) set.displayName = made;
      }
      if (Object.keys(set).length) await db().updateTable('contacts').set(set).where('id', '=', cid).execute();
      if (set.displayName) {
        await renameFolder({ type: 'contact', id: cid });
        await renameProviders(cid, set.displayName);
      }
      await setReach(ctx, cid, { phone, email, website, booking });
    },
  }),
  'contacts.delete': action({
    summary: 'Delete a contact. Their tasks stay. A doctor on anyone’s health records can’t be deleted',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, files }),
    ownOnly: async (_ctx, i) => isPrivate(i.id),
    consent: dropsFiles('contact'),
    run: async (ctx, i) => {
      // Before the contact is held, as a file being added for them does.
      await lockFolders();
      await changeable(ctx, i.id);
      await holdContacts([i.id], 'change');
      // The answer says no more than that Health needs them: whose doctor they are may be hidden from the caller.
      if (await providersInUse(await providersOf(i.id)))
        throw ctx.access.health === 'none'
          ? conflict('This contact is in use, so they can’t be deleted. Archive the contact instead.')
          : conflict(
              'This doctor is on someone’s doctors or health records, so they can’t be deleted. Take them off there first, or archive the contact.',
              'DOCTOR_IN_USE',
            );
      await retireProviders(i.id);
      await settleFiles(ctx, { type: 'contact', id: i.id }, i.files);
      for (const t of ['taskContacts', 'projectContacts', 'tripContacts'] as const)
        await db().deleteFrom(t).where('contactId', '=', i.id).execute();
      await db().updateTable('contacts').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'contacts.merge': action({
    summary:
      'Merge a duplicate into the contact to keep. Everything on the duplicate moves over, and the duplicate stays as merged',
    area: null,
    // The duplicate's repeated details and dates are dropped, and there is no undoing it: it asks like a delete does.
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ keepId: id, mergeId: id.describe('The duplicate. It is marked merged, never deleted.') }),
    ownOnly: async (_ctx, i) => (await isPrivate(i.keepId)) && (await isPrivate(i.mergeId)),
    // A private duplicate's details become as visible as the contact kept.
    consent: async (ctx, i) => {
      const keep = await changeable(ctx, i.keepId),
        loser = await changeable(ctx, i.mergeId);
      // Before anyone is asked to approve what would then be refused.
      canMerge(keep, loser);
      return loser.visibility === 'only_me' && keep.visibility !== 'only_me'
        ? asksToAdd(ctx, 'Shows everyone what is on the private duplicate, on the contact that is kept.')
        : null;
    },
    run: async (ctx, i) => {
      await Promise.all([changeable(ctx, i.keepId), changeable(ctx, i.mergeId)]);
      await holdContacts([i.keepId, i.mergeId], 'change');
      const keep = await changeable(ctx, i.keepId),
        loser = await changeable(ctx, i.mergeId);
      canMerge(keep, loser);
      return mergeContacts(keep, loser);
    },
  }),
  'contacts.set_photo': action({
    summary: 'Set a contact’s photo, or take it away',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      imageBase64: z.base64().max(14_000_000).nullable().describe('A JPEG, PNG or WebP. null removes the photo.'),
    }),
    ownOnly: async (_ctx, i) => isPrivate(i.id),
    consent: async (_ctx, i) => {
      const { photoKey } = await visible.contact(i.id);
      return photoKey ? drops('Deletes the photo this contact has now.', [], [photoKey]) : null;
    },
    prepare: async (ctx, i) => {
      requireWriteScope(ctx, 'shared_contacts', 'private_contacts');
      return i.imageBase64 ? cutPhoto(ctx, Buffer.from(i.imageBase64, 'base64'), 'person') : null;
    },
    run: async (ctx, i, photo) => {
      const c = await changeable(ctx, i.id);
      const photoKey = photo && (await storePhoto(photo));
      await db().updateTable('contacts').set({ photoKey }).where('id', '=', c.id).execute();
      // The old photo goes only once nothing can bring its row back.
      const old = c.photoKey;
      if (old) afterCommit(() => discard(old));
    },
  }),

  // ── Ways to reach ──
  'contacts.add_method': action({
    summary: 'Add a phone, email, website, social profile or messaging handle to a contact',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      contactId: id,
      ...z.strictObject(methodFields).partial().required({ kind: true, value: true }).shape,
    }),
    ownOnly: async (_ctx, i) => isPrivate(i.contactId),
    run: async (ctx, { contactId, ...i }) => {
      await changeable(ctx, contactId);
      return addMethod(contactId, i);
    },
  }),
  'contacts.update_method': action({
    summary: 'Change a way to reach a contact',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(methodFields).partial().shape }),
    ownOnly: async (_ctx, i) => (await parentOf('contactMethods', i.id, 'method')).visibility === 'only_me',
    run: async (ctx, { id: mid, ...i }) => {
      const c = await parentOf('contactMethods', mid, 'method');
      mayChange(ctx, c);
      const was = await db()
        .selectFrom('contactMethods')
        .select(['kind', 'value'])
        .where('id', '=', mid)
        .executeTakeFirstOrThrow();
      const kind = i.kind ?? (was.kind as (typeof METHOD_KINDS)[number]);
      if (i.isPrimary) await clearPrimary(c.id, kind, mid);
      const set = given(i);
      if (i.kind || i.value) {
        // An older website that isn't a whole address stays as it is until it is changed.
        const sent = i.value ?? was.value;
        const value = kind === was.kind && sent === was.value ? sent : methodValue(kind, sent);
        Object.assign(set, { value, valueNormalized: normalizeMethod(kind, value) });
      }
      if (Object.keys(set).length) await db().updateTable('contactMethods').set(set).where('id', '=', mid).execute();
    },
  }),
  'contacts.remove_method': action({
    summary: 'Remove a way to reach a contact',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: async (_ctx, i) => (await parentOf('contactMethods', i.id, 'method')).visibility === 'only_me',
    run: async (ctx, i) => {
      mayChange(ctx, await parentOf('contactMethods', i.id, 'method'));
      await db().deleteFrom('contactMethods').where('id', '=', i.id).execute();
    },
  }),

  // ── Addresses ──
  'contacts.add_address': action({
    summary: 'Add a postal address to a contact, or a mailing address to a household. Give exactly one of the two',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({
        contactId: id.optional(),
        contactHouseholdId: id.optional(),
        ...z.strictObject(addressFields).partial().shape,
      })
      .refine((i) => !!i.contactId !== !!i.contactHouseholdId, {
        message: 'Give a contact or a household, not both.',
      }),
    ownOnly: async (_ctx, i) => isPrivate(i.contactId),
    run: async (ctx, { contactId, contactHouseholdId, ...i }) => {
      if (contactId) await changeable(ctx, contactId);
      else {
        keepsLists(ctx);
        await assertHousehold(contactHouseholdId);
      }
      const values = addressValues(i);
      const target = contactId ? { contactId } : { contactHouseholdId: contactHouseholdId! };
      if (values.isPrimary) await clearPrimaryAddress(target);
      return db()
        .insertInto('contactAddresses')
        .values({ ...values, ...target })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_address': action({
    summary: 'Change an address',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(addressFields).partial().shape }),
    ownOnly: async (_ctx, i) => ownAddress(i.id),
    run: async (ctx, { id: aid, ...i }) => {
      const a = await changeableAddress(ctx, aid);
      const merged = { ...a, ...given(i) };
      const values = addressValues({
        ...merged,
        // Parts changed without a new formatted address get one made from them.
        formatted:
          i.formatted ?? (Object.keys(i).some((k) => k !== 'formatted' && k in addressFields) ? '' : a.formatted),
      });
      if (i.isPrimary)
        await clearPrimaryAddress(
          a.contactId ? { contactId: a.contactId } : { contactHouseholdId: a.contactHouseholdId! },
          aid,
        );
      await db().updateTable('contactAddresses').set(values).where('id', '=', aid).execute();
    },
  }),
  'contacts.remove_address': action({
    summary: 'Remove an address',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: async (_ctx, i) => ownAddress(i.id),
    run: async (ctx, i) => {
      await changeableAddress(ctx, i.id);
      await db().deleteFrom('contactAddresses').where('id', '=', i.id).execute();
    },
  }),

  // ── Jobs ──
  'contacts.add_job': action({
    summary:
      'Record a role a person held at an organization. A promotion ends one job and starts another, so history stays',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      contactId: id,
      ...z.strictObject(jobFields).partial().required({ organizationId: true }).shape,
    }),
    ownOnly: async (_ctx, i) => isPrivate(i.contactId, i.organizationId),
    run: async (ctx, { contactId, ...i }) => {
      await changeable(ctx, contactId);
      await assertEmployer(contactId, i.organizationId);
      const values = given(i);
      if (values.endedOn && values.isCurrent === undefined) values.isCurrent = false;
      return db()
        .insertInto('contactEmployment')
        .values({ ...values, contactId, organizationId: i.organizationId })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_job': action({
    summary: 'Change a job, or end it with endedOn and isCurrent false',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(jobFields).partial().shape }),
    ownOnly: (_ctx, i) => isPrivateJob(i.id),
    // The household sees a job only where it sees both.
    consent: async (ctx, i) => {
      if (!i.organizationId) return null;
      const was = await isPrivateJob(i.id),
        { contactId } = await job(i.id),
        now = await isPrivate(contactId, i.organizationId);
      return asksOnMove(ctx, was, now, {
        hides: 'Hides this job from everyone else: the organization it moves to is private.',
        shows: 'Shows everyone this job. The organization it is at now is private.',
      });
    },
    run: async (ctx, { id: jid, ...i }) => {
      const c = await parentOf('contactEmployment', jid, 'job');
      mayChange(ctx, c);
      if (i.organizationId) await assertEmployer(c.id, i.organizationId);
      const set: Partial<typeof i> & { isMainPractice?: boolean } = given(i);
      if (set.endedOn && set.isCurrent === undefined) set.isCurrent = false;
      if (set.isCurrent === false) set.isMainPractice = false;
      if (Object.keys(set).length) await db().updateTable('contactEmployment').set(set).where('id', '=', jid).execute();
    },
  }),
  'contacts.remove_job': action({
    summary: 'Remove a job that was recorded by mistake. To end one, use contacts.update_job',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: (_ctx, i) => isPrivateJob(i.id),
    run: async (ctx, i) => {
      mayChange(ctx, await parentOf('contactEmployment', i.id, 'job'));
      await db().deleteFrom('contactEmployment').where('id', '=', i.id).execute();
    },
  }),

  // ── Notes log ──
  'contacts.add_note': action({
    summary: 'Add a dated note to a contact’s log: a conversation, a gift idea, a follow-up',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      contactId: id,
      ...z.strictObject(noteFields).partial().required({ body: true }).shape,
    }),
    ownOnly: async (_ctx, i) => isPrivate(i.contactId),
    run: async (ctx, { contactId, ...i }) => {
      await changeable(ctx, contactId);
      return db()
        .insertInto('contactNotes')
        .values({ ...given(i), contactId, body: i.body, notedOn: i.notedOn ?? (await today()) })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_note': action({
    summary: 'Change a note, or close a follow-up',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(noteFields).partial().shape }),
    ownOnly: async (_ctx, i) => (await parentOf('contactNotes', i.id, 'note')).visibility === 'only_me',
    run: async (ctx, { id: nid, ...i }) => {
      mayChange(ctx, await parentOf('contactNotes', nid, 'note'));
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('contactNotes').set(set).where('id', '=', nid).execute();
    },
  }),
  'contacts.remove_note': action({
    summary: 'Remove a note',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: async (_ctx, i) => (await parentOf('contactNotes', i.id, 'note')).visibility === 'only_me',
    run: async (ctx, i) => {
      mayChange(ctx, await parentOf('contactNotes', i.id, 'note'));
      await db().deleteFrom('contactNotes').where('id', '=', i.id).execute();
    },
  }),

  // ── Documents ──
  'contacts.attach_document': action({
    summary: 'Attach a file from Documents to a contact, such as a business card, or record where one was found',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z
      .strictObject({
        contactId: id,
        ...z.strictObject(documentFields).partial().required({ kind: true }).shape,
      })
      .refine((i) => !!i.documentId || !!i.sourceUrl, { message: 'Give a document or a source URL.' }),
    ownOnly: async (_ctx, i) => isPrivatePair(i.contactId, i.documentId),
    run: async (ctx, { contactId, ...i }) => {
      await changeable(ctx, contactId);
      await assertDocument(i.documentId);
      return db()
        .insertInto('contactDocuments')
        .values({ ...given(i), contactId, kind: i.kind })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_document': action({
    summary: 'Change what an attached document is called or what kind it is',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(documentFields).partial().shape }),
    ownOnly: (_ctx, i) => isPrivateAttachment(i.id),
    consent: async (ctx, i) => {
      const { contactId, documentId } = await attachment(i.id);
      if (i.documentId === undefined || i.documentId === documentId) return null;
      const was = await isPrivatePair(contactId, documentId),
        now = await isPrivatePair(contactId, i.documentId);
      return asksAll(
        // As taking it off is a delete.
        documentId ? drops('Takes the file that is attached now off this contact.', [documentId]) : null,
        asksOnMove(ctx, was, now, {
          hides: 'Hides this from everyone else: the file it gets is private.',
          shows: 'Shows this to everyone who sees the contact. The file it has now is private.',
        }),
      );
    },
    run: async (ctx, { id: did, ...i }) => {
      mayChange(ctx, await parentOf('contactDocuments', did, 'document'));
      await assertDocument(i.documentId);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('contactDocuments').set(set).where('id', '=', did).execute();
    },
  }),
  'contacts.detach_document': action({
    summary: 'Take a document off a contact. The file stays in Documents',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: (_ctx, i) => isPrivateAttachment(i.id),
    run: async (ctx, i) => {
      mayChange(ctx, await parentOf('contactDocuments', i.id, 'document'));
      await db().deleteFrom('contactDocuments').where('id', '=', i.id).execute();
    },
  }),

  // ── Relationships ──
  'contacts.relate': action({
    summary:
      'Record how two contacts are related, read "<fromContactId> is the <type> <toContactId>". Store it once: the other direction is derived',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      fromContactId: id,
      toContactId: id,
      ...z.strictObject(relationshipFields).partial().required({ typeId: true }).shape,
    }),
    ownOnly: async (_ctx, i) => isPrivate(i.fromContactId, i.toContactId),
    run: async (ctx, { fromContactId, toContactId, ...i }) => {
      if (fromContactId === toContactId) throw invalid('A contact can’t be related to themselves.');
      await changeable(ctx, fromContactId);
      await visible.contact(toContactId);
      const type = await db()
        .selectFrom('contactRelationshipTypes')
        .select(['id', 'key', 'inverseKey'])
        .where('id', '=', i.typeId)
        .executeTakeFirst();
      if (!type) throw notFound('relationship type');
      // The same fact stated from the other end is already there.
      const reverse = await db()
        .selectFrom('contactRelationships as r')
        .innerJoin('contactRelationshipTypes as t', 't.id', 'r.typeId')
        .select('r.id')
        .where('r.fromContactId', '=', toContactId)
        .where('r.toContactId', '=', fromContactId)
        .where('t.key', '=', type.inverseKey)
        .executeTakeFirst();
      if (reverse) throw conflict('That relationship is already recorded from the other contact.');
      return db()
        .insertInto('contactRelationships')
        .values({ ...given(i), fromContactId, toContactId, typeId: i.typeId })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_relationship': action({
    summary: 'Change a relationship’s kind, dates or notes',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(relationshipFields).partial().shape }),
    ownOnly: (_ctx, i) => isPrivateRelationship(i.id),
    run: async (ctx, { id: rid, ...i }) => {
      mayChange(ctx, await relationshipParent(rid));
      const set = given(i);
      if (Object.keys(set).length)
        await db().updateTable('contactRelationships').set(set).where('id', '=', rid).execute();
    },
  }),
  'contacts.unrelate': action({
    summary: 'Remove a relationship',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: (_ctx, i) => isPrivateRelationship(i.id),
    run: async (ctx, i) => {
      mayChange(ctx, await relationshipParent(i.id));
      await db().deleteFrom('contactRelationships').where('id', '=', i.id).execute();
    },
  }),

  // ── The household's lists ──
  'contacts.list_households': action({
    summary: 'List households: groups of contacts who share an address and get one card, with members and address',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      anyContacts(ctx);
      const households = await db()
        .selectFrom('contactHouseholds')
        .selectAll()
        .orderBy(sql`coalesce(sort_name, name)`)
        .execute();
      const members = await db()
        .selectFrom('contacts')
        .select(['id', 'displayName', 'contactHouseholdId'])
        .where('contactHouseholdId', 'is not', null)
        .where('deletedAt', 'is', null)
        .where('status', '=', 'active')
        .orderBy('displayName')
        .execute();
      const addresses = await db()
        .selectFrom('contactAddresses')
        .select(['contactHouseholdId', 'formatted', 'isMailing', 'isPrimary'])
        .where('contactHouseholdId', 'is not', null)
        .orderBy('isMailing', 'desc')
        .orderBy('isPrimary', 'desc')
        .execute();
      return households.map((h) => ({
        ...h,
        members: members
          .filter((m) => m.contactHouseholdId === h.id)
          .map(({ id, displayName }) => ({ id, displayName })),
        mailingAddress: addresses.find((a) => a.contactHouseholdId === h.id)?.formatted ?? null,
      }));
    },
  }),
  'contacts.save_household': action({
    summary: 'Add a household of contacts, or change one',
    area: 'shared_contacts',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id: id.optional().describe('Leave out to add one.'),
      name: name().optional().describe('"The Ruiz family". Needed to add one.'),
      key: slug(80).optional().describe('Made from the name when left out. Never changes.'),
      sortName: optionalText(120).optional(),
      cardList: z.boolean().optional().describe('Gets a holiday card.'),
      notes: text().optional(),
    }),
    run: async (ctx, { id: hid, key, ...i }) => {
      keepsLists(ctx);
      if (hid) {
        await assertHousehold(hid);
        const set = given(i);
        if (Object.keys(set).length)
          await db().updateTable('contactHouseholds').set(set).where('id', '=', hid).execute();
        return { id: hid };
      }
      if (!i.name) throw invalid('Give the household a name.');
      return db()
        .insertInto('contactHouseholds')
        .values({ ...given(i), name: i.name, key: key ?? slugify(i.name) })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.delete_household': action({
    summary: 'Delete a household. Its members stay, without one, and its address goes',
    area: 'shared_contacts',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      keepsLists(ctx);
      await assertHousehold(i.id);
      await db().deleteFrom('contactHouseholds').where('id', '=', i.id).execute();
    },
  }),
  'contacts.list_tags': action({
    summary: 'List the contact tags, with how many contacts each is on',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      anyContacts(ctx);
      return db()
        .selectFrom('contactTags as t')
        .selectAll('t')
        .select((eb) =>
          eb
            .selectFrom('contacts as c')
            .select(eb.fn.countAll<number>().as('n'))
            .where(sql<boolean>`t.key = any(c.tags)`)
            .where('c.deletedAt', 'is', null)
            .where('c.status', '=', 'active')
            .as('contactCount'),
        )
        .orderBy('t.sortOrder')
        .orderBy('t.label')
        .execute();
    },
  }),
  'contacts.save_tag': action({
    summary: 'Add a contact tag, or change one. Its key never changes',
    area: 'shared_contacts',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      key: slug(40).describe('Such as home-services.'),
      label: name(40).optional().describe('Needed to add one.'),
      description: text(500).optional(),
      color: z
        .enum(['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink'])
        .nullable()
        .optional(),
      sortOrder: z.number().int().min(0).max(100_000).nullable().optional(),
    }),
    run: async (ctx, { key, ...i }) => {
      keepsLists(ctx);
      const set = given(i);
      const changed = await db()
        .updateTable('contactTags')
        .set(Object.keys(set).length ? set : { key })
        .where('key', '=', key)
        .returning('id')
        .executeTakeFirst();
      if (changed) return changed;
      if (!i.label) throw invalid('Give the tag a label.');
      return db()
        .insertInto('contactTags')
        .values({ ...set, key, label: i.label })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.delete_tag': action({
    summary: 'Delete a contact tag and take it off every contact',
    area: 'shared_contacts',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ key: slug(40) }),
    run: async (ctx, i) => {
      keepsLists(ctx);
      const gone = await db().deleteFrom('contactTags').where('key', '=', i.key).returning('id').executeTakeFirst();
      if (!gone) throw notFound('tag');
      // On private contacts too, which this person may not see: a tag that no longer exists means nothing anywhere.
      await elevate('system', () =>
        db()
          .updateTable('contacts')
          .set({ tags: sql`array_remove(tags, ${i.key})` })
          .where(sql<boolean>`${i.key} = any(tags)`)
          .execute(),
      );
    },
  }),
  'contacts.list_relationship_types': action({
    summary: 'List the kinds of relationship, each with its inverse',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      anyContacts(ctx);
      return db()
        .selectFrom('contactRelationshipTypes')
        .selectAll()
        .orderBy(sql`sort_order nulls last`)
        .orderBy('label')
        .execute();
    },
  }),
  'contacts.save_relationship_type': action({
    summary:
      'Add a kind of relationship, or change one. Give its inverse too: "mentor-of" reads back as "mentee-of". A symmetric kind is its own inverse',
    area: 'shared_contacts',
    need: 'all',
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      key: slug(40),
      label: name(60).optional().describe('Needed to add one. Read "<from> is the <label> <to>": "Mentor of".'),
      inverseKey: slug(40).optional().describe('Needed to add one. The same as key for a symmetric kind.'),
      category: z.enum(['family', 'household', 'professional', 'social', 'service']).nullable().optional(),
      description: text(500).optional(),
      sortOrder: z.number().int().min(0).max(100_000).nullable().optional(),
    }),
    run: async (ctx, { key, ...i }) => {
      keepsLists(ctx);
      const set = { ...given(i), ...(i.inverseKey ? { isSymmetric: i.inverseKey === key } : {}) };
      const changed = await db()
        .updateTable('contactRelationshipTypes')
        .set(Object.keys(set).length ? set : { key })
        .where('key', '=', key)
        .returning('id')
        .executeTakeFirst();
      if (changed) return changed;
      if (!i.label || !i.inverseKey) throw invalid('Give the kind a label and an inverse key.');
      return db()
        .insertInto('contactRelationshipTypes')
        .values({ ...set, key, label: i.label, inverseKey: i.inverseKey, isSymmetric: i.inverseKey === key })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.delete_relationship_type': action({
    summary: 'Delete a kind of relationship, and every relationship of that kind',
    area: 'shared_contacts',
    need: 'all',
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ key: slug(40) }),
    run: async (ctx, i) => {
      keepsLists(ctx);
      const gone = await db()
        .deleteFrom('contactRelationshipTypes')
        .where('key', '=', i.key)
        .returning('id')
        .executeTakeFirst();
      if (!gone) throw notFound('relationship type');
    },
  }),

  // ── Important dates ──
  'contacts.add_date': action({
    summary: 'Add a birthday, anniversary or other date to a contact',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      contactId: id,
      ...z.strictObject(dateFields).partial().required({ kind: true, month: true, day: true }).shape,
    }),
    ownOnly: async (_ctx, i) => isPrivate(i.contactId),
    run: async (ctx, i) => {
      const c = await changeable(ctx, i.contactId);
      await assertMembers([...(i.remindMemberIds ?? []), i.taskAssigneeId]);
      if (
        ONE_ONLY.has(i.kind) &&
        (await db()
          .selectFrom('contactDates')
          .select('id')
          .where('contactId', '=', c.id)
          .where('kind', '=', i.kind)
          .executeTakeFirst())
      )
        throw conflict(`This contact already has ${i.kind === 'anniversary' ? 'an' : 'a'} ${i.kind} date.`);
      // On by default for family and friends.
      const dayOfNudge = i.dayOfNudge ?? c.tags.some((t) => t === 'family' || t === 'friends');
      return db()
        .insertInto('contactDates')
        .values({ ...given(i), contactId: c.id, kind: i.kind, month: i.month, day: i.day, dayOfNudge })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'contacts.update_date': action({
    summary: 'Change a contact’s date and its reminders',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(dateFields).partial().shape }),
    ownOnly: ofPrivate,
    run: async (ctx, { id: dateId, ...i }) => {
      mayChange(ctx, await ofDate(dateId));
      await assertMembers([...(i.remindMemberIds ?? []), i.taskAssigneeId]);
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('contactDates').set(set).where('id', '=', dateId).execute();
    },
  }),
  'contacts.remove_date': action({
    summary: 'Remove a date from a contact',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: byId,
    ownOnly: ofPrivate,
    run: async (ctx, i) => {
      mayChange(ctx, await ofDate(i.id));
      await db().deleteFrom('contactDates').where('id', '=', i.id).execute();
    },
  }),
  'dates.upcoming': action({
    summary:
      'The important dates coming up. needsDraft: only those with a nudge on the day and no message drafted for this year yet',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({
      days: z.number().int().min(1).max(366).default(60),
      needsDraft: z.boolean().default(false),
    }),
    run: async (ctx, i) => {
      anyContacts(ctx);
      const dates = await upcomingDates(i.days);
      if (!i.needsDraft) return dates;
      // Only what this caller may draft. Past a year out the next occurrence is next year's, which isn't drafted yet.
      const may = (d: { visibility: string }) => {
        try {
          mayChange(ctx, d);
          return true;
        } catch {
          return false;
        }
      };
      return dates.filter((d) => d.dayOfNudge && d.draft === null && d.daysUntil <= 363 && may(d));
    },
  }),
  'dates.draft_message': action({
    summary: 'Draft this year’s message for a date. A person sends it',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, message: text(1000).trim().min(1) }),
    ownOnly: ofPrivate,
    run: async (ctx, i) => {
      const d = await ofDate(i.id);
      mayChange(ctx, d);
      await db()
        .updateTable('contactDates')
        .set({
          draftMessage: i.message,
          draftYear: Number(nextOccurrence(d.month, d.day, addDays(await today(), -1)).slice(0, 4)),
          draftBy: ctx.agent?.name ?? ctx.memberName,
        })
        .where('id', '=', d.id)
        .execute();
    },
  }),
  'dates.mark_wished': action({
    summary: 'Record that someone was wished for a date',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({
      id,
      how: z.enum(['text', 'call', 'other']).default('other'),
      year: z.number().int().min(1900).max(2200).optional(),
    }),
    ownOnly: () => true,
    run: async (ctx, i) => {
      const d = await ofDate(i.id);
      mayChange(ctx, d);
      // Yesterday's date counts as this year's: the belated card asks about it.
      const year = i.year ?? Number(nextOccurrence(d.month, d.day, addDays(await today(), -1)).slice(0, 4));
      await db()
        .insertInto('dateWishes')
        .values({ contactDateId: d.id, year, how: i.how })
        .onConflict((oc) => oc.columns(['contactDateId', 'year']).doNothing())
        .execute();
    },
  }),
};

// ── Helpers for the actions above ────────────────────────────────────────────────────

type Loose<T> = { [K in keyof T]?: T[K] | undefined };
type MethodInput = Loose<z.output<z.ZodObject<typeof methodFields>>> & {
  kind: (typeof METHOD_KINDS)[number];
  value: string;
};
async function clearPrimary(contactId: string, kind: string, except?: string) {
  await db()
    .updateTable('contactMethods')
    .set({ isPrimary: false })
    .where('contactId', '=', contactId)
    .where('kind', '=', kind)
    .where('isPrimary', '=', true)
    .$if(!!except, (q) => q.where('id', '!=', except!))
    .execute();
}
/**
 * The main phone, email, website and booking link, as the contact form sends them. A new value takes the place of the
 * first choice there was, unless they already have it as another; none takes the first choice away.
 */
async function setReach(ctx: Ctx, contactId: string, reach: Loose<Record<keyof typeof REACH, string | null>>) {
  for (const [field, kind] of Object.entries(REACH) as [keyof typeof REACH, (typeof METHOD_KINDS)[number]][]) {
    if (reach[field] === undefined) continue;
    const had = await db()
      .selectFrom('contactMethods')
      .select(['id', 'value', 'valueNormalized'])
      .where('contactId', '=', contactId)
      .where('kind', '=', kind)
      .orderBy('isPrimary', 'desc')
      .orderBy(sql`sort_order nulls last`)
      .orderBy('createdAt')
      .execute();
    const first = had[0];
    if (!reach[field]) {
      if (!first) continue;
      // An agent's deletes wait for its person, and this one would not.
      if (ctx.agent) throw forbidden('An agent takes this off a contact with contacts.remove_method.');
      await db().deleteFrom('contactMethods').where('id', '=', first.id).execute();
      continue;
    }
    if (reach[field] === first?.value) continue;
    const value = methodValue(kind, reach[field]),
      valueNormalized = normalizeMethod(kind, value);
    const same = had.find((m) => m.valueNormalized === valueNormalized) ?? first;
    if (!same) {
      await addMethod(contactId, { kind, value, isPrimary: true });
      continue;
    }
    await clearPrimary(contactId, kind, same.id);
    await db()
      .updateTable('contactMethods')
      .set({ value, valueNormalized, isPrimary: true })
      .where('id', '=', same.id)
      .execute();
  }
}
async function addMethod(contactId: string, { value: given_, ...m }: MethodInput) {
  const value = methodValue(m.kind, given_);
  const valueNormalized = normalizeMethod(m.kind, value);
  if (
    await db()
      .selectFrom('contactMethods')
      .select('id')
      .where('contactId', '=', contactId)
      .where('kind', '=', m.kind)
      .where('valueNormalized', '=', valueNormalized)
      .executeTakeFirst()
  )
    throw conflict(`This contact already has ${value}.`);
  if (m.isPrimary) await clearPrimary(contactId, m.kind);
  return db()
    .insertInto('contactMethods')
    .values({ ...given(m), contactId, kind: m.kind, value, valueNormalized })
    .returning('id')
    .executeTakeFirstOrThrow();
}

type AddressInput = Loose<z.output<z.ZodObject<typeof addressFields>>>;
function addressValues(i: AddressInput) {
  const country = normalizeCountry(i.country);
  const region = i.region === undefined ? undefined : normalizeRegion(i.region, country);
  const parts = {
    ...given(i),
    ...(country !== undefined ? { country } : {}),
    ...(region !== undefined ? { region } : {}),
  };
  return { ...parts, formatted: i.formatted?.trim() || formatAddress(parts) };
}
type AddressTarget = { contactId: string } | { contactHouseholdId: string };
async function clearPrimaryAddress(target: AddressTarget, except?: string) {
  await db()
    .updateTable('contactAddresses')
    .set({ isPrimary: false })
    .$if('contactId' in target, (q) => q.where('contactId', '=', (target as { contactId: string }).contactId))
    .$if('contactHouseholdId' in target, (q) =>
      q.where('contactHouseholdId', '=', (target as { contactHouseholdId: string }).contactHouseholdId),
    )
    .$if(!!except, (q) => q.where('id', '!=', except!))
    .execute();
}
const addressRow = async (aid: string) =>
  (await db().selectFrom('contactAddresses').selectAll().where('id', '=', aid).executeTakeFirst()) ??
  (() => {
    throw notFound('address');
  })();
async function ownAddress(aid: string) {
  return isPrivate((await addressRow(aid)).contactId);
}
async function changeableAddress(ctx: Ctx, aid: string) {
  const a = await addressRow(aid);
  if (a.contactId) await changeable(ctx, a.contactId);
  else keepsLists(ctx);
  return a;
}

async function assertEmployer(contactId: string, organizationId: string) {
  if (contactId === organizationId) throw invalid('A contact can’t work for themselves.');
  const org = await visible.contact(organizationId);
  if (org.kind !== 'organization') throw invalid('An employer must be a contact whose kind is organization.');
}
async function assertDocument(documentId: string | null | undefined) {
  if (documentId) await getDocument(documentId);
}
async function relationshipParent(rid: string) {
  return visible.contact((await relationship(rid)).fromContactId);
}

/**
 * Everything on the duplicate moves to the contact kept, and the duplicate is marked merged, never deleted, so its
 * key stays taken and the merge can be traced. Rows the person can't see move too (another person's private
 * relationship to the duplicate, a job at a private organization), in elevate: their access to both contacts was checked.
 */
async function mergeContacts(keep: Contact, loser: Contact) {
  const from = loser.id,
    to = keep.id;
  await elevate('system', async () => {
    const q = db();
    // A way to reach both already have would break the unique index, so it goes first. The kept contact's primary wins.
    await sql`delete from contact_methods l using contact_methods k
      where l.contact_id = ${from} and k.contact_id = ${to} and k.kind = l.kind and k.value_normalized = l.value_normalized`.execute(
      q,
    );
    await sql`update contact_methods l set is_primary = false where l.contact_id = ${from} and l.is_primary
      and exists (select 1 from contact_methods k where k.contact_id = ${to} and k.kind = l.kind and k.is_primary)`.execute(
      q,
    );
    await q.updateTable('contactMethods').set({ contactId: to }).where('contactId', '=', from).execute();
    await sql`update contact_addresses set is_primary = false where contact_id = ${from}
      and exists (select 1 from contact_addresses k where k.contact_id = ${to} and k.is_primary)`.execute(q);
    await q.updateTable('contactAddresses').set({ contactId: to }).where('contactId', '=', from).execute();
    await q.updateTable('contactNotes').set({ contactId: to }).where('contactId', '=', from).execute();
    // A job at the other contact itself would make someone their own employer.
    await q
      .deleteFrom('contactEmployment')
      .where((eb) =>
        eb.or([
          eb.and([eb('contactId', '=', from), eb('organizationId', '=', to)]),
          eb.and([eb('contactId', '=', to), eb('organizationId', '=', from)]),
        ]),
      )
      .execute();
    // The practice chosen for the contact that is kept stays theirs.
    await q
      .updateTable('contactEmployment')
      .set({ isMainPractice: false })
      .where('contactId', '=', from)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('contactEmployment as k')
            .select('k.id')
            .where('k.contactId', '=', to)
            .where('k.isMainPractice', '=', true),
        ),
      )
      .execute();
    await q.updateTable('contactEmployment').set({ contactId: to }).where('contactId', '=', from).execute();
    await q.updateTable('contactEmployment').set({ organizationId: to }).where('organizationId', '=', from).execute();
    await sql`delete from contact_documents l using contact_documents k
      where l.contact_id = ${from} and k.contact_id = ${to} and k.document_id = l.document_id`.execute(q);
    await q.updateTable('contactDocuments').set({ contactId: to }).where('contactId', '=', from).execute();
    // A one-of-a-kind date both have stays as the kept contact's.
    await sql`delete from contact_dates l using contact_dates k where l.contact_id = ${from} and k.contact_id = ${to}
      and k.kind = l.kind and l.kind in ('birthday', 'anniversary', 'death')`.execute(q);
    await q.updateTable('contactDates').set({ contactId: to }).where('contactId', '=', from).execute();
    await q.updateTable('autoServices').set({ contactId: to }).where('contactId', '=', from).execute();
    // Relationships: none between the two, none twice.
    await q
      .deleteFrom('contactRelationships')
      .where((eb) =>
        eb.or([
          eb.and([eb('fromContactId', '=', from), eb('toContactId', '=', to)]),
          eb.and([eb('fromContactId', '=', to), eb('toContactId', '=', from)]),
        ]),
      )
      .execute();
    await sql`delete from contact_relationships l using contact_relationships k
      where l.from_contact_id = ${from} and k.from_contact_id = ${to} and k.to_contact_id = l.to_contact_id and k.type_id = l.type_id`.execute(
      q,
    );
    await sql`delete from contact_relationships l using contact_relationships k
      where l.to_contact_id = ${from} and k.to_contact_id = ${to} and k.from_contact_id = l.from_contact_id and k.type_id = l.type_id`.execute(
      q,
    );
    await q.updateTable('contactRelationships').set({ fromContactId: to }).where('fromContactId', '=', from).execute();
    await q.updateTable('contactRelationships').set({ toContactId: to }).where('toContactId', '=', from).execute();
    // Links from tasks, projects and trips, and warranty claims.
    for (const [table, owner] of [
      ['task_contacts', 'task_id'],
      ['project_contacts', 'project_id'],
      ['trip_contacts', 'trip_id'],
    ] as const) {
      await sql`insert into ${sql.table(table)} (household_id, ${sql.ref(owner)}, contact_id)
        select household_id, ${sql.ref(owner)}, ${to}::uuid from ${sql.table(table)} where contact_id = ${from}
        on conflict do nothing`.execute(q);
      await sql`delete from ${sql.table(table)} where contact_id = ${from}`.execute(q);
    }
    await q.updateTable('warranties').set({ claimContactId: to }).where('claimContactId', '=', from).execute();
    // Contacts merged into the duplicate before now point straight at the one kept: no chains.
    await q.updateTable('contacts').set({ mergedIntoId: to }).where('mergedIntoId', '=', from).execute();
  });
  await mergeProviders(from, keep);
  // The duplicate gives up its family member, and the kept contact takes what it lacked.
  await db()
    .updateTable('contacts')
    .set({ status: 'merged', mergedIntoId: to, memberId: null, isFavorite: false })
    .where('id', '=', from)
    .execute();
  await db()
    .updateTable('contacts')
    .set({
      tags: [...new Set([...keep.tags, ...loser.tags])].slice(0, 20),
      notes: [keep.notes, loser.notes].filter((n) => n.trim()).join('\n\n'),
      isFavorite: keep.isFavorite || loser.isFavorite,
      contactHouseholdId: keep.contactHouseholdId ?? loser.contactHouseholdId,
      memberId: keep.memberId ?? loser.memberId,
      firstName: keep.firstName ?? loser.firstName,
      middleName: keep.middleName ?? loser.middleName,
      lastName: keep.lastName ?? loser.lastName,
      prefix: keep.prefix ?? loser.prefix,
      suffix: keep.suffix ?? loser.suffix,
      nickname: keep.nickname ?? loser.nickname,
    })
    .where('id', '=', to)
    .execute();
  return { id: to };
}

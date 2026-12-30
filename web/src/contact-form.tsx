import type { ActionInput, ActionOutput } from '@lp/server/api';
import { CARE_ROLES, PROVIDER_KINDS } from '@lp/shared';
import { useRef, useState } from 'react';
import { useAct, useAction, useMe } from './lib/api.ts';
import { NEW, contactChoice, findContacts } from './lib/choices.ts';
import { VISIBILITY, opts } from './lib/health.ts';
import { FormDialog, type FieldSpec, type Values } from './ui.tsx';

// The one form for a contact, wherever it is added or changed: Contacts, and the Doctors page, where it also holds what
// the doctor is to the person. A doctor, clinic or lab is a shared contact that Health keeps a little more about.

type Contact = ActionOutput<'contacts.get'>;
/** What someone's place on a care team can say, as the Doctors page and the contact page both list it. */
type Care = Pick<
  ActionOutput<'health.list_care_team'>[number],
  'id' | 'role' | 'isPrimary' | 'startedOn' | 'endedOn' | 'notes' | 'visibility'
>;

/** What a contact is in Health. A device is nobody's contact. */
export const TYPES: Record<string, string> = {
  physician: 'Doctor',
  clinic: PROVIDER_KINDS.clinic,
  performing_lab: PROVIDER_KINDS.performing_lab,
  program: PROVIDER_KINDS.program,
};
// The parts share one form, so what belongs to Health, the practice and the care team is named apart from the contact's own.
const HEALTH = 'health.',
  CARE = 'care.',
  PRACTICE = 'practice.';
const named = (prefix: string, v: object): Values =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [prefix + k, x]));
const part = (prefix: string, v: Values): Values =>
  Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, x]) => [k.slice(prefix.length), x]),
  );
/** What of `now` differs from what was there. Empty text and nothing are the same. */
const changed = (was: Values, now: Values): Values => {
  const said = (x: unknown) => JSON.stringify(x === '' || x === undefined ? null : x);
  return Object.fromEntries(Object.entries(now).filter(([k, v]) => said(v) !== said(was[k])));
};

const careFields = (edit: boolean, section?: string): FieldSpec[] => [
  { name: 'care.role', label: 'Role', type: 'select', half: true, options: opts(CARE_ROLES), section },
  { name: 'care.visibility', label: 'Who sees this', type: 'select', half: true, options: VISIBILITY },
  { name: 'care.startedOn', label: 'Since', type: 'date', half: true },
  ...(edit
    ? ([
        { name: 'care.endedOn', label: 'Until', type: 'date', half: true, help: 'A past day archives them.' },
      ] satisfies FieldSpec[])
    : []),
  { name: 'care.isPrimary', label: 'Their main one', type: 'check' },
  { name: 'care.notes', label: 'Notes on their care', type: 'textarea', max: 10_000 },
];
const NEW_CARE = { role: 'primary_care' };

/** Add or change whom a contact is a doctor to, from the contact's page. */
export function CareForm({
  contactId,
  name,
  people,
  entry,
  onClose,
}: {
  contactId: string;
  name: string;
  people: { id: string; name: string }[];
  entry?: (Care & { person: string }) | undefined;
  onClose: () => void;
}) {
  const act = useAct();
  return (
    <FormDialog
      title={entry ? `${name} for ${entry.person}` : `Whom ${name} looks after`}
      submit={entry ? 'Save' : 'Add'}
      onClose={onClose}
      initial={named(CARE, entry ?? NEW_CARE)}
      fields={[
        ...(entry
          ? []
          : ([
              {
                name: 'memberId',
                label: 'Who',
                type: 'select',
                required: true,
                options: people.map((p) => [p.id, p.name] as const),
              },
            ] satisfies FieldSpec[])),
        ...careFields(!!entry),
      ]}
      onSubmit={(v) =>
        act('health.save_care_team', {
          ...(entry ? { id: entry.id } : { memberId: v['memberId'], contactId }),
          ...part(CARE, v),
        } as ActionInput<'health.save_care_team'>)
      }
    />
  );
}

/**
 * Add or change a contact. With `care`, they are also that person's doctor: a new one starts as a Doctor, and can be
 * chosen from the contacts already there. An `entry` given without its contact is a practice's place on the team, which
 * goes to the doctor named here. With `practice`, they are a doctor who works there.
 */
export function ContactForm({
  contact: live,
  care,
  practice,
  onClose,
}: {
  contact?: Contact;
  care?: { memberId: string; entry?: Care };
  /** Where a new doctor works, and who works there already. */
  practice?: { id: string; name: string; doctors?: string[] } | undefined;
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    // As it was when the form opened: what was typed is set against that, not against what others changed since.
    [contact] = useState(live),
    { access, member } = useMe(),
    households = useAction('contacts.list_households', {}).data ?? [],
    // Adding a doctor picks from whoever is there: shared contacts not among the person's doctors yet, archived ones
    // too. Those in Health come first, then the medical ones.
    adding = (!!care || !!practice) && !contact,
    listing = adding && access.shared_contacts !== 'none',
    inHealth = useAction('contacts.list', { view: 'shared', doctors: true, limit: 200 }, listing).data?.contacts ?? [],
    medical = useAction('contacts.list', { view: 'shared', tag: 'medical', limit: 200 }, listing).data?.contacts ?? [],
    team = useAction('health.list_care_team', { memberId: care?.memberId ?? '' }, adding && !!care).data ?? [],
    // What an earlier try already made, so sending the form again after a problem never makes a second one.
    made = useRef<string>(undefined),
    placed = useRef<{ id: string | null; specialty: string }>(undefined);
  const provider = contact?.provider ?? null;
  // Only the person who added a contact can change who sees it, and a family member's card is always shared.
  const mine = !contact || contact.ownerId === member.id,
    canShare = access.shared_contacts === 'all' && (mine || contact?.visibility === 'everyone'),
    canHide =
      !care && access.private_contacts === 'own' && (mine || contact?.visibility === 'only_me') && !contact?.memberId;
  const canContact = contact
    ? contact.status !== 'merged' && (contact.visibility === 'only_me' || access.shared_contacts === 'all')
    : canShare || canHide;
  // Health keeps a provider for whoever has all of it, or added the provider.
  const canHealth =
    canShare &&
    (access.health === 'all' || (access.health === 'own' && (!provider || provider.createdBy === member.id)));
  // Anyone who may add to Health can say where a doctor works, whoever added the doctor.
  const canPractice = canShare && (access.health === 'all' || access.health === 'own'),
    practices =
      useAction('contacts.list', { view: 'shared', doctors: true, kind: 'organization', limit: 200 }, canPractice).data
        ?.contacts ?? [];
  const taken = new Set([...team.map((t) => t.contactId), ...(practice?.doctors ?? [])]);
  const likely = [...inHealth, ...medical.filter((c) => !c.providerKind)]
    .filter((c) => !taken.has(c.id) && (!practice || c.kind === 'person'))
    .map((c) => ({ ...contactChoice(c), group: 'Doctors and medical contacts' }));

  const typed = (v: Values) => canHealth && !!v['health.kind'];
  // A new doctor is a person, and a new clinic, lab or program an organization.
  const person = (v: Values) =>
    !contact && typed(v) ? v['health.kind'] === 'physician' : v['kind'] !== 'organization';
  const isDoctor = (v: Values) =>
    person(v) && (canHealth ? v['health.kind'] === 'physician' : provider?.kind === 'physician');
  const someoneNew = (v: Values) => !v['contactId'];
  const contactPart: FieldSpec[] = !canContact
    ? []
    : [
        ...(canHealth
          ? ([
              {
                name: 'health.kind',
                label: 'Type',
                type: 'select',
                options: [
                  ...(care || practice || (provider && access.health !== 'all')
                    ? []
                    : [['', 'Not a doctor, practice or lab'] as const]),
                  ...Object.entries(TYPES),
                ],
                help: 'Doctors, practices and labs are shared with the household.',
              },
            ] satisfies FieldSpec[])
          : []),
        {
          name: 'kind',
          label: 'This is',
          type: 'select',
          options: [
            ['person', 'A person'],
            ['organization', 'An organization'],
          ],
          when: (v) => !!contact || !typed(v),
        },
        ...(canPractice
          ? ([
              {
                name: 'practice.id',
                label: 'Practice',
                type: 'pick',
                half: true,
                max: 120,
                pick: {
                  none: 'None',
                  options: practices.map((c) => ({ ...contactChoice(c), group: 'Practices' })),
                  find: findContacts({ view: 'shared', kind: 'organization' }, (c) => ({
                    ...c,
                    group: 'Other organizations',
                  })),
                  current: contact?.practice?.name ?? practice?.name,
                  add: true,
                },
                help: 'Where they see patients. One that isn’t listed can be added.',
                when: isDoctor,
              },
              {
                name: 'practice.specialty',
                label: 'Specialty',
                half: true,
                max: 120,
                placeholder: 'Family medicine',
                when: (v) => isDoctor(v) && !!v['practice.id'],
              },
            ] satisfies FieldSpec[])
          : []),
        { name: 'displayName', label: 'Name', required: true, max: 120, when: (v) => !person(v) },
        { name: 'prefix', label: 'Prefix', max: 20, half: true, placeholder: 'Dr., Rev.', when: person },
        { name: 'firstName', label: 'First name', max: 80, half: true, when: person },
        { name: 'middleName', label: 'Middle name', max: 80, half: true, when: person },
        { name: 'lastName', label: 'Last name', max: 80, half: true, when: person },
        { name: 'suffix', label: 'Suffix', max: 20, half: true, placeholder: 'Jr., III', when: person },
        { name: 'nickname', label: 'Goes by', max: 80, half: true, when: person },
        { name: 'phone', label: 'Phone', type: 'tel', half: true, max: 500 },
        { name: 'email', label: 'Email', half: true, autoComplete: 'off', max: 500 },
        { name: 'website', label: 'Website', half: true, max: 500, placeholder: 'https://' },
        {
          name: 'booking',
          label: 'Booking link',
          half: true,
          max: 500,
          placeholder: 'https://',
          help: 'Where a visit is booked online.',
        },
        {
          name: 'contactHouseholdId',
          label: 'Household',
          type: 'select',
          half: true,
          help: households.length ? undefined : 'Add households from a contact’s Household part.',
          options: [['', 'None'], ...households.map((h) => [h.id, h.name] as const)],
          when: (v) => !typed(v) || !!contact?.contactHouseholdId,
        },
        {
          name: 'visibility',
          label: 'Who can see it',
          type: 'select',
          half: true,
          options: [
            ...(canShare ? [['everyone', 'Everyone in the household'] as const] : []),
            ...(canHide ? [['only_me', 'Only me'] as const] : []),
          ],
          when: (v) => !care && !practice && !provider && !typed(v),
        },
        ...(contact
          ? ([
              {
                name: 'status',
                label: 'Status',
                type: 'select',
                half: true,
                options: [
                  ['active', 'Active'],
                  ['archived', 'Archived: kept, but not listed'],
                ],
              },
            ] satisfies FieldSpec[])
          : []),
        { name: 'isFavorite', label: 'Favorite', type: 'check' },
        {
          name: 'notes',
          label: 'About them',
          type: 'textarea',
          help: 'What they are to you. Dated notes go in Notes.',
        },
        ...(canHealth
          ? ([
              {
                name: 'health.cliaNumber',
                label: 'CLIA number',
                max: 20,
                half: true,
                help: 'The lab’s number, as printed on its reports.',
                when: (v) => v['health.kind'] === 'performing_lab' || (typed(v) && !!provider?.cliaNumber),
              },
              {
                name: 'health.aliases',
                label: 'Also known as',
                // Not `lines`, which splits at commas: "Jo Okafor, MD" is one name.
                type: 'textarea',
                help: 'Other names it goes by on lab reports and imports, one on each line.',
                when: typed,
              },
              { name: 'health.notes', label: 'Health notes', type: 'textarea', max: 10_000, when: typed },
            ] satisfies FieldSpec[])
          : []),
      ];
  const careParts = care ? careFields(!!care.entry, 'Their care') : [],
    contactFields = contactPart.map((f, i) => ({
      ...f,
      section: care && i === 0 ? 'Contact' : undefined,
      when: (v: Values) => (!adding || someoneNew(v)) && (!f.when || f.when(v)),
    }));
  const fields: FieldSpec[] = [
    ...(adding
      ? ([
          {
            name: 'contactId',
            label: 'Who',
            type: 'pick',
            required: !canContact,
            pick: {
              none: canContact ? 'Someone new' : undefined,
              options: likely,
              find:
                access.shared_contacts === 'none'
                  ? undefined
                  : findContacts({ view: 'shared', ...(practice && { kind: 'person' }) }, (c) =>
                      taken.has(c.id) ? null : { ...c, group: 'Shared contacts' },
                    ),
            },
            help: 'Someone new is added to shared Contacts.',
          },
        ] satisfies FieldSpec[])
      : []),
    // Whoever is new is named first. For one already there, what they are to the person comes first.
    ...(adding ? [...contactFields, ...careParts] : [...careParts, ...contactFields]),
  ];
  const first = (kind: string) => contact?.methods.find((m) => m.kind === kind)?.value ?? '';
  const initial: Values = {
    kind: 'person',
    status: 'active',
    ...contact,
    phone: first('phone'),
    email: first('email'),
    website: first('url'),
    booking: first('booking'),
    ...named(PRACTICE, {
      id: contact ? contact.practice?.id : practice?.id,
      specialty: contact?.practice?.specialty,
    }),
    ...named(
      HEALTH,
      provider ? { ...provider, aliases: provider.aliases.join('\n') } : { kind: care || practice ? 'physician' : '' },
    ),
    ...(care && named(CARE, care.entry ?? NEW_CARE)),
  };

  const saveContact = async (v: Values): Promise<string> => {
    const own: Values = Object.fromEntries(
      Object.entries(v).filter(([k]) => ![HEALTH, CARE, PRACTICE].some((p) => k.startsWith(p)) && k !== 'contactId'),
    );
    for (const k of [
      'prefix',
      'firstName',
      'middleName',
      'lastName',
      'suffix',
      'nickname',
      'phone',
      'email',
      'website',
      'booking',
    ])
      if (own[k] === '') own[k] = null;
    if (!person(v))
      Object.assign(own, {
        prefix: null,
        firstName: null,
        middleName: null,
        lastName: null,
        suffix: null,
        nickname: null,
      });
    if (!contact) own['kind'] = person(v) ? 'person' : 'organization';
    if (typed(v) && (contact?.visibility ?? 'everyone') !== 'everyone') own['visibility'] = 'everyone';
    if (contact) {
      // Only what was changed, so a form left open never undoes what someone else did meanwhile.
      const set = changed(initial, own);
      if (Object.keys(set).length) await act('contacts.update', { id: contact.id, ...set });
      return contact.id;
    }
    if (made.current) await act('contacts.update', { id: made.current, ...own });
    else made.current = (await act('contacts.create', own as ActionInput<'contacts.create'>)).id;
    return made.current;
  };
  const saveHealth = async (contactId: string, v: Values) => {
    if (!canHealth) return;
    if (typed(v)) {
      const now = part(HEALTH, v);
      now['aliases'] = String(now['aliases'] ?? '')
        .split('\n')
        .map((a) => a.trim())
        .filter(Boolean);
      const set = provider ? changed(provider, now) : now;
      if (Object.keys(set).length)
        await act('health.save_provider', {
          ...(provider ? { id: provider.id } : { contactId }),
          ...set,
        } as ActionInput<'health.save_provider'>);
    } else if (provider) await act('health.delete_provider', { id: provider.id });
  };
  const savePractice = async (contactId: string, v: Values) => {
    if (!canPractice || !isDoctor(v)) return;
    const { id, specialty = '' } = part(PRACTICE, v) as { id: string | null; specialty?: string },
      was = placed.current ?? contact?.practice;
    const set = {
      ...(id !== (was?.id ?? null) &&
        (id?.startsWith(NEW) ? { practiceName: id.slice(NEW.length) } : { practiceId: id })),
      ...(id && specialty !== (was?.specialty ?? '') && { specialty }),
    };
    if (Object.keys(set).length) await act('health.set_practice', { contactId, ...set });
    placed.current = { id, specialty };
  };
  const doctor = !!care || !!provider,
    naming = !!care?.entry && !contact;
  return (
    <FormDialog
      title={
        contact
          ? `Edit ${doctor ? contact.displayName : 'contact'}`
          : naming
            ? 'Name their doctor'
            : adding
              ? 'Add a doctor'
              : 'Add a contact'
      }
      submit={contact || naming ? 'Save' : adding ? 'Add doctor' : 'Add contact'}
      onClose={() => onClose()}
      fields={fields}
      initial={initial}
      onSubmit={async (v) => {
        let contactId = v['contactId'] as string | null | undefined;
        if (!contactId && canContact) {
          contactId = await saveContact(v);
          await saveHealth(contactId, v);
          await savePractice(contactId, v);
        } else if (contactId && practice && canPractice)
          // Someone already there keeps the other places they work. Named as someone's doctor here, this is where they are.
          await act('health.set_practice', { contactId, practiceId: practice.id, keepOthers: true, main: naming });
        if (care)
          await act('health.save_care_team', {
            ...(care.entry ? { id: care.entry.id } : { memberId: care.memberId }),
            ...(!contact && { contactId }),
            ...part(CARE, v),
          } as ActionInput<'health.save_care_team'>);
        if (!contact) onClose(contactId ?? undefined);
      }}
    />
  );
}

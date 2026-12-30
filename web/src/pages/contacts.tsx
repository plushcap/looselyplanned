import type { ActionInput, ActionOutput } from '@lp/server/api';
import {
  Bell,
  Briefcase,
  Building2,
  CalendarCheck,
  CalendarPlus,
  Camera,
  Check,
  FileText,
  GitMerge,
  Globe,
  Home,
  Link2,
  ListTodo,
  Lock,
  Mail,
  MapPin,
  MessageSquare,
  Pencil,
  Phone,
  Plus,
  Star,
  Stethoscope,
  StickyNote,
  Tag,
  Trash2,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CARE_ROLES, VISIT_KINDS } from '@lp/shared';
import { CareForm, ContactForm, TYPES } from '../contact-form.tsx';
import { ItemFiles } from '../files.tsx';
import { errorText, useAct, useAction, useActionPages, useDo, useMe } from '../lib/api.ts';
import { findContacts, findFiles, type Choice } from '../lib/choices.ts';
import { dueIn, inDays, ordinal, plural, shortDate } from '../lib/format.ts';
import {
  Avatar,
  Back,
  Badge,
  Confirm,
  Empty,
  FormDialog,
  ItemLink,
  ItemRow,
  Loading,
  Modal,
  PageHead,
  Problem,
  SearchBox,
  SectionHead,
  Segmented,
  ShowMore,
  TYPE_NAME,
  Tile,
  fileHref,
  toast,
  usePeople,
  useSettled,
  type FieldSpec,
  type Values,
} from '../ui.tsx';
import { useKept, useWide } from '../lib/layout.ts';
import { Choose } from '../picker.tsx';
import { CloseLink, LAYOUTS, LayoutSwitch, Panes, SortTable, type Column } from '../panes.tsx';
import { ContactSide, ContactsOverview } from './contacts-overview.tsx';
import { DATE_ICON, DATE_KIND_NAME, dateTitle } from '../dates.tsx';
import { LinkedTasks } from './tasks.tsx';

type Contact = ActionOutput<'contacts.get'>;
type Listed = ActionOutput<'contacts.list'>['contacts'][number];
type ContactDate = Contact['dates'][number];
type Method = Contact['methods'][number];
type Address = Contact['addresses'][number];
type Job = Contact['jobs'][number];
type Note = Contact['notesLog'][number];
type Doc = Contact['documents'][number];
type Relationship = Contact['relationships'][number];
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const METHOD_KINDS = [
  ['phone', 'Phone'],
  ['email', 'Email'],
  ['url', 'Website'],
  ['booking', 'Booking link'],
  ['social', 'Social profile'],
  ['messaging', 'Messaging'],
  ['other', 'Other'],
] as const;
const METHOD_ICON: Record<string, LucideIcon> = {
  phone: Phone,
  email: Mail,
  url: Globe,
  booking: CalendarPlus,
  social: Users,
  messaging: MessageSquare,
  other: Link2,
};
const NOTE_TYPES = [
  ['general', 'Note'],
  ['interaction', 'Talked'],
  ['gift-idea', 'Gift idea'],
  ['follow-up', 'Follow-up'],
  ['other', 'Other'],
] as const;
const EMPLOYMENT_TYPES = [
  ['full-time', 'Full time'],
  ['part-time', 'Part time'],
  ['contract', 'Contract'],
  ['internship', 'Internship'],
  ['self-employed', 'Self-employed'],
  ['volunteer', 'Volunteer'],
  ['board', 'Board'],
  ['other', 'Other'],
] as const;
const DOCUMENT_KINDS = [
  ['business-card', 'Business card'],
  ['correspondence', 'Correspondence'],
  ['document', 'Document'],
  ['other', 'Other'],
] as const;
const nameOf = (list: readonly (readonly [string, string])[], key: string | null) =>
  list.find(([k]) => k === key)?.[1] ?? key ?? '';
/** A link for a way to reach someone, where there is a sensible one. */
const hrefOf = (m: { kind: string; value: string; valueNormalized: string }) =>
  m.kind === 'phone'
    ? `tel:${m.valueNormalized}`
    : m.kind === 'email'
      ? `mailto:${m.valueNormalized}`
      : /^https?:\/\//i.test(m.value)
        ? m.value
        : null;
const webLink = (m: Method | undefined) => (m ? hrefOf(m) : null);
/** Empty text is no value at all, for the fields that can be missing. */
const orNull = (v: Values, keys: string[]) =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keys.includes(k) && x === '' ? null : x]));
const yearsOf = (from: string | null, to: string | null) =>
  [from?.slice(0, 4), to?.slice(0, 4)].filter(Boolean).join(' to ') || '';

/** A titled part of the contact, with its rows and a way to add one. */
function Part({
  title,
  icon,
  onAdd,
  add,
  empty,
  children,
}: {
  title: string;
  icon: LucideIcon;
  onAdd?: (() => void) | undefined;
  add?: string;
  empty: boolean;
  children?: ReactNode;
}) {
  const I = icon;
  if (empty && !onAdd) return null;
  return (
    <section className="card clip" aria-label={title}>
      <div className="row between" style={{ padding: '14px 20px' }}>
        <h2 className="row">
          <I aria-hidden />
          {title}
        </h2>
        {onAdd && (
          <button type="button" className="link" onClick={onAdd}>
            <Plus aria-hidden />
            {add ?? 'Add'}
          </button>
        )}
      </div>
      {!empty && (
        <>
          <hr className="hr" />
          <div className="list">{children}</div>
        </>
      )}
    </section>
  );
}
/** A row of a part: what it is, a line about it, and an edit button for whoever may change it. */
function Line({
  icon,
  title,
  meta,
  edit,
  label,
  children,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  meta?: ReactNode;
  edit?: (() => void) | undefined;
  label: string;
  children?: ReactNode;
}) {
  return (
    <div className="top" style={{ padding: '12px 20px' }}>
      {icon && <Tile icon={icon} />}
      <div className="grow stack sm" style={{ gap: 2, minWidth: 0 }}>
        <span className="strong" style={{ overflowWrap: 'anywhere' }}>
          {title}
        </span>
        {meta && <span className="meta">{meta}</span>}
        {children}
      </div>
      {edit && (
        <button type="button" className="icon-btn" aria-label={`Edit ${label}`} onClick={edit}>
          <Pencil aria-hidden />
        </button>
      )}
    </div>
  );
}
/** A remove link for the bottom of an edit dialog. */
const Remove = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button type="button" className="link danger" onClick={onClick}>
    <Trash2 aria-hidden />
    Remove this {what}
  </button>
);
function TagsForm({ contact, onClose }: { contact: Contact; onClose: () => void }) {
  const act = useAct(),
    me = useMe(),
    tags = useAction('contacts.list_tags', {}).data,
    [chosen, setChosen] = useState<string[]>(contact.tags),
    [label, setLabel] = useState(''),
    [error, setError] = useState<unknown>(null);
  const keeps = me.access.shared_contacts === 'all';
  const add = async () => {
    const name = label.trim();
    if (!name) return;
    const key =
      name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'tag';
    try {
      await act('contacts.save_tag', { key, label: name });
      setChosen((c) => [...new Set([...c, key])]);
      setLabel('');
    } catch (e) {
      setError(e);
    }
  };
  return (
    <Modal title="Tags" onClose={onClose} narrow>
      <div className="stack">
        {!tags ? (
          <Loading />
        ) : (
          <div className="row wrap" role="group" aria-label="Tags">
            {tags.map((t) => (
              <label key={t.key} className="row chip">
                <input
                  type="checkbox"
                  checked={chosen.includes(t.key)}
                  onChange={(e) => setChosen((c) => (e.target.checked ? [...c, t.key] : c.filter((k) => k !== t.key)))}
                />
                {t.label}
              </label>
            ))}
          </div>
        )}
        {keeps && (
          <div className="row">
            <input
              className="input grow"
              aria-label="A new tag"
              placeholder="A new tag"
              maxLength={40}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void add();
                }
              }}
            />
            <button type="button" className="btn" onClick={() => void add()}>
              Add tag
            </button>
          </div>
        )}
        {error !== null && <Problem error={error} />}
        <div className="dlg-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              void act('contacts.update', { id: contact.id, tags: chosen }).then(onClose, (e: unknown) => setError(e))
            }
          >
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}
function MethodForm({ contact, method, onClose }: { contact: Contact; method?: Method; onClose: () => void }) {
  const act = useAct(),
    go = useDo();
  return (
    <FormDialog
      title={method ? 'Edit a way to reach them' : `A way to reach ${contact.displayName}`}
      submit={method ? 'Save' : 'Add'}
      onClose={onClose}
      fields={[
        { name: 'kind', label: 'Kind', type: 'select', half: true, options: METHOD_KINDS },
        { name: 'label', label: 'Label', max: 40, half: true, placeholder: 'Mobile, Work, LinkedIn' },
        { name: 'value', label: 'Number, address or handle', required: true, max: 500 },
        { name: 'isPrimary', label: 'The one to use first', type: 'check' },
        { name: 'notes', label: 'Notes', max: 1000 },
      ]}
      initial={method ?? { kind: 'phone', isPrimary: !contact.methods.length }}
      intro={
        method && (
          <Remove
            what="way to reach them"
            onClick={() => void go('contacts.remove_method', { id: method.id }, 'Removed').then(onClose)}
          />
        )
      }
      onSubmit={(v) =>
        method
          ? act('contacts.update_method', { id: method.id, ...v })
          : act('contacts.add_method', { contactId: contact.id, ...v } as ActionInput<'contacts.add_method'>)
      }
    />
  );
}
function AddressForm({
  contact,
  address,
  household,
  onClose,
}: {
  contact: Contact;
  address?: Address;
  household?: boolean;
  onClose: () => void;
}) {
  const act = useAct(),
    go = useDo();
  const forHousehold = address ? address.fromHousehold : !!household;
  return (
    <FormDialog
      title={
        address
          ? 'Edit address'
          : forHousehold
            ? `Mailing address for ${contact.household?.name ?? 'the household'}`
            : `Address for ${contact.displayName}`
      }
      submit={address ? 'Save' : 'Add address'}
      onClose={onClose}
      fields={[
        { name: 'label', label: 'Label', max: 40, half: true, placeholder: 'Home, Work' },
        { name: 'street', label: 'Street', max: 200 },
        { name: 'extended', label: 'Apartment or suite', max: 200, half: true },
        { name: 'poBox', label: 'PO box', max: 40, half: true },
        { name: 'city', label: 'City', max: 100, half: true },
        { name: 'region', label: 'State or province', max: 40, half: true, help: 'A US state is kept as SC, NY…' },
        { name: 'postalCode', label: 'Postal code', max: 20, half: true },
        { name: 'country', label: 'Country', max: 60, half: true, placeholder: 'US' },
        { name: 'isPrimary', label: 'The main address', type: 'check' },
        { name: 'isMailing', label: 'Send mail here', type: 'check' },
        { name: 'notes', label: 'Notes', max: 1000 },
      ]}
      initial={address ?? { country: 'US', isPrimary: !contact.addresses.length, isMailing: forHousehold }}
      intro={
        address && (
          <Remove
            what="address"
            onClick={() => void go('contacts.remove_address', { id: address.id }, 'Address removed').then(onClose)}
          />
        )
      }
      onSubmit={(values) => {
        const v = { ...orNull(values, ['country']), formatted: '' };
        return address
          ? act('contacts.update_address', { id: address.id, ...v })
          : act('contacts.add_address', {
              ...(forHousehold ? { contactHouseholdId: contact.contactHouseholdId! } : { contactId: contact.id }),
              ...v,
            } as ActionInput<'contacts.add_address'>);
      }}
    />
  );
}
/** Leaves this one out of what is found. */
const except =
  (id: string) =>
  (c: Choice): Choice | null =>
    c.id === id ? null : c;
function JobForm({ contact, job, onClose }: { contact: Contact; job?: Job; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    orgs = useAction('contacts.list', { kind: 'organization', limit: 1 }).data?.total;
  if (orgs === undefined) return null;
  if (!orgs && !job)
    return (
      <Modal title="Add a job" onClose={onClose} narrow>
        <p>First add the employer as a contact, as an organization. Then come back to add the job.</p>
      </Modal>
    );
  return (
    <FormDialog
      title={job ? 'Edit job' : `A job for ${contact.displayName}`}
      submit={job ? 'Save' : 'Add job'}
      onClose={onClose}
      fields={[
        {
          name: 'organizationId',
          label: 'Organization',
          type: 'pick',
          required: true,
          pick: { find: findContacts({ kind: 'organization' }, except(contact.id)), current: job?.organizationName },
        },
        { name: 'jobTitle', label: 'Title', max: 120, half: true },
        { name: 'department', label: 'Department', max: 120, half: true },
        {
          name: 'employmentType',
          label: 'Kind of work',
          type: 'select',
          half: true,
          options: [['', 'Not set'], ...EMPLOYMENT_TYPES],
        },
        { name: 'location', label: 'Where', max: 120, half: true },
        { name: 'startedOn', label: 'Started', type: 'date', half: true },
        { name: 'endedOn', label: 'Ended', type: 'date', half: true },
        { name: 'isCurrent', label: 'Still there', type: 'check', when: (v) => !v['endedOn'] },
        { name: 'sourceUrl', label: 'Where this came from', max: 2000, placeholder: 'https://' },
        { name: 'description', label: 'What they do', type: 'textarea' },
      ]}
      initial={job ?? { isCurrent: true }}
      intro={
        job && (
          <Remove
            what="job"
            onClick={() => void go('contacts.remove_job', { id: job.id }, 'Job removed').then(onClose)}
          />
        )
      }
      onSubmit={(values) => {
        const v = orNull(values, ['sourceUrl']);
        if (v['endedOn']) v['isCurrent'] = false;
        return job
          ? act('contacts.update_job', { id: job.id, ...v })
          : act('contacts.add_job', { contactId: contact.id, ...v } as ActionInput<'contacts.add_job'>);
      }}
    />
  );
}
function NoteForm({ contact, note, onClose }: { contact: Contact; note?: Note; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    { today } = useMe();
  return (
    <FormDialog
      title={note ? 'Edit note' : `A note about ${contact.displayName}`}
      submit={note ? 'Save' : 'Add note'}
      onClose={onClose}
      fields={[
        { name: 'noteType', label: 'Kind', type: 'select', half: true, options: NOTE_TYPES },
        { name: 'notedOn', label: 'On', type: 'date', half: true, required: true },
        { name: 'body', label: 'Note', type: 'textarea', required: true, max: 10_000 },
        {
          name: 'followUpOn',
          label: 'Follow up on',
          type: 'date',
          half: true,
          when: (v) => v['noteType'] === 'follow-up',
        },
        {
          name: 'status',
          label: 'Follow-up',
          type: 'select',
          half: true,
          options: [
            ['open', 'Still to do'],
            ['closed', 'Done'],
          ],
          when: (v) => v['noteType'] === 'follow-up',
        },
      ]}
      initial={note ?? { noteType: 'general', notedOn: today, status: 'open' }}
      intro={
        note && (
          <Remove
            what="note"
            onClick={() => void go('contacts.remove_note', { id: note.id }, 'Note removed').then(onClose)}
          />
        )
      }
      onSubmit={(v) =>
        note
          ? act('contacts.update_note', { id: note.id, ...v })
          : act('contacts.add_note', { contactId: contact.id, ...v } as ActionInput<'contacts.add_note'>)
      }
    />
  );
}
function DocumentForm({ contact, doc, onClose }: { contact: Contact; doc?: Doc; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    me = useMe();
  return (
    <FormDialog
      title={doc ? 'Edit document' : `Attach a document to ${contact.displayName}`}
      submit={doc ? 'Save' : 'Attach'}
      onClose={onClose}
      fields={[
        { name: 'kind', label: 'Kind', type: 'select', half: true, options: DOCUMENT_KINDS },
        { name: 'title', label: 'Title', max: 200, half: true },
        {
          name: 'documentId',
          label: 'File from Documents',
          type: 'pick',
          pick: {
            find: me.access.documents === 'none' ? undefined : findFiles,
            none: 'None',
            current: doc?.documentName,
          },
          help: 'Upload it under Files below, then choose it here.',
        },
        { name: 'sourceUrl', label: 'Or where it is online', max: 2000, placeholder: 'https://' },
        { name: 'capturedOn', label: 'Dated', type: 'date', half: true },
        { name: 'isPrimary', label: 'The main one', type: 'check' },
        { name: 'notes', label: 'Notes', max: 1000 },
      ]}
      initial={doc ?? { kind: 'business-card' }}
      intro={
        doc && (
          <Remove
            what="document"
            onClick={() => void go('contacts.detach_document', { id: doc.id }, 'Document taken off').then(onClose)}
          />
        )
      }
      onSubmit={(values) => {
        const v = orNull(values, ['sourceUrl']);
        return doc
          ? act('contacts.update_document', { id: doc.id, ...v })
          : act('contacts.attach_document', { contactId: contact.id, ...v } as ActionInput<'contacts.attach_document'>);
      }}
    />
  );
}
function RelationshipForm({
  contact,
  relationship,
  onClose,
}: {
  contact: Contact;
  relationship?: Relationship;
  onClose: () => void;
}) {
  const act = useAct(),
    go = useDo(),
    types = useAction('contacts.list_relationship_types', {}).data;
  if (!types) return null;
  return (
    <FormDialog
      title={relationship ? 'Edit relationship' : `How ${contact.displayName} is related`}
      submit={relationship ? 'Save' : 'Add'}
      onClose={onClose}
      fields={[
        ...(relationship
          ? []
          : ([
              {
                name: 'typeId',
                label: `${contact.displayName} is the`,
                type: 'select',
                half: true,
                options: types.map((t) => [t.id, t.label.toLowerCase()] as const),
              },
              {
                name: 'toContactId',
                label: 'Of',
                type: 'pick',
                half: true,
                required: true,
                pick: { find: findContacts({}, except(contact.id)) },
              },
            ] satisfies FieldSpec[])),
        { name: 'startedOn', label: 'Since', type: 'date', half: true },
        { name: 'endedOn', label: 'Until', type: 'date', half: true },
        { name: 'notes', label: 'Notes', max: 1000 },
      ]}
      initial={relationship ?? { typeId: types[0]?.id }}
      intro={
        relationship && (
          <Remove
            what="relationship"
            onClick={() => void go('contacts.unrelate', { id: relationship.id }, 'Removed').then(onClose)}
          />
        )
      }
      onSubmit={({ toContactId, ...v }) =>
        relationship
          ? act('contacts.update_relationship', { id: relationship.id, ...v })
          : act('contacts.relate', {
              fromContactId: contact.id,
              toContactId,
              ...v,
            } as ActionInput<'contacts.relate'>)
      }
    />
  );
}
function HouseholdForm({ contact, onClose }: { contact: Contact; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    h = contact.household,
    households = useAction('contacts.list_households', {}).data ?? [];
  return (
    <FormDialog
      title={h ? `Edit ${h.name}` : 'Household'}
      submit="Save"
      onClose={onClose}
      fields={[
        ...(h
          ? []
          : ([
              {
                name: 'join',
                label: 'Join a household',
                type: 'select',
                options: [['', 'A new one'], ...households.map((x) => [x.id, x.name] as const)],
              },
            ] satisfies FieldSpec[])),
        { name: 'name', label: 'Name', max: 120, placeholder: 'The Ruiz family', when: (v) => !v['join'] },
        { name: 'sortName', label: 'Sort as', max: 120, placeholder: 'Ruiz', when: (v) => !v['join'] },
        { name: 'cardList', label: 'Gets a holiday card', type: 'check', when: (v) => !v['join'] },
      ]}
      initial={h ? { name: h.name, cardList: h.cardList } : { join: '' }}
      intro={
        h && (
          <button
            type="button"
            className="link danger"
            onClick={() =>
              void go('contacts.update', { id: contact.id, contactHouseholdId: null }, 'Left the household').then(
                onClose,
              )
            }
          >
            <Trash2 aria-hidden />
            Take {contact.displayName} out of it
          </button>
        )
      }
      onSubmit={async ({ join, name, sortName, cardList }) => {
        if (h) return act('contacts.save_household', { id: h.id, name, sortName: sortName || null, cardList });
        const hid =
          join ||
          (
            await act('contacts.save_household', {
              name: name || `The ${contact.lastName ?? contact.displayName} household`,
              sortName: sortName || null,
              cardList,
            })
          ).id;
        return act('contacts.update', { id: contact.id, contactHouseholdId: hid });
      }}
    />
  );
}
function MergeForm({ contact, onClose }: { contact: Contact; onClose: () => void }) {
  const act = useAct();
  return (
    <FormDialog
      title={`Merge a duplicate into ${contact.displayName}`}
      submit="Merge"
      onClose={onClose}
      intro="Everything on the duplicate moves here: ways to reach them, addresses, jobs, notes, dates, relationships and links. The duplicate is kept as merged, pointing here."
      fields={[
        {
          name: 'mergeId',
          label: 'The duplicate',
          type: 'pick',
          required: true,
          pick: { find: findContacts({ kind: contact.kind as 'person' | 'organization' }, except(contact.id)) },
        },
      ]}
      initial={{}}
      onSubmit={async ({ mergeId }) => {
        await act('contacts.merge', { keepId: contact.id, mergeId });
        toast('Merged');
      }}
    />
  );
}
function DateForm({ contact, date, onClose }: { contact: Contact; date?: ContactDate; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    me = useMe(),
    people = usePeople(),
    here = (id: string) => people.some((p) => p.id === id);
  const kind = (v: Values) => (date?.kind ?? v['kind']) as string;
  const fields: FieldSpec[] = [
    ...(date
      ? []
      : [
          {
            name: 'kind',
            label: 'What is it',
            type: 'select',
            options: Object.entries(DATE_KIND_NAME),
          } satisfies FieldSpec,
        ]),
    { name: 'label', label: 'Name it', max: 80, required: true, when: (v) => kind(v) === 'other' },
    { name: 'month', label: 'Month', type: 'select', options: MONTHS.map((m, i) => [String(i + 1), m]), half: true },
    { name: 'day', label: 'Day', type: 'number', required: true, half: true },
    { name: 'year', label: 'Year, if you know it', type: 'number', half: true },
    { name: 'partnerName', label: 'With', max: 120, half: true, when: (v) => kind(v) === 'anniversary' },
    { name: 'notify', label: 'Remind people, and show it on Home and the calendar', type: 'check' },
    {
      name: 'dayOfNudge',
      label: 'Remind on the day, with a message ready to send',
      type: 'check',
      when: (v) => !!v['notify'],
    },
    {
      name: 'notifyDaysBefore',
      label: 'Also remind this many days before',
      type: 'number',
      help: 'Leave it empty for none.',
      when: (v) => !!v['notify'],
    },
    ...(contact.visibility === 'everyone'
      ? [
          {
            name: 'remindMemberIds',
            label: 'Who to remind',
            type: 'people',
            help: 'Choose nobody to remind everyone who can see shared contacts. Someone who can’t see them isn’t reminded.',
            when: (v: Values) => !!v['notify'],
          } satisfies FieldSpec,
        ]
      : []),
    {
      name: 'taskTitle',
      label: 'Make a task each year',
      max: 200,
      placeholder: 'Send a card',
      when: (v) => !!v['notify'],
    },
    {
      name: 'taskLeadDays',
      label: 'Days before to add it',
      type: 'number',
      half: true,
      when: (v) => !!v['notify'] && !!v['taskTitle'],
      required: true,
    },
    {
      name: 'taskAssigneeId',
      label: 'For',
      type: 'select',
      half: true,
      options: people.map((p) => [p.id, p.name]),
      when: (v) => !!v['notify'] && !!v['taskTitle'],
    },
    { name: 'notes', label: 'Notes', max: 1000 },
  ];
  return (
    <FormDialog
      title={
        date
          ? `Edit ${date.kind === 'other' ? date.label : DATE_KIND_NAME[date.kind]?.toLowerCase()}`
          : `Add a date for ${contact.displayName}`
      }
      submit={date ? 'Save' : 'Add date'}
      onClose={onClose}
      fields={fields}
      initial={
        date
          ? {
              ...date,
              month: String(date.month),
              remindMemberIds: date.remindMemberIds.filter(here),
              taskAssigneeId: date.taskAssigneeId && here(date.taskAssigneeId) ? date.taskAssigneeId : me.member.id,
            }
          : {
              kind: contact.dates.some((d) => d.kind === 'birthday') ? 'other' : 'birthday',
              notify: true,
              dayOfNudge: contact.tags.some((t) => t === 'family' || t === 'friends'),
              taskLeadDays: 10,
              taskAssigneeId: me.member.id,
            }
      }
      intro={
        date && (
          <Remove
            what="date"
            onClick={() => void go('contacts.remove_date', { id: date.id }, 'Date removed').then(onClose)}
          />
        )
      }
      onSubmit={({ month, taskTitle, ...v }) => {
        const input = { ...v, month: Number(month), taskTitle: taskTitle || null };
        return date
          ? act('contacts.update_date', { id: date.id, ...input })
          : act('contacts.add_date', { contactId: contact.id, ...input } as ActionInput<'contacts.add_date'>);
      }}
    />
  );
}
/** Shown at most this wide, in CSS pixels, while cropping. */
const CROP_VIEW = 300;
interface Square {
  x: number;
  y: number;
  side: number;
}
/** Choose the square of a photo to keep: drag it, or move it with the arrow keys, and zoom with the slider. */
function PhotoCrop({
  file,
  onClose,
  onSave,
}: {
  file: File;
  onClose: () => void;
  onSave: (imageBase64: string) => Promise<boolean>;
}) {
  const [image, setImage] = useState<ImageBitmap | null>(null);
  // The newest onClose, without reloading the picture each time the page draws again.
  const closing = useRef(onClose);
  useEffect(() => {
    closing.current = onClose;
  });
  // The dialog owns the decoded picture, and lets it go however it closes.
  useEffect(() => {
    let bitmap: ImageBitmap | undefined,
      gone = false;
    createImageBitmap(file).then(
      (b) => {
        if (gone) {
          b.close();
          return;
        }
        if (Math.min(b.width, b.height) < 64) {
          b.close();
          toast('That picture is too small: use one at least 64 pixels each way.', { bad: true });
          closing.current();
          return;
        }
        bitmap = b;
        setImage(b);
      },
      () => {
        if (!gone) {
          toast('That picture can’t be read. Use a JPEG, PNG or WebP.', { bad: true });
          closing.current();
        }
      },
    );
    return () => {
      gone = true;
      bitmap?.close();
    };
  }, [file]);
  return image ? <Cropper image={image} onClose={onClose} onSave={onSave} /> : null;
}
function Cropper({
  image,
  onClose,
  onSave,
}: {
  image: ImageBitmap;
  onClose: () => void;
  onSave: (imageBase64: string) => Promise<boolean>;
}) {
  const w = image.width,
    h = image.height,
    short = Math.min(w, h),
    view = Math.min(1, CROP_VIEW / Math.max(w, h));
  const [box, setBox] = useState<Square>({ x: (w - short) / 2, y: (h - short) / 2, side: short }),
    [saving, setSaving] = useState(false);
  const drag = useRef<{ px: number; py: number; x: number; y: number; scale: number } | null>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    frame = useRef<HTMLDivElement>(null);
  const fit = (b: Square): Square => ({
    side: b.side,
    x: Math.min(Math.max(0, b.x), w - b.side),
    y: Math.min(Math.max(0, b.y), h - b.side),
  });
  useLayoutEffect(() => {
    const c = canvas.current!;
    c.getContext('2d')!.drawImage(image, 0, 0, c.width, c.height);
  }, [image]);
  const zoom = (percent: number) =>
    setBox((b) => {
      const side = Math.max(1, (short * percent) / 100);
      return fit({ side, x: b.x + (b.side - side) / 2, y: b.y + (b.side - side) / 2 });
    });
  const keys: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  const close = () => {
    if (!saving) onClose();
  };
  const save = async () => {
    setSaving(true);
    const size = Math.max(1, Math.min(Math.round(box.side), 1024)),
      out = Object.assign(document.createElement('canvas'), { width: size, height: size });
    out.getContext('2d')!.drawImage(image, box.x, box.y, box.side, box.side, 0, 0, size, size);
    // A failed save keeps the dialog and the crop, to try again.
    const saved = await onSave(out.toDataURL('image/jpeg', 0.9).split(',')[1]!).catch(() => false);
    setSaving(false);
    if (saved) onClose();
  };
  const pct = (n: number, of: number) => `${(100 * n) / of}%`;
  return (
    <Modal title="Crop the photo" onClose={close}>
      <div className="stack">
        <p className="muted">Drag the square, or use the arrow keys, to choose what to keep.</p>
        {/* Placed in percentages of the picture, so it lines up however wide the dialog draws it. */}
        <div ref={frame} className="crop" style={{ width: w * view, aspectRatio: `${w} / ${h}` }}>
          <canvas ref={canvas} width={Math.round(w * view)} height={Math.round(h * view)} aria-hidden />
          <button
            type="button"
            className="crop-box"
            aria-label="The square to keep. Arrow keys move it."
            style={{ left: pct(box.x, w), top: pct(box.y, h), width: pct(box.side, w), height: pct(box.side, h) }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = {
                px: e.clientX,
                py: e.clientY,
                x: box.x,
                y: box.y,
                scale: frame.current!.getBoundingClientRect().width / w,
              };
            }}
            onPointerMove={(e) => {
              const d = drag.current;
              if (d)
                setBox((b) =>
                  fit({ ...b, x: d.x + (e.clientX - d.px) / d.scale, y: d.y + (e.clientY - d.py) / d.scale }),
                );
            }}
            onPointerUp={() => {
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
            }}
            onKeyDown={(e) => {
              const k = keys[e.key];
              if (!k) return;
              e.preventDefault();
              const step = Math.max(1, box.side / (e.shiftKey ? 4 : 20));
              setBox((b) => fit({ ...b, x: b.x + k[0] * step, y: b.y + k[1] * step }));
            }}
          />
        </div>
        <label className="row">
          <span className="muted">Zoom</span>
          <input
            type="range"
            className="grow"
            min={20}
            max={100}
            value={120 - Math.round((100 * box.side) / short)}
            onChange={(e) => zoom(120 - Number(e.target.value))}
            aria-valuetext={`${Math.round((100 * short) / box.side)}%`}
          />
        </label>
        <div className="row between">
          <button type="button" className="btn" disabled={saving} onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save photo'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
function DateCard({ d, edit }: { d: ContactDate; edit: (() => void) | undefined }) {
  const { today } = useMe(),
    people = usePeople(),
    I = DATE_ICON[d.kind] ?? DATE_ICON['other']!,
    n = d.next;
  const about = [
    n?.turning
      ? d.kind === 'birthday'
        ? `Turns ${n.turning}`
        : d.kind === 'anniversary' || d.kind === 'work-anniversary'
          ? `${ordinal(n.turning)} year`
          : plural(n.turning, 'year')
      : '',
    n && inDays(n.daysUntil),
    d.partnerName && `with ${d.partnerName}`,
    d.year && (d.kind === 'birthday' ? `born ${d.year}` : d.kind === 'death' ? `died ${d.year}` : `since ${d.year}`),
  ]
    .filter(Boolean)
    .join(' · ');
  const title = d.kind === 'other' ? d.label : (DATE_KIND_NAME[d.kind] ?? d.kind);
  return (
    <div className="top">
      <Tile icon={I} tint="rose" />
      <div className="grow stack sm" style={{ gap: 4 }}>
        <div className="row between">
          <span className="strong">{title}</span>
          <span>{n ? shortDate(n.on, today) : ''}</span>
        </div>
        <span className="meta">{about}</span>
        {!d.notify && <span className="row small">No reminders</span>}
        {d.notify && d.dayOfNudge && (
          <span className="row small">
            <Bell aria-hidden style={{ width: 16 }} />A nudge on the day, with a message
          </span>
        )}
        {d.notify && d.notifyDaysBefore !== null && d.notifyDaysBefore > 0 && (
          <span className="row small">
            <Bell aria-hidden style={{ width: 16 }} />A reminder {plural(d.notifyDaysBefore, 'day')} before
          </span>
        )}
        {d.notify && d.taskTitle && (
          <span className="row small">
            <ListTodo aria-hidden style={{ width: 16 }} />
            {plural(d.taskLeadDays ?? 0, 'day')} before: “{d.taskTitle}” for{' '}
            {people.find((p) => p.id === d.taskAssigneeId)?.name ?? 'whoever added this'}
          </span>
        )}
        {d.notes && <span className="small">{d.notes}</span>}
        {d.wished.length > 0 && (
          <span className="row small success">
            <Check aria-hidden style={{ width: 16 }} />
            Wished in{' '}
            {d.wished
              .map((w) => w.year)
              .join(', ')
              .replace(/, (\d+)$/, ' and $1')}
          </span>
        )}
      </div>
      {edit && (
        <button type="button" className="icon-btn" aria-label={`Edit ${title}`} onClick={edit}>
          <Pencil aria-hidden />
        </button>
      )}
    </div>
  );
}
type Open =
  | 'edit'
  | 'delete'
  | 'date'
  | 'tags'
  | 'method'
  | 'address'
  | 'householdAddress'
  | 'job'
  | 'doctor'
  | 'note'
  | 'document'
  | 'relationship'
  | 'household'
  | 'merge'
  | { date: ContactDate }
  | { method: Method }
  | { address: Address }
  | { job: Job }
  | { note: Note }
  | { document: Doc }
  | { relationship: Relationship };
const jobDetails = (j: Job) =>
  [
    yearsOf(j.startedOn, j.endedOn),
    j.department,
    nameOf(EMPLOYMENT_TYPES, j.employmentType),
    j.source === 'google-contacts' ? 'Unconfirmed, from an import' : '',
  ]
    .filter(Boolean)
    .join(' · ');
/** Whom the contact looks after in the household, from Health: shown only to someone with Health. */
function DoctorTo({ contactId, name, isDoctor }: { contactId: string; name: string; isDoctor: boolean }) {
  const { data } = useAction('health.doctor_to', { contactId }),
    { data: people = [] } = useAction('health.people', {}),
    { access, today } = useMe(),
    [open, setOpen] = useState<'new' | NonNullable<typeof data>['team'][number] | null>(null);
  // The people listed are those whose health they may change.
  const mine = access.health === 'all' || access.health === 'own' ? people : [];
  const rest = mine.filter((p) => !data?.team.some((t) => t.memberId === p.id));
  if (!data || (!isDoctor && !data.team.length && !data.visits.length)) return null;
  const doctors = (memberId: string) => `/wellness/doctors?p=${memberId}`;
  return (
    <Part
      title="Doctor to"
      icon={Stethoscope}
      empty={!data.team.length && !data.visits.length}
      add="Add a person"
      onAdd={isDoctor && rest.length ? () => setOpen('new') : undefined}
    >
      {data.team.map((t) => (
        <Line
          key={t.id}
          icon={Stethoscope}
          label={`care of ${t.person}`}
          title={<Link to={doctors(t.memberId)}>{t.person}</Link>}
          meta={[
            CARE_ROLES[t.role as keyof typeof CARE_ROLES] ?? t.role,
            t.isPrimary && t.current && 'Primary',
            t.startedOn && `Since ${shortDate(t.startedOn, today)}`,
            !t.current && t.endedOn && `Archived, until ${shortDate(t.endedOn, today)}`,
          ]
            .filter(Boolean)
            .join(' · ')}
          edit={mine.some((p) => p.id === t.memberId) ? () => setOpen(t) : undefined}
        >
          {t.notes && <span className="small">{t.notes}</span>}
        </Line>
      ))}
      {data.visits.map((v) => (
        <Line
          key={v.id}
          icon={CalendarCheck}
          label={`visit by ${v.person}`}
          title={
            <Link to={`/wellness/visits/${v.id}?p=${v.memberId}`}>
              {v.person}: {VISIT_KINDS[v.kind as keyof typeof VISIT_KINDS] ?? v.kind}
            </Link>
          }
          meta={[shortDate(v.visitOn, today), v.status !== 'done' && v.status, v.reason].filter(Boolean).join(' · ')}
        />
      ))}
      {open && (
        <CareForm
          contactId={contactId}
          name={name}
          people={rest}
          entry={open === 'new' ? undefined : open}
          onClose={() => setOpen(null)}
        />
      )}
    </Part>
  );
}

function ContactPanel({ id }: { id: string }) {
  const { data: c, error } = useAction('contacts.get', { id }),
    me = useMe(),
    go = useDo(),
    act = useAct(),
    nav = useNavigate(),
    file = useRef<HTMLInputElement>(null),
    [picked, setPicked] = useState<File | null>(null),
    [open, setOpen] = useState<Open | null>(null);
  if (!c || c.id !== id)
    return error ? (
      <div className="stack">
        <Back to="/contacts">Contacts</Back>
        <Problem error={error} />
      </div>
    ) : (
      <Loading />
    );
  const can = (c.visibility === 'everyone' ? me.access.shared_contacts === 'all' : true) && c.status !== 'merged',
    keepsLists = me.access.shared_contacts === 'all',
    close = () => setOpen(null),
    edit = (o: Open) => (can ? () => setOpen(o) : undefined),
    primary = (kind: string) => c.methods.find((m) => m.kind === kind),
    phone = primary('phone'),
    email = primary('email'),
    website = webLink(primary('url')),
    booking = webLink(primary('booking')),
    current = c.jobs.find((j) => j.isCurrent),
    practice = c.practice,
    // The doctors who work there now. The rest, and the ones who left, are listed with everyone else.
    doctors = c.provider ? c.employees.filter((e) => e.sees && e.isCurrent && e.status === 'active') : [],
    isPractice = c.kind === 'organization' && (c.provider?.kind === 'clinic' || doctors.length > 0),
    others = c.employees.filter((e) => !doctors.includes(e)),
    // A practice is Health's to know of, so only someone who may add to Health adds a doctor to one.
    addsDoctors = can && (me.access.health === 'all' || me.access.health === 'own'),
    practiceJob = c.jobs.find((j) => j.id === practice?.jobId),
    jobs = c.jobs.filter((j) => j !== practiceJob),
    links = [
      ...c.trips.map((x) => ({ type: 'trip', ...x })),
      ...c.projects.map((x) => ({ type: 'project', ...x })),
      ...c.purchases.map((x) => ({ type: 'purchase', ...x })),
    ];
  const subtitle = [
    c.provider ? TYPES[c.provider.kind] : c.kind === 'organization' ? 'Organization' : '',
    practice
      ? practice.specialty
      : current
        ? [current.jobTitle, current.organizationName].filter(Boolean).join(' at ')
        : '',
    doctors.length ? plural(new Set(doctors.map((e) => e.contactId)).size, 'doctor') : '',
    c.nickname ? `Goes by ${c.nickname}` : '',
    c.status === 'archived' ? 'Archived' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const fullName = [c.prefix, c.firstName, c.middleName, c.lastName, c.suffix].filter(Boolean).join(' ');
  return (
    <div className="stack">
      <Back to="/contacts">Contacts</Back>
      {c.status === 'merged' && (
        <p className="card pad row">
          <GitMerge aria-hidden />
          <span>
            This contact was merged into{' '}
            {c.mergedInto ? <Link to={`/contacts/${c.mergedInto.id}`}>{c.mergedInto.displayName}</Link> : 'another'}.
          </span>
        </p>
      )}
      <section className="card clip" aria-label={c.displayName}>
        <div className="stack" style={{ padding: 20 }}>
          <div className="row" style={{ gap: 16 }}>
            <Avatar key={c.updatedAt.toString()} name={c.displayName} photo={c.hasPhoto && c.id} size="lg" />
            <div className="grow">
              <h2>{c.displayName}</h2>
              {subtitle && <p className="meta">{subtitle}</p>}
            </div>
            {can && (
              <button
                type="button"
                className="icon-btn"
                aria-pressed={c.isFavorite}
                aria-label={c.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                onClick={() => void go('contacts.update', { id, isFavorite: !c.isFavorite })}
              >
                <Star aria-hidden fill={c.isFavorite ? 'currentColor' : 'none'} />
              </button>
            )}
            <CloseLink to="/contacts" />
          </div>
          <div className="row wrap">
            {c.tags.map((t) => (
              <Badge key={t} icon={Tag}>
                {t.replaceAll('-', ' ')}
              </Badge>
            ))}
            {can && (
              <button type="button" className="link" onClick={() => setOpen('tags')}>
                {c.tags.length ? 'Change tags' : 'Add tags'}
              </button>
            )}
          </div>
          <div className="row wrap">
            {phone && (
              <a className="btn" href={`tel:${phone.valueNormalized}`}>
                <Phone aria-hidden />
                Call
              </a>
            )}
            {email && (
              <a className="btn" href={`mailto:${email.valueNormalized}`}>
                <Mail aria-hidden />
                Email
              </a>
            )}
            {website && (
              <a className="btn" href={website} target="_blank" rel="noreferrer noopener">
                <Globe aria-hidden />
                Website
              </a>
            )}
            {booking && (
              <a className="btn" href={booking} target="_blank" rel="noreferrer noopener">
                <CalendarPlus aria-hidden />
                Book a visit
              </a>
            )}
            {can && (
              <>
                <button type="button" className="btn" onClick={() => setOpen('edit')}>
                  <Pencil aria-hidden />
                  Edit
                </button>
                <button type="button" className="btn" onClick={() => file.current?.click()}>
                  <Camera aria-hidden />
                  {c.hasPhoto ? 'Change photo' : 'Add photo'}
                </button>
                <input
                  ref={file}
                  className="sr"
                  tabIndex={-1}
                  aria-hidden
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) setPicked(f);
                  }}
                />
                {c.hasPhoto && (
                  <button
                    type="button"
                    className="link danger"
                    onClick={() => void go('contacts.set_photo', { id, imageBase64: null }, 'Photo removed')}
                  >
                    Remove photo
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        {practice && (
          <>
            <hr className="hr" />
            <div className="list">
              <div className="top" style={{ padding: '14px 20px' }}>
                <Tile icon={Building2} tint="green" />
                <div className="grow stack sm" style={{ gap: 2, minWidth: 0 }}>
                  <span className="meta">Practice</span>
                  <Link className="strong" to={`/contacts/${practice.id}`}>
                    {practice.name}
                  </Link>
                  {practice.address && <span className="meta">{practice.address}</span>}
                  {practiceJob && jobDetails(practiceJob) && <span className="meta">{jobDetails(practiceJob)}</span>}
                  {practiceJob?.description && <span className="small">{practiceJob.description}</span>}
                  <span className="row wrap small" style={{ marginTop: 4 }}>
                    {practice.phone && (
                      <a className="link" href={`tel:${practice.phone}`}>
                        <Phone aria-hidden />
                        {practice.phone}
                      </a>
                    )}
                    {practice.booking && /^https?:\/\//i.test(practice.booking) && (
                      <a className="link" href={practice.booking} target="_blank" rel="noreferrer noopener">
                        <CalendarPlus aria-hidden />
                        Book at the practice
                      </a>
                    )}
                    {can && practiceJob && (
                      <button type="button" className="link" onClick={() => setOpen({ job: practiceJob })}>
                        <Pencil aria-hidden />
                        Dates and details
                      </button>
                    )}
                  </span>
                </div>
                {addsDoctors && (
                  <button type="button" className="link" onClick={() => setOpen('edit')}>
                    Change
                  </button>
                )}
              </div>
            </div>
            <hr className="hr" />
          </>
        )}
        <dl className="kv lines">
          {fullName && fullName !== c.displayName && (
            <div>
              <dt>Full name</dt>
              <dd>{fullName}</dd>
            </div>
          )}
          {c.provider?.cliaNumber && (
            <div>
              <dt>CLIA number</dt>
              <dd>{c.provider.cliaNumber}</dd>
            </div>
          )}
          {!!c.provider?.aliases.length && (
            <div>
              <dt>Also known as</dt>
              <dd>{c.provider.aliases.join(', ')}</dd>
            </div>
          )}
          {c.provider?.notes && (
            <div>
              <dt>Health notes</dt>
              <dd style={{ whiteSpace: 'pre-wrap' }}>{c.provider.notes}</dd>
            </div>
          )}
          {c.member && (
            <div>
              <dt>In the family</dt>
              <dd>
                <ItemLink type="person" id={c.member.id}>
                  {c.member.name}
                </ItemLink>
              </dd>
            </div>
          )}
          <div>
            <dt>Visible to</dt>
            <dd className="row">
              {c.visibility === 'everyone' ? (
                <>
                  <Users aria-hidden />
                  Everyone
                </>
              ) : (
                <>
                  <Lock aria-hidden />
                  Only you
                </>
              )}
            </dd>
          </div>
        </dl>
        {c.notes && (
          <>
            <hr className="hr" />
            <p style={{ padding: 20, whiteSpace: 'pre-wrap' }}>{c.notes}</p>
          </>
        )}
      </section>
      {isPractice && (
        <Part
          title="Doctors here"
          icon={Stethoscope}
          onAdd={addsDoctors ? () => setOpen('doctor') : undefined}
          add="Add a doctor"
          empty={!doctors.length}
        >
          {doctors.map((e) => (
            <div key={e.id} className="top" style={{ padding: '12px 20px', alignItems: 'center' }}>
              <Avatar name={e.contactName} />
              <span className="grow">
                <Link className="title" to={`/contacts/${e.contactId}`}>
                  {e.contactName}
                </Link>
                <span className="meta">
                  {[e.jobTitle, e.sees?.length ? `Sees ${new Intl.ListFormat('en-US').format(e.sees)}` : '']
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
            </div>
          ))}
        </Part>
      )}
      <div className="tiles">
        <section className="card clip" aria-label="Important dates">
          <div style={{ padding: '20px 0 0' }}>
            <h3 className="overline" style={{ padding: '0 20px' }}>
              Important dates
            </h3>
            {c.dates.length > 0 && (
              <div className="list">
                {c.dates.map((d) => (
                  <DateCard key={d.id} d={d} edit={edit({ date: d })} />
                ))}
              </div>
            )}
            <div style={{ padding: 20 }}>
              {can ? (
                <button type="button" className="btn soft full" onClick={() => setOpen('date')}>
                  <Plus aria-hidden />
                  Add a date
                </button>
              ) : (
                !c.dates.length && <p className="muted">None yet.</p>
              )}
            </div>
          </div>
        </section>
        <Part title="Ways to reach" icon={Phone} onAdd={edit('method')} add="Add" empty={!c.methods.length}>
          {c.methods.map((m) => {
            const href = hrefOf(m);
            return (
              <Line
                key={m.id}
                icon={METHOD_ICON[m.kind] ?? Link2}
                label={m.value}
                title={
                  href ? (
                    <a
                      href={href}
                      {...(href.startsWith('http') ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
                    >
                      {m.value}
                    </a>
                  ) : (
                    m.value
                  )
                }
                meta={[m.label || nameOf(METHOD_KINDS, m.kind), m.isPrimary ? 'First choice' : '', m.notes]
                  .filter(Boolean)
                  .join(' · ')}
                edit={edit({ method: m })}
              />
            );
          })}
        </Part>
        <Part title="Addresses" icon={MapPin} onAdd={edit('address')} add="Add" empty={!c.addresses.length}>
          {c.addresses.map((a) => (
            <Line
              key={a.id}
              icon={a.fromHousehold ? Home : MapPin}
              label="address"
              title={<span style={{ whiteSpace: 'pre-line' }}>{a.formatted || 'No address yet'}</span>}
              meta={[
                a.fromHousehold ? `${c.household?.name ?? 'Household'}` : a.label,
                a.isPrimary ? 'Main' : '',
                a.isMailing ? 'Mail goes here' : '',
              ]
                .filter(Boolean)
                .join(' · ')}
              edit={a.fromHousehold ? (keepsLists ? () => setOpen({ address: a }) : undefined) : edit({ address: a })}
            />
          ))}
        </Part>
        <Part
          title={
            isPractice
              ? 'Other people here'
              : c.kind === 'organization'
                ? 'People who work here'
                : practice
                  ? 'Other work'
                  : 'Work'
          }
          icon={c.kind === 'organization' ? Building2 : Briefcase}
          onAdd={c.kind === 'person' ? edit('job') : undefined}
          add="Add a job"
          empty={!jobs.length && !others.length}
        >
          {jobs.map((j) => (
            <Line
              key={j.id}
              icon={Briefcase}
              label={`job at ${j.organizationName}`}
              title={
                <>
                  {j.jobTitle ? `${j.jobTitle} at ` : ''}
                  <Link to={`/contacts/${j.organizationId}`}>{j.organizationName}</Link>
                </>
              }
              meta={[j.isCurrent ? 'Now' : 'Before', jobDetails(j)].filter(Boolean).join(' · ')}
              edit={edit({ job: j })}
            >
              {j.description && <span className="small">{j.description}</span>}
            </Line>
          ))}
          {others.map((e) => (
            <ItemRow
              key={e.id}
              type="contact"
              id={e.contactId}
              title={e.contactName}
              meta={[e.jobTitle, e.isCurrent ? '' : 'Before'].filter(Boolean).join(' · ')}
            />
          ))}
        </Part>
        <Part
          title="Household"
          icon={Home}
          onAdd={can && keepsLists ? () => setOpen('household') : undefined}
          add={c.household ? 'Edit' : 'Set'}
          empty={!c.household}
        >
          {c.household && (
            <Line
              icon={Home}
              label="household"
              title={c.household.name}
              meta={[
                c.household.members.length
                  ? `With ${c.household.members.map((m) => m.displayName).join(', ')}`
                  : 'Just them',
                c.household.cardList ? 'Gets a holiday card' : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              {keepsLists && !c.addresses.some((a) => a.fromHousehold) && (
                <button type="button" className="link" onClick={() => setOpen('householdAddress')}>
                  <Plus aria-hidden />
                  Add the household’s mailing address
                </button>
              )}
            </Line>
          )}
        </Part>
        <Part title="Relationships" icon={Users} onAdd={edit('relationship')} add="Add" empty={!c.relationships.length}>
          {c.relationships.map((r) => (
            <Line
              key={`${r.id}:${r.derived}`}
              icon={Users}
              label={`relationship with ${r.contactName}`}
              title={
                <>
                  {r.label} <Link to={`/contacts/${r.contactId}`}>{r.contactName}</Link>
                </>
              }
              meta={[yearsOf(r.startedOn, r.endedOn), r.notes].filter(Boolean).join(' · ')}
              // A relationship is changed from the contact it was recorded on.
              edit={r.derived ? undefined : edit({ relationship: r })}
            />
          ))}
        </Part>
        {me.access.health !== 'none' && <DoctorTo contactId={c.id} name={c.displayName} isDoctor={!!c.provider} />}
        <Part title="Notes" icon={StickyNote} onAdd={edit('note')} add="Add a note" empty={!c.notesLog.length}>
          {c.notesLog.map((n) => (
            <Line
              key={n.id}
              label="note"
              title={<span style={{ whiteSpace: 'pre-wrap', fontWeight: 'normal' }}>{n.body}</span>}
              meta={[
                shortDate(n.notedOn, me.today),
                nameOf(NOTE_TYPES, n.noteType),
                n.noteType === 'follow-up'
                  ? n.status === 'closed'
                    ? 'Done'
                    : n.followUpOn
                      ? `Follow up ${dueIn(n.followUpOn, 0, me.today)}`
                      : 'To follow up'
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
              edit={edit({ note: n })}
            />
          ))}
        </Part>
        <Part title="Documents" icon={FileText} onAdd={edit('document')} add="Attach" empty={!c.documents.length}>
          {c.documents.map((d) => (
            <Line
              key={d.id}
              icon={FileText}
              label={d.title || d.documentName || 'document'}
              title={
                d.documentId ? (
                  <a href={fileHref(d.documentId)} target="_blank" rel="noreferrer noopener">
                    {d.title || d.documentName}
                  </a>
                ) : d.sourceUrl ? (
                  <a href={d.sourceUrl} target="_blank" rel="noreferrer noopener">
                    {d.title || d.sourceUrl}
                  </a>
                ) : (
                  d.title
                )
              }
              meta={[nameOf(DOCUMENT_KINDS, d.kind), d.capturedOn && shortDate(d.capturedOn, me.today), d.notes]
                .filter(Boolean)
                .join(' · ')}
              edit={edit({ document: d })}
            />
          ))}
        </Part>
        <LinkedTasks tasks={c.tasks} link={{ type: 'contact', id }} name={c.displayName} />
        {links.length > 0 && (
          <section className="card">
            <h2 style={{ padding: '14px 20px' }}>Linked to</h2>
            <hr className="hr" />
            <div className="list">
              {links.map((l) => (
                <ItemRow key={l.id} type={l.type} id={l.id} title={l.name} meta={TYPE_NAME[l.type]} />
              ))}
            </div>
          </section>
        )}
        <ItemFiles
          of={{ type: 'contact', id }}
          folder={c.folder}
          root="Contacts"
          hint="Drop files about this contact"
          showLinked={false}
        />
      </div>
      {can && (
        <div className="row wrap between">
          <button type="button" className="link" onClick={() => setOpen('merge')}>
            <GitMerge aria-hidden />
            Merge a duplicate into this
          </button>
          <button type="button" className="link danger" onClick={() => setOpen('delete')}>
            <Trash2 aria-hidden />
            Delete contact
          </button>
        </div>
      )}
      {open === 'edit' && <ContactForm contact={c} onClose={close} />}
      {open === 'tags' && <TagsForm contact={c} onClose={close} />}
      {open === 'method' && <MethodForm contact={c} onClose={close} />}
      {open === 'address' && <AddressForm contact={c} onClose={close} />}
      {open === 'householdAddress' && <AddressForm contact={c} household onClose={close} />}
      {open === 'job' && <JobForm contact={c} onClose={close} />}
      {open === 'doctor' && (
        <ContactForm
          practice={{ id: c.id, name: c.displayName, doctors: doctors.map((e) => e.contactId) }}
          onClose={close}
        />
      )}
      {open === 'note' && <NoteForm contact={c} onClose={close} />}
      {open === 'document' && <DocumentForm contact={c} onClose={close} />}
      {open === 'relationship' && <RelationshipForm contact={c} onClose={close} />}
      {open === 'household' && <HouseholdForm contact={c} onClose={close} />}
      {open === 'merge' && <MergeForm contact={c} onClose={close} />}
      {open === 'date' && <DateForm contact={c} onClose={close} />}
      {open && typeof open === 'object' && (
        <>
          {'date' in open && <DateForm contact={c} date={open.date} onClose={close} />}
          {'method' in open && <MethodForm contact={c} method={open.method} onClose={close} />}
          {'address' in open && <AddressForm contact={c} address={open.address} onClose={close} />}
          {'job' in open && <JobForm contact={c} job={open.job} onClose={close} />}
          {'note' in open && <NoteForm contact={c} note={open.note} onClose={close} />}
          {'document' in open && <DocumentForm contact={c} doc={open.document} onClose={close} />}
          {'relationship' in open && <RelationshipForm contact={c} relationship={open.relationship} onClose={close} />}
        </>
      )}
      {picked && (
        <PhotoCrop
          key={`${picked.name}:${picked.lastModified}:${picked.size}`}
          file={picked}
          onClose={() => setPicked(null)}
          onSave={(imageBase64) =>
            act('contacts.set_photo', { id, imageBase64 }).then(
              () => {
                toast('Photo saved');
                return true;
              },
              (e: unknown) => {
                toast(errorText(e), { bad: true });
                return false;
              },
            )
          }
        />
      )}
      {open === 'delete' && (
        <Confirm
          files={!!c.folder}
          title={`Delete ${c.displayName}`}
          action="Delete"
          onClose={close}
          onConfirm={async (files) => {
            // First, so a doctor who can't be deleted is still here, with the reason.
            await act('contacts.delete', { id, files });
            toast('Contact deleted');
            await nav('/contacts');
          }}
        >
          Their dates, notes and ways to reach them go too. Their tasks stay on your lists.
        </Confirm>
      )}
    </div>
  );
}
const kindOf = (c: Listed) =>
  c.providerKind ? (TYPES[c.providerKind] ?? '') : c.kind === 'organization' ? 'Organization' : 'Person';
const workOf = (c: Listed) => (c.jobTitle && c.employer ? `${c.jobTitle} at ${c.employer}` : (c.employer ?? ''));
const nextOf = (c: Listed, today: string) =>
  c.nextDate &&
  `${c.nextDate.kind === 'other' ? c.nextDate.label : (DATE_KIND_NAME[c.nextDate.kind] ?? c.nextDate.kind)} ${shortDate(c.nextDate.on, today)}`;
const OnlyYou = () => (
  <span className="row">
    <Lock aria-hidden style={{ width: 14 }} />
    Only you
  </span>
);
const contactColumns = (today: string): Column<Listed>[] => [
  {
    name: 'Name',
    by: (c) => c.displayName,
    cell: (c) => (
      <span className="row">
        <Avatar name={c.displayName} photo={c.hasPhoto && c.id} />
        <Link className="title" to={`/contacts/${c.id}`}>
          {c.displayName}
        </Link>
        {c.isFavorite && <Star aria-label="Favorite" style={{ width: 14 }} fill="currentColor" />}
        {c.visibility === 'only_me' && <Lock aria-label="Only you" style={{ width: 14 }} />}
      </span>
    ),
  },
  { name: 'Kind', by: kindOf, cell: kindOf },
  { name: 'Phone', by: (c) => c.phone, cell: (c) => c.phone && <a href={`tel:${c.phone}`}>{c.phone}</a> },
  { name: 'Email', by: (c) => c.email, cell: (c) => c.email && <a href={`mailto:${c.email}`}>{c.email}</a> },
  { name: 'City', by: (c) => c.city, cell: (c) => c.city },
  { name: 'Works at', by: workOf, cell: workOf },
  { name: 'Household', by: (c) => c.household, cell: (c) => c.household },
  { name: 'Next date', by: (c) => c.nextDate?.on ?? null, cell: (c) => nextOf(c, today) },
];
export default function Contacts() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    [view, setView] = useState<'all' | 'shared' | 'private'>('all'),
    [tag, setTag] = useState(''),
    [kind, setKind] = useState<'' | 'person' | 'organization'>(''),
    [favorites, setFavorites] = useState(false),
    [doctors, setDoctors] = useState(false),
    [archived, setArchived] = useState(false),
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    wide = useWide(),
    [layout, setLayout] = useKept('contacts', LAYOUTS, 'list'),
    table = wide && layout === 'table' && !id,
    [adding, setAdding] = useState(false);
  const { pages, error, more } = useActionPages(
      'contacts.list',
      {
        view,
        favorites,
        doctors,
        status: archived ? 'archived' : 'active',
        ...(tag ? { tag } : {}),
        ...(kind ? { kind } : {}),
        ...(search ? { search } : {}),
      },
      (p) => p.contacts.length,
      { all: table },
    ),
    data = pages?.[0],
    contacts = pages?.flatMap((p) => p.contacts) ?? [],
    soon = useAction('dates.upcoming', { days: 60 }, !wide).data?.slice(0, 3) ?? [];
  const canAdd = me.access.shared_contacts === 'all' || me.access.private_contacts === 'own';
  const filtered = !!(search || tag || kind || favorites || doctors || archived || view !== 'all');
  const head = (
    <PageHead title="Contacts" sub={data ? plural(data.total, 'contact') : ' '}>
      {canAdd && (
        <button type="button" className="btn primary" onClick={() => setAdding(true)}>
          <Plus aria-hidden />
          Add contact
        </button>
      )}
    </PageHead>
  );
  const which = (
    <Segmented
      label="Which contacts"
      value={view}
      onChange={setView}
      options={[
        ['all', 'All'],
        ['shared', 'Shared'],
        ['private', 'Private'],
      ]}
    />
  );
  const kinds = (
    <select
      className="input slim"
      aria-label="People or organizations"
      value={kind}
      onChange={(e) => setKind(e.target.value as typeof kind)}
    >
      <option value="">People and organizations</option>
      <option value="person">People</option>
      <option value="organization">Organizations</option>
    </select>
  );
  const tags = (data?.tags.length ?? 0) > 0 && (
    <Choose
      className="slim"
      label="Tag"
      value={tag}
      onChange={setTag}
      options={[['', 'Any tag'], ...data!.tags.map((t) => [t.key, t.label] as const)]}
    />
  );
  const checks = (
    <>
      <label className="row small">
        <input type="checkbox" checked={favorites} onChange={(e) => setFavorites(e.target.checked)} />
        Favorites
      </label>
      {me.access.health !== 'none' && (
        <label className="row small">
          <input type="checkbox" checked={doctors} onChange={(e) => setDoctors(e.target.checked)} />
          Doctors
        </label>
      )}
      <label className="row small">
        <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />
        Archived
      </label>
    </>
  );
  const none = (
    <Empty icon={Users} title={filtered ? 'No contacts match' : 'No contacts yet'}>
      Family, friends, the dentist, the plumber, and the places they work.
    </Empty>
  );
  const add = adding && (
    <ContactForm
      onClose={(made) => {
        setAdding(false);
        if (made) void nav(`/contacts/${made}`);
      }}
    />
  );
  let page: ReactNode;
  if (table)
    page = (
      <>
        {head}
        <div className="row wrap tools">
          <LayoutSwitch value={layout} onChange={setLayout} />
          {which}
          {kinds}
          {tags}
          {checks}
          <SearchBox label="Search contacts" value={q} onChange={setQ} />
        </div>
        {error && <Problem error={error} />}
        {!data && !error && <Loading />}
        {data &&
          (contacts.length ? (
            <>
              <SortTable label="Contacts" columns={contactColumns(me.today)} rows={contacts} start="Name" />
              {error && <ShowMore more={more} />}
            </>
          ) : (
            <div className="card">{none}</div>
          ))}
      </>
    );
  const lines = contacts.map((c) => (
    <Link key={c.id} className="line tall" to={`/contacts/${c.id}`} aria-current={c.id === id ? 'true' : undefined}>
      <Avatar name={c.displayName} photo={c.hasPhoto && c.id} />
      <span className="grow">
        <span className="title">{c.displayName}</span>
        <span className="meta">
          {[
            c.kind === 'person' && !c.providerKind ? '' : kindOf(c),
            c.doctorCount ? plural(c.doctorCount, 'doctor') : '',
            c.practice ?? (workOf(c) || (c.phone ?? c.email ?? '')),
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      {c.isFavorite && <Star aria-label="Favorite" fill="currentColor" />}
      {c.visibility === 'only_me' && <Lock aria-label="Only you" />}
      {c.nextDate && c.nextDate.daysUntil <= 60 && <span className="meta">{nextOf(c, me.today)}</span>}
    </Link>
  ));
  const cards = (
    <div className="list">
      {contacts.map((c) => (
        <Link
          key={c.id}
          className="item"
          to={`/contacts/${c.id}`}
          aria-current={c.id === id ? 'true' : undefined}
          style={c.id === id ? { background: 'var(--sunken)' } : {}}
        >
          <Avatar name={c.displayName} photo={c.hasPhoto && c.id} size="md" />
          <span className="grow" style={{ minWidth: 0 }}>
            <span className="title row">
              {c.displayName}
              {c.isFavorite && <Star aria-label="Favorite" style={{ width: 14 }} fill="currentColor" />}
            </span>
            <span className="meta">
              {[
                c.providerKind ? TYPES[c.providerKind] : c.kind === 'organization' ? 'Organization' : '',
                c.doctorCount ? plural(c.doctorCount, 'doctor') : '',
                c.practice ?? workOf(c),
                c.phone ?? c.email ?? '',
                c.city ?? '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
          <span style={{ textAlign: 'right' }} className="meta">
            {c.nextDate && <span style={{ display: 'block' }}>{nextOf(c, me.today)}</span>}
            {c.visibility === 'only_me' && <OnlyYou />}
          </span>
        </Link>
      ))}
    </div>
  );
  page ??= (
    <Panes
      label="Contacts"
      open={id}
      head={
        <>
          {head}
          {wide ? (
            <>
              <div className="row wrap">
                {which}
                <LayoutSwitch value={layout} onChange={setLayout} />
              </div>
              <div className="row pair">
                {kinds}
                {tags}
              </div>
              <SearchBox label="Search contacts" value={q} onChange={setQ} />
              <div className="row wrap">{checks}</div>
            </>
          ) : (
            <div className="stack lg">
              {soon.length > 0 && (
                <section className="stack">
                  <SectionHead title="Coming up">
                    <Link className="link" to="/calendar">
                      All dates
                    </Link>
                  </SectionHead>
                  <div
                    className="cards"
                    style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))' }}
                  >
                    {soon.map((d) => (
                      <Link key={d.id} className="card row" style={{ padding: 14 }} to={`/contacts/${d.contactId}`}>
                        <Avatar name={d.contactName} photo={d.hasPhoto && d.contactId} size="md" />
                        <span>
                          <span className="title">{dateTitle(d)}</span>
                          <span className="meta">{dueIn(d.on, d.daysUntil, me.today)}</span>
                        </span>
                      </Link>
                    ))}
                  </div>
                </section>
              )}
              <div className="stack">
                <div className="row wrap">
                  {which}
                  {kinds}
                  {tags}
                  {checks}
                </div>
                <SearchBox label="Search contacts" value={q} onChange={setQ} />
                <p className="row meta">
                  <Lock aria-hidden />
                  Private contacts are visible only to the person who added them.
                </p>
              </div>
            </div>
          )}
        </>
      }
      list={
        <>
          {error && <Problem error={error} />}
          {!data && !error && <Loading />}
          {data && <div className={wide ? '' : 'card'}>{contacts.length ? (wide ? lines : cards) : none}</div>}
          <ShowMore more={more} />
        </>
      }
      side={id && <ContactSide key={id} id={id} />}
    >
      {id ? <ContactPanel key={id} id={id} /> : <ContactsOverview />}
    </Panes>
  );
  // The form keeps its place whatever is behind it, so it isn't emptied when the window changes size.
  return (
    <>
      {page}
      {add}
    </>
  );
}

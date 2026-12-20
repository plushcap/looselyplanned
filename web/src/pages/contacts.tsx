import type { ActionInput, ActionOutput } from '@lp/server/api';
import { Bell, Camera, Check, ListTodo, Lock, Mail, Pencil, Phone, Plus, Trash2, Users } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ItemFiles } from '../files.tsx';
import { errorText, useAct, useAction, useActionPages, useDo, useMe } from '../lib/api.ts';
import { dueIn, inDays, ordinal, plural, shortDate } from '../lib/format.ts';
import {
  Avatar,
  Back,
  Confirm,
  Empty,
  FormDialog,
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
  toast,
  usePeople,
  useSettled,
  type FieldSpec,
} from '../ui.tsx';
import { DATE_ICON, dateTitle } from './home.tsx';
import { LinkedTasks } from './tasks.tsx';

type Contact = ActionOutput<'contacts.get'>;
type ContactDate = Contact['dates'][number];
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
function ContactForm({
  id,
  initial,
  onClose,
}: {
  id?: string;
  initial?: Record<string, unknown>;
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    { access } = useMe();
  const shared = access.shared_contacts === 'all',
    own = access.private_contacts === 'own';
  const fields: FieldSpec[] = [
    { name: 'name', label: 'Name', required: true, max: 100 },
    { name: 'category', label: 'Category', max: 40, half: true, placeholder: 'Family, Doctor, Plumber' },
    { name: 'detail', label: 'In a few words', max: 200, half: true, placeholder: 'Josh’s grandmother' },
    { name: 'phones', label: 'Phone numbers', type: 'lines', half: true, help: 'One on each line' },
    { name: 'emails', label: 'Email addresses', type: 'lines', half: true, help: 'One on each line' },
    { name: 'address', label: 'Address', max: 500 },
    {
      name: 'visibility',
      label: 'Who can see it',
      type: 'select',
      options: [
        ...(shared ? [['everyone', 'Everyone in the household'] as const] : []),
        ...(own ? [['only_me', 'Only me'] as const] : []),
      ],
    },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  return (
    <FormDialog
      title={id ? 'Edit contact' : 'Add a contact'}
      submit={id ? 'Save' : 'Add contact'}
      onClose={() => onClose()}
      fields={fields}
      initial={initial ?? {}}
      onSubmit={async (v) => {
        if (id) await act('contacts.update', { id, ...v });
        else {
          const r = await act('contacts.create', v as ActionInput<'contacts.create'>);
          onClose(r.id);
        }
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
  const fields: FieldSpec[] = [
    ...(date
      ? []
      : [
          {
            name: 'kind',
            label: 'What is it',
            type: 'select',
            options: [
              ['birthday', 'Birthday'],
              ['anniversary', 'Anniversary'],
              ['custom', 'Another date'],
            ],
          } satisfies FieldSpec,
        ]),
    { name: 'label', label: 'Name it', max: 80, required: true, when: (v) => (date?.kind ?? v['kind']) === 'custom' },
    { name: 'month', label: 'Month', type: 'select', options: MONTHS.map((m, i) => [String(i + 1), m]), half: true },
    { name: 'day', label: 'Day', type: 'number', required: true, half: true },
    { name: 'year', label: 'Year, if you know it', type: 'number', half: true },
    {
      name: 'partnerName',
      label: 'With',
      max: 120,
      half: true,
      when: (v) => (date?.kind ?? v['kind']) === 'anniversary',
    },
    { name: 'dayOfNudge', label: 'Remind me on the day, with a message ready to send', type: 'check' },
    {
      name: 'remindDaysBefore',
      label: 'Also remind this many days before',
      type: 'number',
      help: 'Leave it empty for none.',
    },
    ...(contact.visibility === 'everyone'
      ? [
          {
            name: 'remindMemberIds',
            label: 'Who to remind',
            type: 'people',
            help: 'Choose nobody to remind whoever added this contact.',
          } satisfies FieldSpec,
        ]
      : []),
    { name: 'taskTitle', label: 'Make a task each year', max: 200, placeholder: 'Send a card' },
    {
      name: 'taskLeadDays',
      label: 'Days before to add it',
      type: 'number',
      half: true,
      when: (v) => !!v['taskTitle'],
      required: true,
    },
    {
      name: 'taskAssigneeId',
      label: 'For',
      type: 'select',
      half: true,
      options: people.map((p) => [p.id, p.name]),
      when: (v) => !!v['taskTitle'],
    },
  ];
  return (
    <FormDialog
      title={date ? `Edit ${date.kind === 'custom' ? date.label : date.kind}` : `Add a date for ${contact.name}`}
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
              kind: contact.dates.some((d) => d.kind === 'birthday') ? 'custom' : 'birthday',
              dayOfNudge: /^(family|friends?)$/i.test(contact.category),
              taskLeadDays: 10,
              taskAssigneeId: me.member.id,
            }
      }
      intro={
        date && (
          <button
            type="button"
            className="link danger"
            onClick={() => void go('contacts.remove_date', { id: date.id }, 'Date removed').then(onClose)}
          >
            <Trash2 aria-hidden />
            Remove this date
          </button>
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
    I = DATE_ICON[d.kind]!,
    n = d.next;
  const about = [
    n?.turning
      ? d.kind === 'birthday'
        ? `Turns ${n.turning}`
        : d.kind === 'anniversary'
          ? `${ordinal(n.turning)} year`
          : plural(n.turning, 'year')
      : '',
    n && inDays(n.daysUntil),
    d.partnerName && `with ${d.partnerName}`,
    d.year && (d.kind === 'birthday' ? `born ${d.year}` : `since ${d.year}`),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="top">
      <Tile icon={I} tint="rose" />
      <div className="grow stack sm" style={{ gap: 4 }}>
        <div className="row between">
          <span className="strong">
            {d.kind === 'custom' ? d.label : d.kind === 'birthday' ? 'Birthday' : 'Anniversary'}
          </span>
          <span>{n ? shortDate(n.on, today) : ''}</span>
        </div>
        <span className="meta">{about}</span>
        {d.dayOfNudge && (
          <span className="row small">
            <Bell aria-hidden style={{ width: 16 }} />A nudge on the day, with a message
          </span>
        )}
        {d.remindDaysBefore !== null && d.remindDaysBefore > 0 && (
          <span className="row small">
            <Bell aria-hidden style={{ width: 16 }} />A reminder {plural(d.remindDaysBefore, 'day')} before
          </span>
        )}
        {d.taskTitle && (
          <span className="row small">
            <ListTodo aria-hidden style={{ width: 16 }} />
            {plural(d.taskLeadDays ?? 0, 'day')} before: “{d.taskTitle}” for{' '}
            {people.find((p) => p.id === d.taskAssigneeId)?.name ?? 'whoever added this'}
          </span>
        )}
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
        <button
          type="button"
          className="icon-btn"
          aria-label={`Edit ${d.kind === 'custom' ? d.label : d.kind}`}
          onClick={edit}
        >
          <Pencil aria-hidden />
        </button>
      )}
    </div>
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
    [open, setOpen] = useState<'edit' | 'delete' | 'date' | ContactDate | null>(null);
  if (!c || c.id !== id)
    return error ? (
      <div className="stack">
        <Back to="/contacts">Contacts</Back>
        <Problem error={error} />
      </div>
    ) : (
      <Loading />
    );
  const can = c.visibility === 'everyone' ? me.access.shared_contacts === 'all' : true,
    links = [
      ...c.trips.map((x) => ({ type: 'trip', ...x })),
      ...c.projects.map((x) => ({ type: 'project', ...x })),
      ...c.purchases.map((x) => ({ type: 'purchase', ...x })),
    ];
  return (
    <div className="stack">
      <Back to="/contacts">Contacts</Back>
      <section className="card clip" aria-label={c.name}>
        <div className="stack" style={{ padding: 20 }}>
          <div className="row" style={{ gap: 16 }}>
            <Avatar key={c.updatedAt} name={c.name} photo={c.hasPhoto && c.id} size="lg" />
            <div>
              <h2>{c.name}</h2>
              <p className="meta">{[c.category, c.detail].filter(Boolean).join(' · ')}</p>
            </div>
          </div>
          <div className="row wrap">
            {c.phones[0] && (
              <a className="btn" href={`tel:${c.phones[0]}`}>
                <Phone aria-hidden />
                Call
              </a>
            )}
            {c.emails[0] && (
              <a className="btn" href={`mailto:${c.emails[0]}`}>
                <Mail aria-hidden />
                Email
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
        <dl className="kv lines">
          {c.phones.map((p) => (
            <div key={p}>
              <dt>Phone</dt>
              <dd>
                <a href={`tel:${p}`}>{p}</a>
              </dd>
            </div>
          ))}
          {c.emails.map((e) => (
            <div key={e}>
              <dt>Email</dt>
              <dd>
                <a href={`mailto:${e}`}>{e}</a>
              </dd>
            </div>
          ))}
          {c.address && (
            <div>
              <dt>Address</dt>
              <dd>{c.address}</dd>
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
        <hr className="hr" />
        <div style={{ padding: '20px 0 0' }}>
          <h3 className="overline" style={{ padding: '0 20px' }}>
            Important dates
          </h3>
          {c.dates.length > 0 && (
            <div className="list">
              {c.dates.map((d) => (
                <DateCard key={d.id} d={d} edit={can ? () => setOpen(d) : undefined} />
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
      <LinkedTasks tasks={c.tasks} link={{ type: 'contact', id }} name={c.name} />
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
      <ItemFiles of={{ type: 'contact', id }} folder={c.folder} root="Contacts" hint="Drop files about this person" />
      {can && (
        <button type="button" className="link danger" onClick={() => setOpen('delete')}>
          <Trash2 aria-hidden />
          Delete contact
        </button>
      )}
      {open === 'edit' && <ContactForm id={id} initial={c} onClose={() => setOpen(null)} />}
      {open === 'date' && <DateForm contact={c} onClose={() => setOpen(null)} />}
      {open && typeof open === 'object' && <DateForm contact={c} date={open} onClose={() => setOpen(null)} />}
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
          title={`Delete ${c.name}`}
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async (files) => {
            await nav('/contacts');
            await go('contacts.delete', { id, files }, 'Contact deleted');
          }}
        >
          Their dates go too. Their tasks stay on your lists.
        </Confirm>
      )}
    </div>
  );
}
export default function Contacts() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    [view, setView] = useState<'all' | 'shared' | 'private'>('all'),
    [category, setCategory] = useState(''),
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    [adding, setAdding] = useState(false);
  const { pages, error, more } = useActionPages(
      'contacts.list',
      { view, ...(category ? { category } : {}), ...(search ? { search } : {}) },
      (p) => p.contacts.length,
    ),
    data = pages?.[0],
    contacts = pages?.flatMap((p) => p.contacts) ?? [],
    soon = useAction('dates.upcoming', { days: 60 }).data?.slice(0, 3) ?? [];
  const canAdd = me.access.shared_contacts === 'all' || me.access.private_contacts === 'own';
  return (
    <>
      <PageHead title="Contacts" sub={data ? plural(data.total, 'contact') : ' '}>
        {canAdd && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add contact
          </button>
        )}
      </PageHead>
      <div className={`split panel ${id ? 'open' : ''}`}>
        <div className="stack lg">
          {soon.length > 0 && (
            <section className="stack">
              <SectionHead title="Coming up">
                <Link className="link" to="/calendar">
                  All dates
                </Link>
              </SectionHead>
              <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))' }}>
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
              {(data?.categories.length ?? 0) > 0 && (
                <select
                  className="input slim"
                  aria-label="Category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  <option value="">Any category</option>
                  {data!.categories.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              )}
            </div>
            <SearchBox label="Search contacts" value={q} onChange={setQ} />
            <p className="row meta">
              <Lock aria-hidden />
              Private contacts are visible only to the person who added them.
            </p>
            {error && <Problem error={error} />}
            {!data && !error && <Loading />}
            {data && (
              <div className="card">
                {contacts.length ? (
                  <div className="list">
                    {contacts.map((c) => (
                      <Link
                        key={c.id}
                        className="item"
                        to={`/contacts/${c.id}`}
                        aria-current={c.id === id ? 'true' : undefined}
                        style={c.id === id ? { background: 'var(--sunken)' } : {}}
                      >
                        <Avatar name={c.name} photo={c.hasPhoto && c.id} size="md" />
                        <span className="grow">
                          <span className="title">{c.name}</span>
                          <span className="meta">{[c.category, c.phones[0]].filter(Boolean).join(' · ')}</span>
                        </span>
                        <span style={{ textAlign: 'right' }} className="meta">
                          {c.nextDate && (
                            <span style={{ display: 'block' }}>
                              {c.nextDate.kind === 'custom'
                                ? c.nextDate.label
                                : c.nextDate.kind === 'birthday'
                                  ? 'Birthday'
                                  : 'Anniversary'}{' '}
                              {shortDate(c.nextDate.on, me.today)}
                            </span>
                          )}
                          {c.visibility === 'only_me' && (
                            <span className="row" style={{ justifyContent: 'flex-end' }}>
                              <Lock aria-hidden style={{ width: 14 }} />
                              Only you
                            </span>
                          )}
                        </span>
                      </Link>
                    ))}
                  </div>
                ) : (
                  <Empty
                    icon={Users}
                    title={search || category || view !== 'all' ? 'No contacts match' : 'No contacts yet'}
                  >
                    Family, friends, the dentist, the plumber.
                  </Empty>
                )}
              </div>
            )}
            <ShowMore more={more} />
          </div>
        </div>
        {id && <ContactPanel key={id} id={id} />}
      </div>
      {adding && (
        <ContactForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(`/contacts/${made}`);
          }}
        />
      )}
    </>
  );
}

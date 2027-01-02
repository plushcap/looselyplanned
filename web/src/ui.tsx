import type { ActionOutput, Chip as ChipData } from '@lp/server/api';
import { everyText, mi, type RepeatRule } from '@lp/shared';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Boxes,
  Car,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUp,
  CircleAlert,
  Equal,
  DoorOpen,
  FileText,
  Folder as FolderIcon,
  GripVertical,
  Hourglass,
  House,
  Layers,
  Map as MapIcon,
  Receipt,
  Repeat,
  Search,
  Settings,
  SquareCheck,
  User,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Link, useNavigate } from 'react-router';
import { call, errorText, useDo, useMe } from './lib/api.ts';
import { Choose, Picker, type PickFrom } from './picker.tsx';
import { thingPath } from './lib/things.ts';
import { useWide } from './lib/layout.ts';
import { dueText, fromCents, initials, shortDate, toCents } from './lib/format.ts';

// ── Notices ──────────────────────────────────────────────────────────────────────────
interface Notice {
  id: number;
  text: string;
  bad?: boolean | undefined;
  undo?: (() => void) | undefined;
}
let notices: Notice[] = [],
  nextId = 1;
const watchers = new Set<() => void>();
const setNotices = (n: Notice[]): void => {
  notices = n;
  watchers.forEach((w) => w());
};
export function toast(text: string, o: { bad?: boolean; undo?: () => void } = {}): void {
  const n = { id: nextId++, text, ...o };
  setNotices([...notices.slice(-2), n]);
  setTimeout(() => setNotices(notices.filter((x) => x.id !== n.id)), o.bad || o.undo ? 8000 : 4000);
}
export const errorToast = (e: unknown): void => toast(errorText(e), { bad: true });
export function Toasts() {
  const list = useSyncExternalStore(
    (w) => {
      watchers.add(w);
      return () => watchers.delete(w);
    },
    () => notices,
  );
  return (
    <div className="toasts" role="status">
      {list.map((n) => (
        <div className="toast" key={n.id}>
          {n.bad && <CircleAlert aria-hidden />}
          <span>{n.text}</span>
          {n.undo && (
            <button
              type="button"
              onClick={() => {
                n.undo!();
                setNotices(notices.filter((x) => x.id !== n.id));
              }}
            >
              Undo
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ── Small parts ──────────────────────────────────────────────────────────────────────
export const TINTS = ['plum', 'rose', 'amber', 'green', 'coral'] as const;
export type Tint = (typeof TINTS)[number] | 'quiet';
export const tintOf = (name: string): number => [...name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 5;
/** The color that goes with a person wherever they show. */
export const tintName = (name: string, tint?: number | null): Tint => TINTS[tint ?? tintOf(name)] ?? 'plum';
export function Avatar({
  name,
  tint,
  photo,
  size = '',
}: {
  name: string;
  tint?: number | null | undefined;
  photo?: string | number | false | undefined;
  size?: '' | 'md' | 'lg';
}) {
  return (
    <span className={`avatar ${size} t-${tintName(name, tint)}`} title={name}>
      {photo ? (
        <img src={`/api/contacts/${photo}/photo${size === 'lg' ? '' : '?size=small'}`} alt="" />
      ) : (
        <span aria-hidden>{size ? initials(name) : initials(name)[0]}</span>
      )}
      <span className="sr">{name}</span>
    </span>
  );
}
export const Avatars = ({ people }: { people: { id: string; name: string; tint: number }[] }) => (
  <span className="avatars">
    {people.map((p) => (
      <Avatar key={p.id} {...p} />
    ))}
  </span>
);
export const Badge = ({
  tint = 'quiet',
  icon: I,
  children,
}: {
  tint?: Tint;
  icon?: LucideIcon;
  children: ReactNode;
}) => (
  <span className={`badge t-${tint}`}>
    {I && <I aria-hidden />}
    {children}
  </span>
);
export const Tile = ({ icon: I, tint = 'quiet', big }: { icon: LucideIcon; tint?: Tint; big?: boolean }) => (
  <span className={`tile t-${tint} ${big ? 'lg' : ''}`}>
    <I aria-hidden />
  </span>
);
export const Loading = () => (
  <p className="muted" role="status">
    Loading…
  </p>
);
export const Problem = ({ error }: { error: unknown }) => (
  <div className="note t-rose" role="alert">
    <CircleAlert aria-hidden />
    <div>{errorText(error)}</div>
  </div>
);
export const Empty = ({ icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) => (
  <div className="empty">
    <Tile icon={icon} />
    <p className="strong">{title}</p>
    {children && <div className="muted">{children}</div>}
  </div>
);
export const Back = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link className="back" to={to}>
    <ChevronLeft aria-hidden />
    {children}
  </Link>
);
export function PageHead({
  title,
  sub,
  big,
  second,
  children,
}: {
  title: string;
  sub?: ReactNode;
  big?: boolean;
  /** What is open beside it has the page's heading. */
  second?: boolean;
  children?: ReactNode;
}) {
  useEffect(() => {
    if (!second) document.title = `${title} · Loosely Planned`;
  }, [title, second]);
  return (
    <div className="page-head">
      <div>
        {second ? <h2>{title}</h2> : <h1 className={big ? 'big' : ''}>{title}</h1>}
        {sub && <p className="meta">{sub}</p>}
      </div>
      {children && <div className="row wrap">{children}</div>}
    </div>
  );
}
export const SectionHead = ({
  title,
  sub,
  gear,
  children,
}: {
  title: string;
  sub?: ReactNode;
  /** A tab's settings, on the first heading of the tab: always at its top right, on a phone too. */
  gear?: ReactNode;
  children?: ReactNode;
}) => (
  <div className={`row between ${gear ? 'geared' : 'wrap'}`}>
    <div>
      <h2>{title}</h2>
      {sub && <p className="meta">{sub}</p>}
    </div>
    {children}
    {gear}
  </div>
);
/** What a tab lets a person set, out of the way of what they come to it for: opens a dialog with it. */
export const GearButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" className="icon-btn" aria-label={label} title={label} onClick={onClick}>
    <Settings aria-hidden />
  </button>
);
/** Categories in their order, with buttons to move, change and delete them for whoever may. */
export function RankedList<T extends { id: string; name: string }>({
  items,
  can,
  mayEmpty,
  icon,
  meta,
  onMove,
  onEdit,
  onDelete,
}: {
  items: T[];
  can: boolean;
  /** Whether the last one can be deleted. */
  mayEmpty?: boolean;
  icon?: (item: T) => ReactNode;
  meta: (item: T) => ReactNode;
  /** Put it just after another, or first. */
  onMove: (id: string, after: string | null) => void;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div className="card list flush">
      {items.map((c, i) => (
        <div key={c.id} className="wrap">
          {can && (
            <span className="row" style={{ gap: 0 }}>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Move ${c.name} up`}
                disabled={i === 0}
                onClick={() => onMove(c.id, items[i - 2]?.id ?? null)}
              >
                <ArrowUp aria-hidden />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Move ${c.name} down`}
                disabled={i === items.length - 1}
                onClick={() => onMove(c.id, items[i + 1]!.id)}
              >
                <ArrowDown aria-hidden />
              </button>
            </span>
          )}
          {icon?.(c)}
          <span className="grow" style={{ minWidth: 110 }}>
            <span className="title">{c.name}</span>
            <span className="meta">{meta(c)}</span>
          </span>
          {can && (
            <span className="row">
              <button type="button" className="link" aria-label={`Edit ${c.name}`} onClick={() => onEdit(c.id)}>
                Edit
              </button>
              {(mayEmpty || items.length > 1) && (
                <button
                  type="button"
                  className="link danger"
                  aria-label={`Delete ${c.name}`}
                  onClick={() => onDelete(c.id)}
                >
                  Delete
                </button>
              )}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
export const Progress = ({ value, of, label }: { value: number; of: number; label: string }) => (
  <div className="row">
    <div className="progress" aria-hidden>
      <i style={{ width: `${of ? Math.min(100, (value / of) * 100) : 0}%` }} />
    </div>
    <span className="meta">{label}</span>
  </div>
);
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button
          type="button"
          key={v}
          aria-pressed={v === value}
          onClick={() => {
            if (v !== value) onChange(v);
          }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
/** One tab of a `Folder`. With a place to go it is a link, else a button. */
export interface FolderTab<T extends string> {
  id: T;
  name: string;
  icon?: ReactNode;
  to?: string;
}
/**
 * The sections of a page, with the open one's contents: the tabs of a file folder, or on a phone a list to pick from.
 * `sub` is for one inside another, in a color of its own.
 */
export function Folder<T extends string>({
  label,
  value,
  tabs,
  onChange,
  sub,
  className = '',
  children,
}: {
  label: string;
  value: T;
  tabs: readonly FolderTab<T>[];
  sub?: boolean;
  onChange?: (id: T) => void;
  className?: string;
  children: ReactNode;
}) {
  const strip = useRef<HTMLDivElement>(null),
    base = useId(),
    wide = useWide(),
    nav = useNavigate(),
    at = tabs.findIndex((t) => t.id === value),
    links = tabs.some((t) => t.to !== undefined);
  const [fits, setFits] = useState(true),
    tabbed = wide && fits;
  // Tabs that don't all fit in the window are a list too, so none is ever out of sight. The strip stays, unseen, to
  // measure when they fit again.
  useLayoutEffect(() => {
    const row = strip.current;
    if (!row) return;
    const measure = () => setFits(row.scrollWidth <= row.clientWidth),
      size = new ResizeObserver(measure);
    measure();
    for (const e of [row, ...row.children]) size.observe(e);
    return () => size.disconnect();
  }, [wide, tabs.length]);
  const open = (n: number) => {
    const t = tabs[n];
    if (t?.to !== undefined) void nav(t.to);
    else if (t) onChange?.(t.id);
  };
  const list = !tabbed && (
    <select
      className="input folder-pick no-print"
      aria-label={label}
      value={at}
      onChange={(e) => open(Number(e.target.value))}
    >
      {at < 0 && (
        <option value={-1} disabled>
          Choose
        </option>
      )}
      {tabs.map((t, n) => (
        <option key={t.id} value={n}>
          {t.name}
        </option>
      ))}
    </select>
  );
  const kind = `folder-tabs no-print ${tabbed ? '' : 'unseen'}`;
  let row: ReactNode = null;
  if (wide && links)
    row = (
      <nav className={kind} aria-label={label}>
        <div ref={strip}>
          {tabs.map((t) => (
            <Link key={t.id} to={t.to ?? ''} aria-current={t.id === value ? 'page' : undefined}>
              {t.icon}
              {t.name}
            </Link>
          ))}
        </div>
      </nav>
    );
  else if (wide)
    row = (
      <div className={kind}>
        <div
          ref={strip}
          role="tablist"
          aria-label={label}
          onKeyDown={(e) => {
            const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
            if (!by) return;
            const next = (at + by + tabs.length) % tabs.length;
            open(next);
            (e.currentTarget.children[next] as HTMLElement).focus();
          }}
        >
          {tabs.map((t) => (
            <button
              type="button"
              role="tab"
              key={t.id}
              id={`${base}-${t.id}`}
              aria-controls={`${base}-panel`}
              aria-selected={t.id === value}
              tabIndex={t.id === value ? 0 : -1}
              onClick={() => onChange?.(t.id)}
            >
              {t.icon}
              {t.name}
            </button>
          ))}
        </div>
      </div>
    );
  return (
    <div className={`folder ${sub ? 'sub' : ''}`}>
      {list}
      {row}
      <div
        className={`${tabbed ? 'folder-body' : ''} ${className}`}
        {...(tabbed && !links ? { role: 'tabpanel', id: `${base}-panel`, 'aria-labelledby': `${base}-${value}` } : {})}
      >
        {children}
      </div>
    </div>
  );
}
export function SearchBox({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="search">
      <span className="sr">{label}</span>
      <Search aria-hidden />
      <input
        className="input"
        type="search"
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
export const ShowMore = ({ more }: { more: (() => void) | undefined }) =>
  more ? (
    <button type="button" className="btn" onClick={more}>
      Show more
    </button>
  ) : null;
/** Text being edited. A newer value from the server replaces it only where nobody has typed. */
export function useDraft(from: string | undefined): [string, (v: string) => void] {
  const [value, set] = useState(from ?? ''),
    seen = useRef(from ?? '');
  useEffect(() => {
    if (from === undefined || from === seen.current) return;
    const was = seen.current;
    seen.current = from;
    set((now) => (now === was ? from : now));
  }, [from]);
  return [value, set];
}
/** The value, once typing has paused. */
export function useSettled<T>(value: T, ms = 250): T {
  const [v, set] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => set(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ── Where things live ────────────────────────────────────────────────────────────────
export const TYPE_ICON: Record<string, LucideIcon> = {
  task: SquareCheck,
  project: Layers,
  trip: MapIcon,
  contact: User,
  person: User,
  purchase: Receipt,
  auto: Car,
  routine: Wrench,
  history: Wrench,
  house: House,
  stuff: Boxes,
  room: DoorOpen,
  document: FileText,
  folder: FolderIcon,
};
export const TYPE_NAME: Record<string, string> = {
  task: 'Task',
  project: 'Project',
  trip: 'Trip',
  contact: 'Contact',
  person: 'Family',
  purchase: 'Purchase',
  auto: 'Car',
  routine: 'Routine maintenance',
  history: 'Work that was done',
  house: 'House',
  stuff: 'Stuff',
  room: 'Room',
  document: 'Document',
  folder: 'Folder',
};
export const fileHref = (id: string): string => `/api/files/${id}?view`;
const PATH: Record<string, string> = {
  task: '/tasks',
  project: '/projects',
  trip: '/trips',
  contact: '/contacts',
  person: '/family',
  purchase: '/purchases',
  auto: '/autos',
  house: '/house',
  stuff: '/stuff',
  folder: '/documents',
  visit: '/healthcare/visits',
};
/** What an item is part of, when it has no page of its own. */
interface Within {
  of?: ChipData['of'] | null;
}
/** Where an item is. What is part of a car, a house or other stuff is on its page. */
export const pathOf = (type: string, id: string, { of }: Within = {}): string =>
  of ? thingPath(of.type, of.id, type === 'room' ? 'rooms' : 'maintenance', id) : `${PATH[type]}/${id}`;
export function ItemLink({
  type,
  id,
  of,
  className,
  children,
  label,
}: {
  type: string;
  id: string;
  className?: string;
  children: ReactNode;
  label?: string;
} & Within) {
  const me = useMe();
  // Someone else's details are for whoever has Family: for anyone else their name goes nowhere.
  if (type === 'person' && id !== me.member.id && me.access.family !== 'all')
    return <span className={className}>{children}</span>;
  return type === 'document' ? (
    <a className={className} href={fileHref(id)} target="_blank" rel="noreferrer" aria-label={label}>
      {children}
    </a>
  ) : (
    <Link className={className} to={pathOf(type, id, { of })} aria-label={label}>
      {children}
    </Link>
  );
}
export const ItemRow = ({
  type,
  id,
  title,
  meta,
  end,
  ...within
}: {
  type: string;
  id: string;
  title: string;
  meta?: ReactNode;
  end?: ReactNode;
} & Within) => (
  <ItemLink type={type} id={id} {...within} className="item">
    <Tile icon={TYPE_ICON[type]!} tint="quiet" />
    <span className="grow">
      <span className="title">{title}</span>
      {meta && <span className="meta">{meta}</span>}
    </span>
    {end ?? <ChevronRight className="chev" aria-hidden />}
  </ItemLink>
);
export function Chip({ link, onRemove }: { link: ChipData; onRemove?: () => void }) {
  const I = TYPE_ICON[link.type]!;
  return (
    <span className={`chip ${link.type === 'person' ? 'person' : ''}`}>
      {link.type === 'person' ? <Avatar name={link.name} tint={link.tint} /> : <I aria-hidden />}
      <ItemLink type={link.type} id={link.id} of={link.of}>
        <span>{link.name}</span>
      </ItemLink>
      {onRemove && (
        <button type="button" aria-label={`Unlink ${link.name}`} onClick={onRemove}>
          <X aria-hidden />
        </button>
      )}
    </span>
  );
}

// ── Dialogs and forms ────────────────────────────────────────────────────────────────
export function Modal({
  title,
  onClose,
  narrow,
  finder,
  children,
}: {
  title: string;
  onClose: () => void;
  narrow?: boolean;
  /** A search and what it finds: the whole of a phone's screen, so its keyboard doesn't cover them. */
  finder?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId();
  // Layout effects end while the dialog is still in the page, so focus returns to what opened it.
  useLayoutEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`${narrow ? 'narrow' : ''} ${finder ? 'finder' : ''}`}
      aria-labelledby={id}
      onCancel={(e) => {
        if (e.target === ref.current) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="dlg-head">
        <h2 id={id}>{title}</h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <X aria-hidden />
        </button>
      </div>
      <div className="dlg-body">{children}</div>
    </dialog>
  );
}
export interface FieldSpec {
  name: string;
  label: string;
  /** A heading above this field, where a long form starts a new part. Put it on a field that always shows. */
  section?: string | undefined;
  half?: boolean;
  required?: boolean;
  help?: ReactNode;
  placeholder?: string;
  autoComplete?: string;
  max?: number;
  type?:
    | 'text'
    | 'textarea'
    | 'date'
    | 'time'
    | 'money'
    | 'number'
    | 'select'
    | 'pick'
    | 'people'
    | 'check'
    | 'password'
    | 'tel'
    | 'email'
    | 'lines'
    | 'file'
    | 'code';
  /** A select's choices. A long list of them is searched instead. */
  options?: readonly (readonly [string, string])[];
  /**
   * What a `pick` searches: whatever the household has many of, such as contacts. Unlike a select, nothing is chosen
   * until someone chooses it.
   */
  pick?: PickFrom;
  accept?: string;
  /** Show it only when the form's current values say so. */
  when?: (v: Values) => boolean;
}
// A form's values are checked by the server's schema, which is the one place they are described.
// oxlint-disable-next-line typescript/no-explicit-any
export type Values = Record<string, any>;
function FieldInput({ f, value, set }: { f: FieldSpec; value: unknown; set: (v: unknown) => void }) {
  const id = useId(),
    help = f.help ? `${id}-h` : undefined;
  const me = useOptionalPeople(f.type === 'people');
  const common = {
    id,
    className: 'input',
    required: f.required,
    'aria-describedby': help,
    value: String(value ?? ''),
    onChange: (e: { target: { value: string } }) => set(e.target.value),
  };
  if (f.type === 'check')
    return (
      <div className="field">
        <label className="tick">
          <input type="checkbox" checked={!!value} onChange={(e) => set(e.target.checked)} />
          {f.label}
        </label>
        {f.help && <p className="help">{f.help}</p>}
      </div>
    );
  if (f.type === 'people') {
    const chosen = (value ?? []) as string[];
    return (
      <fieldset className="field">
        <legend>{f.label}</legend>
        <div className="row wrap">
          {me.map((p) => (
            <button
              type="button"
              key={p.id}
              className="filter"
              aria-pressed={chosen.includes(p.id)}
              onClick={() => set(chosen.includes(p.id) ? chosen.filter((x) => x !== p.id) : [...chosen, p.id])}
            >
              <Avatar {...p} />
              {p.name}
            </button>
          ))}
        </div>
        {f.help && <p className="help">{f.help}</p>}
      </fieldset>
    );
  }
  const type = f.type && ['date', 'time', 'number', 'password', 'tel', 'email'].includes(f.type) ? f.type : 'text';
  return (
    <div className={`field ${f.half ? 'half' : ''}`}>
      <label htmlFor={id}>{f.label}</label>
      {f.type === 'textarea' || f.type === 'lines' ? (
        <textarea {...common} rows={f.type === 'lines' ? 2 : 3} maxLength={f.max} />
      ) : f.type === 'select' ? (
        <Choose
          id={id}
          label={f.label}
          describedBy={help}
          required={f.required}
          options={f.options!}
          value={common.value}
          onChange={set}
        />
      ) : f.type === 'pick' ? (
        <Picker
          {...f.pick}
          id={id}
          label={f.label}
          describedBy={help}
          required={f.required}
          max={f.max}
          value={common.value}
          onChange={set}
        />
      ) : f.type === 'file' ? (
        <input
          id={id}
          className="input"
          type="file"
          accept={f.accept}
          required={f.required}
          aria-describedby={help}
          onChange={(e) => set(e.target.files?.[0] ?? null)}
        />
      ) : (
        <input
          {...common}
          type={type}
          inputMode={f.type === 'money' ? 'decimal' : f.type === 'code' ? 'numeric' : undefined}
          autoComplete={f.autoComplete ?? (f.type === 'code' ? 'one-time-code' : 'off')}
          placeholder={f.placeholder}
          maxLength={type === 'number' ? undefined : f.max}
          min={type === 'number' ? 0 : undefined}
        />
      )}
      {f.help && (
        <p className="help" id={help}>
          {f.help}
        </p>
      )}
    </div>
  );
}
const toForm = (f: FieldSpec, v: unknown): unknown =>
  f.type === 'money'
    ? fromCents(v as number | null)
    : f.type === 'lines'
      ? ((v ?? []) as string[]).join('\n')
      : f.type === 'select'
        ? (v ?? f.options![0]![0])
        : f.type === 'time'
          ? String(v ?? '').slice(0, 5)
          : (v ?? (f.type === 'people' ? [] : f.type === 'check' ? false : ''));
function fromForm(f: FieldSpec, v: unknown): unknown {
  if (f.type === 'money') return toCents(String(v ?? ''));
  if (f.type === 'number') return v === '' || v === null ? null : Number(v);
  if (f.type === 'date' || f.type === 'time') return v || null;
  if (f.type === 'lines')
    return String(v)
      .split(/[\n,]/)
      .map((x) => x.trim())
      .filter(Boolean);
  if (f.type === 'select' || f.type === 'pick') return v === '' ? null : v;
  return v;
}
export function Form({
  fields,
  initial = {},
  submit,
  onSubmit,
  children,
  full,
  more,
  preview,
}: {
  fields: FieldSpec[];
  initial?: Values;
  submit: string;
  onSubmit: (v: Values) => Promise<unknown>;
  children?: ReactNode;
  full?: boolean;
  /** What a field can't hold, such as a list to add to. It comes after the fields and keeps its own values. */
  more?: ReactNode | ((v: Values) => ReactNode);
  /** What the form would do, as it is filled in. It gets what is typed, before it is checked. */
  preview?: (v: Values) => ReactNode;
}) {
  const [raw, setRaw] = useState<Values>(() =>
    Object.fromEntries(fields.map((f) => [f.name, toForm(f, initial[f.name])])),
  );
  const [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  const shown = fields.filter((f) => !f.when || f.when(raw));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        // The browser checks every other field.
        const empty = shown.find((f) => f.type === 'pick' && f.required && !raw[f.name]);
        if (empty) {
          setError(new Error(`${empty.label}: choose one first.`));
          return;
        }
        setBusy(true);
        void (async () => {
          await onSubmit(Object.fromEntries(shown.map((f) => [f.name, fromForm(f, raw[f.name])])));
        })()
          .catch(setError)
          .finally(() => setBusy(false));
      }}
    >
      <div className="fields">
        {shown.map((f) => (
          <Fragment key={f.name}>
            {f.section && <h3 className="overline section">{f.section}</h3>}
            <FieldInput f={f} value={raw[f.name]} set={(v) => setRaw((r) => ({ ...r, [f.name]: v }))} />
          </Fragment>
        ))}
      </div>
      {typeof more === 'function' ? more(raw) : more}
      {preview?.(raw)}
      {error !== null && <Problem error={error} />}
      <div className="dlg-foot">
        {children}
        <button className={`btn primary ${full ? 'full' : ''}`} disabled={busy}>
          {busy ? 'One moment…' : submit}
        </button>
      </div>
    </form>
  );
}
export const FormDialog = ({
  title,
  onClose,
  intro,
  narrow,
  ...form
}: { title: string; onClose: () => void; intro?: ReactNode; narrow?: boolean } & Omit<
  Parameters<typeof Form>[0],
  'children' | 'full'
>) => (
  <Modal title={title} onClose={onClose} narrow={!!narrow}>
    {intro && <p className="muted">{intro}</p>}
    <Form
      {...form}
      onSubmit={async (v) => {
        await form.onSubmit(v);
        onClose();
      }}
    >
      <button type="button" className="btn" onClick={onClose}>
        Cancel
      </button>
    </Form>
  </Modal>
);
/** Asks first. With `files`, also asks what happens to the item's files. */
export function Confirm({
  title,
  children,
  action,
  files,
  onConfirm,
  onClose,
}: {
  title: string;
  children?: ReactNode;
  action: string;
  files?: boolean;
  onConfirm: (files: 'keep' | 'delete') => Promise<unknown>;
  onClose: () => void;
}) {
  return (
    <FormDialog
      narrow
      title={title}
      onClose={onClose}
      intro={children}
      submit={action}
      onSubmit={(v) => onConfirm(v['files'] ?? 'keep')}
      fields={
        files
          ? [
              {
                name: 'files',
                label: 'Its files',
                type: 'select',
                options: [
                  ['keep', 'Keep them in Documents'],
                  ['delete', 'Delete them too'],
                ],
              },
            ]
          : []
      }
    />
  );
}

// ── People ───────────────────────────────────────────────────────────────────────────
type Person = ActionOutput<'family.list'>[number];
function useOptionalPeople(on: boolean): Person[] {
  return useQuery({ queryKey: ['family.list', {}], queryFn: () => call('family.list', {}), enabled: on }).data ?? [];
}
export const usePeople = (): Person[] => useOptionalPeople(true);

// ── Tasks, wherever they show ────────────────────────────────────────────────────────
export type TaskLine = ActionOutput<'tasks.list'>['tasks'][number];
export const PRIORITY: Record<string, { icon: LucideIcon; tint: Tint; name: string }> = {
  high: { icon: ChevronsUp, tint: 'rose', name: 'High' },
  medium: { icon: Equal, tint: 'amber', name: 'Medium' },
  low: { icon: ChevronDown, tint: 'quiet', name: 'Low' },
};
/** A line that ticking a task wrote in the history of a car, a house or other stuff. */
export type Ticked = ActionOutput<'tasks.complete'>['history'][number];
/** Asks what was done, once maintenance with more to say than its day is ticked. The shell sets it. */
export const askToLog: {
  open?: (line: Ticked) => void;
  reopen?: (task: { id: string; title: string }) => void;
} = {};
interface Repeats {
  repeatRule: RepeatRule | null;
  repeatMiles: number | null;
}
/** How often a task comes back, or nothing when it doesn't. */
export const repeatsText = (t: Repeats): string | null =>
  t.repeatRule || t.repeatMiles ? everyText({ everyMiles: t.repeatMiles, repeat: t.repeatRule }) : null;
export function useComplete() {
  const go = useDo();
  return async (t: { id: string; completedAt: string | null }) => {
    if (t.completedAt) {
      // What was typed about it would go too, so its page asks.
      const was = await call('tasks.get', { id: t.id }, true).catch(() => null);
      if (was?.filledIn) {
        askToLog.reopen?.({ id: t.id, title: was.title });
        return;
      }
      await go('tasks.reopen', { id: t.id }, 'Back on the list');
      return;
    }
    const r = await go('tasks.complete', { id: t.id });
    const wrote = r?.history.find((h) => h.type === 'auto' || h.usesParts);
    if (wrote) askToLog.open?.(wrote);
    if (r)
      toast(r.nextDueOn ? `Done. The next one is due ${r.nextDueOn}` : 'Done', {
        undo: () => void go('tasks.reopen', { id: t.id }),
      });
  };
}
export const CheckCircle = ({
  title,
  done,
  onClick,
  disabled,
}: {
  title: string;
  done: boolean;
  onClick: () => void;
  disabled?: boolean;
}) => (
  <button
    type="button"
    role="checkbox"
    className="check"
    aria-checked={done}
    aria-label={done ? `Reopen ${title}` : `Mark ${title} done`}
    onClick={onClick}
    disabled={disabled}
  >
    <i>{done && <Check aria-hidden />}</i>
  </button>
);
const waitsText = (on: TaskLine['waitingOn']): string => (on.length === 1 ? on[0]!.name : `${on.length} things`);
/** What must be done before a task can start. */
export const WaitsOn = ({ on }: { on: TaskLine['waitingOn'] }) =>
  on.length > 0 && (
    <span className="waits-on">
      <Hourglass aria-hidden />
      Waiting on {waitsText(on)}
    </span>
  );
export function TaskRow({
  task: t,
  on,
  plain,
  handle,
  className = '',
}: {
  task: TaskLine;
  on?: boolean;
  plain?: boolean;
  handle?: ReactNode;
  className?: string;
}) {
  const { today, access } = useMe(),
    complete = useComplete(),
    p = PRIORITY[t.priority]!,
    late = !t.completedAt && t.dueOn && t.dueOn < today;
  return (
    <div className={`task ${on ? 'on' : ''} ${t.completedAt ? 'done' : ''} ${className}`} data-rank={t.id}>
      {handle}
      <CheckCircle
        title={t.title}
        done={!!t.completedAt}
        onClick={() => void complete(t)}
        disabled={access.tasks === 'view'}
      />
      <div className="body">
        <Link className="title" to={`/tasks/${t.id}`} aria-current={on ? 'true' : undefined}>
          {t.title}
        </Link>
        <div className="facts">
          {!plain && (
            <Badge tint={p.tint} icon={p.icon}>
              {p.name}
            </Badge>
          )}
          <span>
            {t.categoryName}
            {t.dueOn && (
              <>
                {' '}
                ·{' '}
                {late ? (
                  <span className="danger strong">Overdue, {dueText(t.dueOn, today)}</span>
                ) : (
                  dueText(t.dueOn, today)
                )}
              </>
            )}
          </span>
          {t.dueMiles && !t.completedAt && <span>At {mi(t.dueMiles)}</span>}
          {repeatsText(t) && (
            <span className="rep">
              <Repeat aria-hidden />
              {repeatsText(t)}
            </span>
          )}
          {!t.completedAt && t.startOn && t.startOn > today && <span>Starts {shortDate(t.startOn, today)}</span>}
          {!t.completedAt && <WaitsOn on={t.waitingOn} />}
        </div>
        {!plain && t.links.length > 0 && (
          <div className="chips">
            {t.links.map((l) => (
              <Chip key={l.type + l.id} link={l} />
            ))}
          </div>
        )}
      </div>
      {t.assigneeName && <Avatar name={t.assigneeName} tint={t.assigneeTint} />}
    </div>
  );
}
/** A task on one line, for a list with something open beside it. */
export function TaskOnLine({
  task: t,
  on,
  handle,
  className = '',
}: {
  task: TaskLine;
  on?: boolean;
  handle?: ReactNode;
  className?: string;
}) {
  const { today, access } = useMe(),
    complete = useComplete(),
    // Two cars can each want their oil changed.
    car = t.routineId && t.links.find((l) => l.type === 'auto'),
    late = !t.completedAt && t.dueOn && t.dueOn < today;
  return (
    <div className={`line task-line ${on ? 'on' : ''} ${t.completedAt ? 'done' : ''} ${className}`} data-rank={t.id}>
      {handle}
      <CheckCircle
        title={t.title}
        done={!!t.completedAt}
        onClick={() => void complete(t)}
        disabled={access.tasks === 'view'}
      />
      <Link className="title grow" to={`/tasks/${t.id}`} aria-current={on ? 'true' : undefined}>
        {t.title}
        {car && <span className="meta"> · {car.name}</span>}
      </Link>
      {!t.completedAt && t.waitingOn.length > 0 && (
        <span title={`Waiting on ${waitsText(t.waitingOn)}`} className="waits-on">
          <Hourglass aria-hidden />
          <span className="sr">Waiting on {waitsText(t.waitingOn)}</span>
        </span>
      )}
      {t.priority === 'high' && <ChevronsUp className="high" aria-label="High priority" />}
      {t.dueOn && (
        <span className={`meta ${late ? 'danger' : ''}`}>
          {late && <span className="sr">Overdue, </span>}
          {shortDate(t.dueOn, today)}
        </span>
      )}
      {t.assigneeName && <Avatar name={t.assigneeName} tint={t.assigneeTint} />}
    </div>
  );
}
/** A list with one put next to another. */
export function moved<T>(list: T[], at: (t: T) => string, id: string, to: { after: string } | { before: string }): T[] {
  const one = list.find((x) => at(x) === id),
    rest = list.filter((x) => at(x) !== id),
    by = 'after' in to ? to.after : to.before,
    n = rest.findIndex((x) => at(x) === by);
  return one && n >= 0 ? rest.toSpliced('after' in to ? n + 1 : n, 0, one) : list;
}
/** Drag by the handle, or use the arrow keys on it. `move` gets the neighbour to go after or before. */
export function Ranked<T extends { id: string }>({
  items,
  name,
  move,
  children,
}: {
  items: T[];
  name: (t: T) => string;
  move: (id: string, to: { after: string } | { before: string }) => void;
  children: (t: T, handle: ReactNode, className: string) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ id: string; over: string; below: boolean } | null>(null);
  const step = (i: number, by: -1 | 1): void => {
    const other = items[i + by];
    if (other) {
      move(items[i]!.id, by < 0 ? { before: other.id } : { after: other.id });
      toast(`Moved to ${i + by + 1} of ${items.length}`);
    }
  };
  const find = (y: number): { over: string; below: boolean } => {
    const rows = [...list.current!.querySelectorAll<HTMLElement>('[data-rank]')].map((el) => ({
      id: el.dataset['rank']!,
      box: el.getBoundingClientRect(),
    }));
    const row = rows.find((r) => y < r.box.bottom) ?? rows.at(-1)!;
    return { over: row.id, below: y > row.box.top + row.box.height / 2 };
  };
  return (
    <div className="list" ref={list}>
      {items.map((t, i) =>
        children(
          t,
          <button
            type="button"
            className="handle"
            aria-label={`Move ${name(t)}. Position ${i + 1} of ${items.length}. Use the up and down arrow keys.`}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                step(i, e.key === 'ArrowUp' ? -1 : 1);
              }
            }}
            onPointerDown={(e) => {
              if (e.button) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag({ id: t.id, over: t.id, below: false });
            }}
            onPointerMove={(e) => {
              if (drag) setDrag({ id: drag.id, ...find(e.clientY) });
            }}
            onPointerCancel={() => setDrag(null)}
            onPointerUp={() => {
              if (drag && drag.over !== drag.id)
                move(drag.id, drag.below ? { after: drag.over } : { before: drag.over });
              setDrag(null);
            }}
          >
            <GripVertical aria-hidden />
          </button>,
          drag?.id === t.id ? 'dragging' : drag?.over === t.id ? (drag.below ? 'drop-after' : 'drop-before') : '',
        ),
      )}
    </div>
  );
}

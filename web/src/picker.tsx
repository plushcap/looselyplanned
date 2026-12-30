import { useInfiniteQuery } from '@tanstack/react-query';
import { Check, CornerDownLeft, Search } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { LONG, NEW, grouped, matches, toChoices, type Choice, type Finder } from './lib/choices.ts';
import { Loading, Modal, Problem, ShowMore, useSettled } from './ui.tsx';

// The one way to choose from a list that can grow long: a search, and what it finds under it.

const NONE: Choice[] = [];
const FREE = 'free:',
  same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** What a picker has to choose from. */
export interface PickFrom {
  /** Those already here, listed first. */
  options?: Choice[] | undefined;
  /** The rest, looked up on the server as someone types. One that is among `options` too shows once. */
  find?: Finder | undefined;
  /** What choosing nothing is called, such as "Nobody yet". Without it, something has to be chosen. */
  none?: string | undefined;
  /** The name of what is chosen when the form opens, for one that isn't among `options`. */
  current?: string | null | undefined;
  /** Whether something not listed can be typed. A choice's id is then its name. */
  free?: boolean | undefined;
  /** Whether something not listed can be added by its name. A new one's id is `NEW` and that name. */
  add?: boolean | undefined;
}

/** The search window by itself. `Picker` is a field that opens it. */
export function FindWindow({
  title,
  label = 'Search by name',
  options = NONE,
  find,
  none,
  free,
  add,
  max = 200,
  chosen,
  onPick,
  onClose,
}: Omit<PickFrom, 'current'> & {
  title: string;
  label?: string;
  max?: number | undefined;
  /** The id of what is chosen now. */
  chosen?: string;
  onPick: (c: Choice) => void;
  onClose: () => void;
}) {
  const id = useId(),
    input = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null),
    [typed, setTyped] = useState(''),
    [on, setOn] = useState<string | null>(chosen ?? null),
    text = typed.trim(),
    asked = useSettled(text);
  const q = useInfiniteQuery({
    queryKey: ['pick', find?.key, asked],
    queryFn: ({ pageParam }) => find!.find(asked, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? all.length : undefined),
    enabled: !!find,
    placeholderData: (old) => old,
  });
  const waiting = !!find && (asked !== text || q.isPlaceholderData || q.isPending);
  const here = [...(none === undefined ? [] : [{ id: '', name: none }]), ...options].filter((c) => matches(text, c)),
    seen = new Set(here.map((c) => c.id));
  for (const found of q.data?.pages.flatMap((p) => p.choices) ?? []) {
    const c = find?.as ? find.as(found) : found;
    // Until the answer for this text is here, only what plainly matches it shows, so Enter never takes a stale one.
    if (!c || seen.has(c.id) || (waiting && !matches(text, c))) continue;
    seen.add(c.id);
    here.push(c);
  }
  const rows = grouped(here);
  const listed = rows.flatMap(([, g]) => g),
    own = (free || add) && text && !listed.some((c) => same(c.name, text)) ? { id: FREE, name: text } : null,
    all = own ? [own, ...listed] : listed,
    // Before anything is typed, only what is chosen now or was moved to: Enter then never changes a field by itself.
    active = all.find((c) => c.id === on) ?? (text ? (listed.find((c) => c.id !== '') ?? all[0]) : undefined);
  // The dialog puts the focus on its first button as it opens. This runs after that.
  useEffect(() => input.current?.focus(), []);
  const activeId = active?.id;
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      // Never the form this is in.
      e.preventDefault();
      // A key still held from opening this isn't a choice.
      if (active && !e.repeat && !e.nativeEvent.isComposing) onPick(active);
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (!step || !all.length) return;
    e.preventDefault();
    const now = active ? all.indexOf(active) : -1;
    setOn(all[Math.max(0, Math.min(all.length - 1, now + step))]!.id);
  };
  const row = (c: Choice) => (
    <button
      type="button"
      role="option"
      key={c.id}
      id={`${id}-${c.id}`}
      tabIndex={-1}
      className="item"
      aria-selected={c === active}
      onClick={() => onPick(c)}
    >
      <span className="grow">
        <span className={c.id === '' ? 'muted' : 'title'}>
          {c === own ? `${add ? 'Add' : 'Use'} “${c.name}”` : c.name}
        </span>
        {c.meta && <span className="meta">{c.meta}</span>}
      </span>
      {c === own ? <CornerDownLeft aria-hidden /> : c.id === chosen && <Check aria-label="Chosen now" />}
    </button>
  );
  return (
    <Modal title={title} narrow finder onClose={onClose}>
      <label className="search">
        <span className="sr">{label}</span>
        <Search aria-hidden />
        <input
          ref={input}
          className="input"
          type="search"
          role="combobox"
          aria-expanded
          aria-controls={`${id}-list`}
          aria-activedescendant={active && `${id}-${active.id}`}
          aria-autocomplete="list"
          autoComplete="off"
          placeholder={free || add ? 'Search, or type a new one' : label}
          maxLength={max}
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            setOn(null);
          }}
          onKeyDown={keys}
        />
      </label>
      {q.error && <Problem error={q.error} />}
      <div className="found" ref={list}>
        <div role="listbox" id={`${id}-list`} aria-label={title}>
          {own && row(own)}
          {rows.map(([name, choices]) =>
            name ? (
              <div role="group" aria-label={name} key={name}>
                <p className="overline" aria-hidden>
                  {name}
                </p>
                {choices.map(row)}
              </div>
            ) : (
              choices.map(row)
            ),
          )}
        </div>
        {!all.length &&
          (waiting && !q.error ? (
            <Loading />
          ) : (
            <p className="muted pad">{text ? `Nothing matches “${text}”.` : 'Nothing to choose from yet.'}</p>
          ))}
        {!waiting && (
          <ShowMore
            more={
              q.hasNextPage
                ? () => {
                    if (!q.isFetchingNextPage) void q.fetchNextPage();
                  }
                : undefined
            }
          />
        )}
      </div>
      <p className="sr" role="status">
        {waiting ? '' : `${listed.length}${q.hasNextPage ? ' or more' : ''} to choose from`}
      </p>
    </Modal>
  );
}

/** A field that shows what is chosen, and opens the search to choose another. */
export function Picker({
  id,
  label,
  value,
  onChange,
  describedBy,
  required,
  max,
  className = '',
  current,
  ...from
}: PickFrom & {
  id?: string | undefined;
  /** What is being chosen, which is also the search window's title. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  describedBy?: string | undefined;
  required?: boolean | undefined;
  max?: number | undefined;
  className?: string;
}) {
  const [open, setOpen] = useState(false),
    // What was chosen here, since its page of results isn't kept, and what the field started with.
    [picked, setPicked] = useState<Choice | null>(value && current ? { id: value, name: current } : null);
  const { options, none, free } = from;
  const name = !value
    ? (none ?? 'Choose…')
    : free
      ? value
      : (options?.find((c) => c.id === value) ?? (picked?.id === value ? picked : null))?.name;
  return (
    <>
      <button
        type="button"
        id={id}
        className={`input pick ${className}`}
        aria-haspopup="dialog"
        aria-label={`${label}: ${name ?? 'one that isn’t listed'}`}
        aria-describedby={describedBy}
        onClick={() => setOpen(true)}
      >
        <span className={value || none ? '' : 'muted'}>{name ?? '…'}</span>
      </button>
      {open && (
        <FindWindow
          {...from}
          none={required ? undefined : none}
          title={label}
          max={max}
          chosen={value}
          onClose={() => setOpen(false)}
          onPick={(c) => {
            const next = free && c.id !== '' ? c.name : c.id === FREE ? NEW + c.name : c.id;
            setPicked({ ...c, id: next });
            // Closed first, so the focus is back on this field before the page changes.
            setOpen(false);
            if (next !== value) onChange(next);
          }}
        />
      )}
    </>
  );
}

/** One of a known list: the browser's own menu while it is short, and the search once it is long. */
export function Choose<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
  describedBy,
  required,
  className = '',
}: {
  id?: string | undefined;
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  describedBy?: string | undefined;
  required?: boolean | undefined;
  className?: string;
}) {
  if (options.length < LONG)
    return (
      <select
        id={id}
        className={`input ${className}`}
        aria-label={id ? undefined : label}
        aria-describedby={describedBy}
        required={required}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    );
  const none = options.find(([v]) => v === '')?.[1];
  return (
    <Picker
      id={id}
      label={label}
      value={value}
      describedBy={describedBy}
      required={required}
      className={className}
      none={none}
      options={toChoices(options.filter(([v]) => v !== ''))}
      onChange={(v) => onChange(v as T)}
    />
  );
}

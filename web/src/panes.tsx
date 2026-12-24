import { ArrowDown, ArrowUp, List, Table2, X, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, type To } from 'react-router';
import { compare } from './lib/days.ts';
import { useWide } from './lib/layout.ts';
import { Segmented } from './ui.tsx';

/**
 * A page of a list with what is open beside it, and what relates to that beside both. A phone shows the list, or what
 * is open: `alone` says what is open has a heading of its own, so the list's goes too. What is open stays in the same
 * place in the tree at any width, so turning a tablet doesn't lose what is half typed in it.
 */
export function Panes({
  label,
  head,
  list,
  open,
  alone,
  children,
  side,
}: {
  label: string;
  head: ReactNode;
  list: ReactNode;
  /** The open item's id. */
  open: string | undefined;
  alone?: boolean;
  children: ReactNode;
  side?: ReactNode;
}) {
  const wide = useWide(),
    was = useRef(open);
  // The list keeps its place; what was just opened starts at its top.
  useEffect(() => {
    if (was.current !== open && wide) window.scrollTo(0, 0);
    was.current = open;
  }, [open, wide]);
  return (
    <div className={`panes ${open ? 'open' : ''} ${alone ? 'alone' : ''}`}>
      {(wide || !open || !alone) && (
        <section className="pane-list" aria-label={label}>
          <div className="pane-head">{head}</div>
          <div className="pane-items">{list}</div>
        </section>
      )}
      {(open || wide) && <div className="pane-main">{children}</div>}
      {wide && side && (
        <aside className="pane-side" aria-label="Related">
          {side}
        </aside>
      )}
    </div>
  );
}
/** Puts away what is open. A phone has the link back above it instead. */
export const CloseLink = ({ to }: { to: To }) => (
  <Link className="btn only-wide" to={to}>
    <X aria-hidden />
    Close
  </Link>
);
export type Layout = 'list' | 'table';
export const LAYOUTS = ['list', 'table'] as const;
export const LayoutSwitch = ({ value, onChange }: { value: Layout; onChange: (v: Layout) => void }) => (
  <Segmented
    label="Show as"
    value={value}
    onChange={onChange}
    options={[
      [
        'list',
        <>
          <List aria-hidden />
          List
        </>,
      ],
      [
        'table',
        <>
          <Table2 aria-hidden />
          Table
        </>,
      ],
    ]}
  />
);

/** A card of an overview: a heading, and rows under it. */
export const Block = ({ title, end, children }: { title: string; end?: ReactNode; children: ReactNode }) => (
  <section className="card block">
    <div className="row between">
      <h3>{title}</h3>
      {end}
    </div>
    {children}
  </section>
);
/** A heading and rows beside what is open. */
export const Related = ({ title, children }: { title: ReactNode; children: ReactNode }) => (
  <section className="block">
    <h3>{title}</h3>
    {children}
  </section>
);
/** One row of an overview: what it is, and a word about it at the end. */
export const Fact = ({
  icon: I,
  pre,
  meta,
  end,
  children,
}: {
  icon?: LucideIcon;
  pre?: ReactNode;
  meta?: ReactNode;
  end?: ReactNode;
  children: ReactNode;
}) => (
  <div className="fact">
    {I && <I aria-hidden />}
    {pre}
    <span className="grow">
      {children}
      {meta && <span className="meta">{meta}</span>}
    </span>
    {end && <span className="meta end">{end}</span>}
  </div>
);
/** How much of a whole, drawn. The words beside it say the same. */
export const Bar = ({ value, of, tone = '' }: { value: number; of: number; tone?: '' | 'warn' }) => (
  <span className={`progress ${tone}`} aria-hidden>
    <i style={{ width: `${of > 0 ? Math.max(0, Math.min(100, (value / of) * 100)) : 0}%` }} />
  </span>
);

/** A button that opens a small panel under it. Escape, a click elsewhere, or leaving it closes it. */
export function Menu({
  label,
  button,
  className,
  children,
}: {
  label: string;
  button: ReactNode;
  className: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false),
    box = useRef<HTMLDivElement>(null),
    opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent): void => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- it listens to the button and links in it
    <div
      className="menu"
      role="group"
      aria-label={label}
      ref={box}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        setOpen(false);
        opener.current?.focus();
      }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={opener}
        type="button"
        className={className}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {button}
      </button>
      {open && <div className="menu-panel">{children(() => setOpen(false))}</div>}
    </div>
  );
}

export interface Column<T> {
  name: string;
  cell: (row: T) => ReactNode;
  /** What to sort by. */
  by: (row: T) => string | number | null;
  num?: boolean;
}
/** Every row at once, sorted by the heading pressed. */
type Sorted = { name: string; down: boolean };
/** How each table was last sorted, for coming back from what was opened in it. */
const sorted = new Map<string, Sorted>();
export function SortTable<T extends { id: string }>({
  label,
  columns,
  rows,
  start,
}: {
  label: string;
  columns: Column<T>[];
  rows: T[];
  /** The column it starts sorted by. Without one, rows come as they are. */
  start?: string;
}) {
  const [sort, choose] = useState<Sorted | null>(
      () => sorted.get(label) ?? (start ? { name: start, down: false } : null),
    ),
    setSort = (s: Sorted): void => {
      sorted.set(label, s);
      choose(s);
    },
    by = columns.find((c) => c.name === sort?.name)?.by;
  const shown = by ? rows.toSorted((a, b) => compare(by(a), by(b), sort!.down)) : rows;
  return (
    <div className="card table-wrap planner">
      <table aria-label={label}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.name}
                className={c.num ? 'num' : ''}
                aria-sort={sort?.name === c.name ? (sort.down ? 'descending' : 'ascending') : undefined}
              >
                <button
                  type="button"
                  onClick={() => setSort({ name: c.name, down: sort?.name === c.name && !sort.down })}
                >
                  {c.name}
                  {sort?.name === c.name && (sort.down ? <ArrowDown aria-hidden /> : <ArrowUp aria-hidden />)}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.id} className="go">
              {columns.map((c) => (
                <td key={c.name} className={c.num ? 'num' : ''}>
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Flag,
  GripVertical,
  Pencil,
  Plus,
  SquareCheck,
  Trash2,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { errorText, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { money, plural, shortDate } from '../lib/format.ts';
import { useWide } from '../lib/layout.ts';
import {
  axis,
  groups,
  lateText,
  type Group,
  type Milestone,
  type Project,
  type ProjectTask,
  type WorkItem,
} from '../lib/plan.ts';
import { Bar } from '../panes.tsx';
import { Choose } from '../picker.tsx';
import { Avatar, Avatars, Badge, CheckCircle, Loading, Problem, WaitsOn, toast, useComplete } from '../ui.tsx';
import { AssigneeSelect, DayInput, MilestoneRows, TaskPlan } from './task-plan.tsx';

// A project's work as an outline, a board and a timeline, and the card of what is open in any of them.

/** What the page is asked to open a form for. */
export type Ask =
  | { do: 'task'; milestoneId: string | null }
  | { do: 'work'; milestoneId: string | null }
  | { do: 'milestone'; milestone: Milestone | null }
  | { do: 'delete-milestone'; milestone: Milestone }
  | { do: 'edit-work'; work: WorkItem }
  | { do: 'delete-work'; work: WorkItem }
  | { do: 'make-task'; work: WorkItem };
export interface Open {
  type: 'milestone' | 'task' | 'work';
  id: string;
}
interface Shown {
  p: Project;
  open: Open | null;
  ask: (a: Ask) => void;
}
/** Whether this person can change the project, and add tasks to it. */
export function useCan() {
  const { access } = useMe();
  return {
    project: access.projects === 'all',
    tasks: access.tasks === 'all' || (access.tasks === 'own' && access.projects === 'all'),
    noTasks: access.tasks === 'none',
  };
}
const to = (type: Open['type'], id: string): { search: string } => ({ search: `?${type}=${id}` });

const Dates = ({ m }: { m: Milestone }) => {
  const { today } = useMe();
  return (
    <span className="meta">
      {m.targetDate ? `Target ${shortDate(m.targetDate, today)}` : 'No target date'}
      {m.startsOn &&
        ` · Tasks ${shortDate(m.startsOn, today)}${m.dueOn && m.dueOn !== m.startsOn ? ` to ${shortDate(m.dueOn, today)}` : ''}`}
    </span>
  );
};
const State = ({ m }: { m: Milestone }) =>
  m.completedAt ? (
    <Badge tint="green" icon={Check}>
      Complete
    </Badge>
  ) : m.late ? (
    <Badge tint="amber">{lateText(m.late)}</Badge>
  ) : m.progress.total > 0 && m.progress.done === m.progress.total ? (
    <Badge tint="green">All tasks done</Badge>
  ) : null;
const Whose = ({ t }: { t: ProjectTask }) =>
  t.assigneeName ? (
    <Avatar name={t.assigneeName} tint={t.assigneeTint} />
  ) : (
    <span className="ms-nobody" title="Nobody yet">
      <span className="sr">Nobody yet</span>
    </span>
  );
const Done = ({ t }: { t: ProjectTask }) => {
  const complete = useComplete(),
    { access } = useMe();
  return (
    <CheckCircle
      title={t.title}
      done={!!t.completedAt}
      onClick={() => void complete(t)}
      disabled={access.tasks === 'view'}
    />
  );
};
function When({ t, both }: { t: ProjectTask; both: boolean }) {
  const { today } = useMe(),
    late = !t.completedAt && t.dueOn && t.dueOn < today,
    start = both && t.startOn && t.startOn !== t.dueOn ? shortDate(t.startOn, today) : '';
  if (!start && !t.dueOn) return null;
  return (
    <span className={`meta ${late ? 'danger' : ''}`}>
      {late && <span className="sr">Overdue, </span>}
      {!t.dueOn ? `From ${start}` : `${start && `${start} – `}${shortDate(t.dueOn, today)}`}
    </span>
  );
}

// ── Outline ──────────────────────────────────────────────────────────────────────────
function TaskLine({ t, works, open }: { t: ProjectTask; works: WorkItem[]; open: Open | null }) {
  const wide = useWide(),
    id = useId(),
    // On a phone, a list this deep reads best closed. What is in it is counted either way.
    [shown, setShown] = useState(wide),
    did = works.filter((w) => w.doneAt).length;
  return (
    <>
      <div className={`line task-line ms-row ${t.completedAt ? 'done' : ''} ${open?.id === t.id ? 'on' : ''}`}>
        {works.length ? (
          <button
            type="button"
            className="ms-caret"
            aria-expanded={shown}
            aria-controls={id}
            aria-label={`Work items of ${t.title}`}
            onClick={() => setShown(!shown)}
          >
            {shown ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          </button>
        ) : (
          <span className="ms-caret" />
        )}
        <Done t={t} />
        <span className="grow">
          <Link className="title" to={to('task', t.id)} aria-current={open?.id === t.id ? 'true' : undefined}>
            {t.title}
          </Link>
          {works.length > 0 && (
            <span className="meta ms-count">
              {did} of {plural(works.length, 'work item')} done
            </span>
          )}
          {!t.completedAt && <WaitsOn on={t.waitingOn} />}
        </span>
        <When t={t} both={wide} />
        <Whose t={t} />
      </div>
      {works.length > 0 && shown && (
        <div className="ms-kids" id={id}>
          {works.map((w) => (
            <WorkLine key={w.id} w={w} open={open} under />
          ))}
        </div>
      )}
    </>
  );
}
const WorkLine = ({ w, open, under }: { w: WorkItem; open: Open | null; under?: boolean }) => (
  <div className={`line task-line ms-work ${w.doneAt ? 'done' : ''} ${open?.id === w.id ? 'on' : ''}`}>
    {!under && <span className="ms-caret" />}
    {w.doneAt ? <Check aria-label="Done" /> : <CircleDashed aria-label="Work item" />}
    <Link className="title grow" to={to('work', w.id)} aria-current={open?.id === w.id ? 'true' : undefined}>
      {w.title}
    </Link>
  </div>
);
function AddRow({ milestoneId, name, ask }: { milestoneId: string | null; name: string; ask: Shown['ask'] }) {
  const can = useCan();
  if (!can.project && !can.tasks) return null;
  return (
    <div className="line ms-add">
      {can.tasks && (
        <button type="button" className="link" onClick={() => ask({ do: 'task', milestoneId })}>
          <Plus aria-hidden />
          Task<span className="sr"> in {name}</span>
        </button>
      )}
      {can.project && (
        <button type="button" className="link" onClick={() => ask({ do: 'work', milestoneId })}>
          <Plus aria-hidden />
          Work item<span className="sr"> in {name}</span>
        </button>
      )}
    </div>
  );
}
const LOOSE = 'Not in a milestone';
/** What is in a milestone, or in none, one to a line. */
export function Lines({
  g,
  under,
  open,
  ask,
}: { g: Group; under: (taskId: string) => WorkItem[] } & Pick<Shown, 'open' | 'ask'>) {
  return (
    <>
      {g.tasks.map((t) => (
        <TaskLine key={t.id} t={t} works={under(t.id)} open={open} />
      ))}
      {g.works.map((w) => (
        <WorkLine key={w.id} w={w} open={open} />
      ))}
      <AddRow milestoneId={g.milestone?.id ?? null} name={g.milestone?.name ?? 'no milestone'} ask={ask} />
    </>
  );
}
function Section({ g, m, under, open, ask }: Parameters<typeof Lines>[0] & { m: Milestone }) {
  const id = useId(),
    { noTasks } = useCan(),
    [shown, setShown] = useState(!m.completedAt);
  return (
    <section className={`card clip ms ${open?.id === m.id ? 'on' : ''}`} aria-label={m.name}>
      <div className="ms-head">
        <button
          type="button"
          className="icon-btn"
          aria-expanded={shown}
          aria-controls={id}
          aria-label={`What is in ${m.name}`}
          onClick={() => setShown(!shown)}
        >
          {shown ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        </button>
        <span className="grow">
          <h2 className="ms-name">
            <Link to={to('milestone', m.id)}>{m.name}</Link>
          </h2>
          <Dates m={m} />
        </span>
        <span className="ms-end">
          <State m={m} />
          {!noTasks && (
            <span className="ms-bar">
              <Bar value={m.progress.done} of={m.progress.total} />
              <span className="meta">
                {m.progress.done} of {m.progress.total}
              </span>
            </span>
          )}
          <Avatars people={m.owners} />
        </span>
      </div>
      {shown && (
        <div id={id}>
          <Lines g={g} under={under} open={open} ask={ask} />
        </div>
      )}
    </section>
  );
}
export function Outline({ p, open, ask }: Shown) {
  const { all, loose, under } = groups(p);
  return (
    <>
      {all.map((g) => (
        <Section key={g.milestone!.id} g={g} m={g.milestone!} under={under} open={open} ask={ask} />
      ))}
      <section className="card clip ms" aria-label={LOOSE}>
        <div className="ms-head loose">
          <h2 className="ms-name grow">{p.milestones.length ? LOOSE : 'Tasks and work items'}</h2>
        </div>
        <Lines g={loose} under={under} open={open} ask={ask} />
      </section>
    </>
  );
}

// ── Board ────────────────────────────────────────────────────────────────────────────
const NONE = 'none';
/** In the board, or near enough to it to be meant. */
const inside = (box: DOMRect, { x, y }: { x: number; y: number }): boolean =>
  x > box.left - 24 && x < box.right + 24 && y > box.top - 24 && y < box.bottom + 24;
/** A column for each milestone. Drag by the handle, or use the arrow keys on it, to move something to another. */
export function Board({ p, open, ask }: Shown) {
  const { today, access } = useMe(),
    can = useCan(),
    act = useAct(),
    wide = useWide(),
    { all, loose, under } = groups(p),
    columns = [loose, ...all],
    key = (g: Group): string => g.milestone?.id ?? NONE,
    board = useRef<HTMLDivElement>(null),
    [drag, setDrag] = useState<{ id: string; over: string | null } | null>(null),
    pointer = useRef({ x: 0, y: 0 }),
    // What the arrow keys are moving, and where to. It is in another column, as another element, once that is saved.
    going = useRef<{ id: string; to: string } | null>(null),
    saving = useRef<Promise<unknown>>(Promise.resolve());
  /** The column under the pointer, or none outside the board. */
  const find = (): string | null => {
    const { x } = pointer.current;
    if (!inside(board.current!.getBoundingClientRect(), pointer.current)) return null;
    const at = [...board.current!.querySelectorAll<HTMLElement>('[data-column]')].map((el) => ({
      id: el.dataset['column']!,
      box: el.getBoundingClientRect(),
    }));
    return (at.find((c) => x < c.box.right) ?? at.at(-1)!).id;
  };
  const dragging = !!drag;
  useEffect(() => {
    if (!dragging) return;
    const stop = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDrag(null);
    };
    // Held near an edge, the board scrolls to the columns past it.
    const scroll = setInterval(() => {
      const el = board.current!,
        box = el.getBoundingClientRect(),
        { x } = pointer.current,
        by = x > box.right - 48 ? 14 : x < box.left + 48 ? -14 : 0;
      if (!by || !inside(box, pointer.current)) return;
      el.scrollLeft += by;
      setDrag((d) => d && { ...d, over: find() });
    }, 16);
    window.addEventListener('keydown', stop);
    return () => {
      clearInterval(scroll);
      window.removeEventListener('keydown', stop);
    };
  }, [dragging]);
  useLayoutEffect(() => {
    const g = going.current;
    if (!g) return;
    const grip = board.current!.querySelector<HTMLElement>(`[data-grip="${g.id}"]`);
    if (!grip) return;
    // Never away from what the person has gone on to.
    if (document.activeElement === document.body) grip.focus();
    if (grip.closest<HTMLElement>('[data-column]')!.dataset['column'] === g.to) {
      grip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      going.current = null;
    }
  });
  const move = async (what: { task?: string; work?: string }, column: string): Promise<boolean> => {
    const milestoneId = column === NONE ? null : column,
      name = columns.find((g) => key(g) === column)?.milestone?.name;
    try {
      if (what.task) await act('tasks.set_milestone', { id: what.task, projectId: p.id, milestoneId });
      if (what.work) await act('work_items.update', { id: what.work, milestoneId });
      toast(name ? `Moved to ${name}` : 'Moved out of its milestone');
      return true;
    } catch (e) {
      toast(errorText(e), { bad: true });
      return false;
    }
  };
  const handle = (id: string, name: string, what: { task?: string; work?: string }, i: number) =>
    wide &&
    columns.length > 1 && (
      <button
        type="button"
        className="handle"
        data-grip={id}
        aria-label={`Move ${name}. In ${columns[i]!.milestone?.name ?? 'no milestone'}. Use the left and right arrow keys.`}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          // Pressed again before the last move is saved, it goes on from where that one goes.
          const on = going.current?.id === id ? columns.findIndex((g) => key(g) === going.current!.to) : i,
            next = columns[on + (e.key === 'ArrowLeft' ? -1 : 1)];
          if (!next) return;
          const to = { id, to: key(next) };
          going.current = to;
          saving.current = saving.current.then(async () => {
            if (!(await move(what, to.to)) && going.current === to) going.current = null;
          });
        }}
        onPointerDown={(e) => {
          if (e.button) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          pointer.current = { x: e.clientX, y: e.clientY };
          setDrag({ id, over: key(columns[i]!) });
        }}
        onPointerMove={(e) => {
          pointer.current = { x: e.clientX, y: e.clientY };
          if (drag) setDrag({ id: drag.id, over: find() });
        }}
        onPointerCancel={() => setDrag(null)}
        onPointerUp={() => {
          if (drag?.over && drag.over !== key(columns[i]!)) void move(what, drag.over);
          setDrag(null);
        }}
      >
        <GripVertical aria-hidden />
      </button>
    );
  return (
    <div className="ms-board" ref={board}>
      {columns.map((g, i) => {
        const m = g.milestone;
        return (
          <section
            key={key(g)}
            data-column={key(g)}
            aria-label={m?.name ?? LOOSE}
            className={drag?.over === key(g) ? 'over' : ''}
          >
            <div className="ms-col">
              {m ? (
                <>
                  <div className="row between">
                    <h2 className="ms-name">
                      <Link to={to('milestone', m.id)}>{m.name}</Link>
                    </h2>
                    <Avatars people={m.owners} />
                  </div>
                  <Dates m={m} />
                  {!can.noTasks && <Bar value={m.progress.done} of={m.progress.total} />}
                  <State m={m} />
                </>
              ) : (
                <>
                  <h2 className="ms-name">{LOOSE}</h2>
                  {wide && can.project && p.milestones.length > 0 && (
                    <span className="meta">Drag into a milestone when you know where it goes</span>
                  )}
                </>
              )}
            </div>
            {g.tasks.map((t) => {
              const n = under(t.id).length;
              return (
                <div
                  key={t.id}
                  className={`ms-tile ${drag?.id === t.id ? 'dragging' : ''} ${open?.id === t.id ? 'on' : ''}`}
                >
                  <Done t={t} />
                  <span className="grow">
                    <Link className={`title ${t.completedAt ? 'ms-struck' : ''}`} to={to('task', t.id)}>
                      {t.title}
                    </Link>
                    <span className="meta">
                      {[
                        t.startOn && t.startOn !== t.dueOn && `From ${shortDate(t.startOn, today)}`,
                        t.dueOn && `Due ${shortDate(t.dueOn, today)}`,
                        n > 0 && plural(n, 'work item'),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {!t.completedAt && <WaitsOn on={t.waitingOn} />}
                  </span>
                  <Whose t={t} />
                  {access.tasks !== 'view' && handle(t.id, t.title, { task: t.id }, i)}
                </div>
              );
            })}
            {g.works.map((w) => (
              <div
                key={w.id}
                className={`ms-tile dashed ${drag?.id === w.id ? 'dragging' : ''} ${open?.id === w.id ? 'on' : ''}`}
              >
                {w.doneAt ? <Check aria-label="Done" /> : <CircleDashed aria-label="Work item" />}
                <Link className={`title grow ${w.doneAt ? 'ms-struck' : ''}`} to={to('work', w.id)}>
                  {w.title}
                </Link>
                {can.project && handle(w.id, w.title, { work: w.id }, i)}
              </div>
            ))}
            <AddRow milestoneId={m?.id ?? null} name={m?.name ?? 'no milestone'} ask={ask} />
          </section>
        );
      })}
    </div>
  );
}

// ── Timeline ─────────────────────────────────────────────────────────────────────────
export function PlanTimeline({ p, open }: Omit<Shown, 'ask'>) {
  const { today } = useMe(),
    wide = useWide(),
    { all, loose } = groups(p);
  const days = [
    p.startedOn,
    today,
    ...[p.targetDate, ...p.milestones.map((m) => m.targetDate), ...p.tasks.flatMap((t) => [t.startOn, t.dueOn])].filter(
      (d) => d !== null,
    ),
  ];
  const { at, width, months } = axis(days, !wide ? 4 : open ? 5 : 10),
    // A target past here has its flag on the left of the day.
    edge = !wide ? 60 : open ? 70 : 85,
    pct = (n: number): string => `${n}%`;
  const row = (t: ProjectTask) => {
    const a = t.startOn ?? t.dueOn,
      b = t.dueOn ?? t.startOn;
    return (
      <div className={`ms-tl ${open?.id === t.id ? 'on' : ''}`} key={t.id}>
        <span className={t.completedAt ? 'ms-struck' : ''}>
          <Link className="title" to={to('task', t.id)}>
            {t.title}
          </Link>
          <span className="sr">{a && b ? `, ${shortDate(a, today)} to ${shortDate(b, today)}` : ', no dates'}</span>
        </span>
        <div>
          {a && b ? (
            <i
              className={t.completedAt ? 'done' : t.waitingOn.length ? 'waits' : ''}
              style={{ left: pct(at(a)), width: pct(width(a, b)) }}
            />
          ) : (
            <span className="meta">No dates</span>
          )}
        </div>
      </div>
    );
  };
  const flag = (on: string, late: boolean) => (
    <b
      className={`${late ? 'late t-amber' : ''} ${at(on) > edge ? 'before' : ''}`}
      style={at(on) > edge ? { right: pct(100 - at(on)) } : { left: pct(at(on)) }}
      title="Target"
    >
      <Flag aria-label="Target" />
      {shortDate(on, today)}
    </b>
  );
  return (
    <section className="card clip ms-time" aria-label="Timeline">
      <div className="ms-tl head" aria-hidden>
        <span />
        <div>
          {months
            // Not under the word that says where today is.
            .filter((d) => Math.abs(at(d) - at(today)) > (wide ? 5 : 14))
            .map((d, n, shown) => (
              <span key={d} style={{ left: pct(at(d)) }}>
                {shortDate(d, today).split(' ')[0]}
                {d.slice(0, 4) !== shown[n - 1]?.slice(0, 4) && ` ${d.slice(0, 4)}`}
              </span>
            ))}
        </div>
      </div>
      {all.map(({ milestone, tasks }) => {
        const m = milestone!;
        return (
          <Fragment key={m.id}>
            <div className={`ms-tl group ${open?.id === m.id ? 'on' : ''}`}>
              <span>
                <Link className="title" to={to('milestone', m.id)}>
                  {m.name}
                </Link>
              </span>
              <div>
                {m.startsOn && (
                  <i
                    className="span"
                    style={{ left: pct(at(m.startsOn)), width: pct(width(m.startsOn, m.dueOn ?? m.startsOn)) }}
                  />
                )}
                {m.targetDate && flag(m.targetDate, !!m.late)}
              </div>
            </div>
            {tasks.map(row)}
          </Fragment>
        );
      })}
      {loose.tasks.length > 0 && (
        <>
          {all.length > 0 && (
            <div className="ms-tl group">
              <span>{LOOSE}</span>
              <div />
            </div>
          )}
          {loose.tasks.map(row)}
        </>
      )}
      {p.targetDate && (
        <div className="ms-tl group">
          <span>The whole project</span>
          <div>{flag(p.targetDate, !!p.late)}</div>
        </div>
      )}
      <div className="ms-today" aria-hidden>
        <span />
        <div>
          <u className={at(today) > 90 ? 'before' : ''} style={{ left: pct(at(today)) }}>
            <span>Today</span>
          </u>
        </div>
      </div>
    </section>
  );
}

// ── What is open ─────────────────────────────────────────────────────────────────────
const Kv = ({ k, children }: { k: string; children: ReactNode }) => (
  <div>
    <dt>{k}</dt>
    <dd>{children}</dd>
  </div>
);
function Panel({
  kind,
  title,
  tools,
  children,
}: {
  kind: string;
  title: string;
  tools?: ReactNode;
  children: ReactNode;
}) {
  const wide = useWide(),
    at = useRef<HTMLElement>(null);
  // Where there is one column, it is above the list it was opened from.
  useEffect(() => {
    if (wide) at.current?.scrollIntoView({ block: 'nearest' });
  }, [wide, title]);
  return (
    <section className="card pad stack ms-panel" aria-label={title} ref={at}>
      <div className="row between top">
        <div>
          <span className="meta">{kind}</span>
          {wide ? <h2>{title}</h2> : <h1 className="ms-title">{title}</h1>}
        </div>
        <span className="row">
          {tools}
          {wide && (
            <Link className="icon-btn" aria-label="Close" to={{ search: '' }}>
              <X aria-hidden />
            </Link>
          )}
        </span>
      </div>
      {children}
    </section>
  );
}
function MilestonePanel({ p, m, ask }: { p: Project; m: Milestone; ask: Shown['ask'] }) {
  const { today } = useMe(),
    can = useCan(),
    go = useDo(),
    at = p.milestones.findIndex((x) => x.id === m.id),
    waiting = p.tasks.filter((t) => !t.completedAt && t.waitingOn.some((w) => w.id === m.id)).length,
    day = (d: string | null): string => (d ? shortDate(d, today) : 'None');
  return (
    <Panel
      kind="Milestone"
      title={m.name}
      tools={
        can.project && (
          <>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Move ${m.name} up`}
              disabled={at === 0}
              onClick={() => void go('milestones.rank', { id: m.id, after: p.milestones[at - 2]?.id ?? null })}
            >
              <ArrowUp aria-hidden />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Move ${m.name} down`}
              disabled={at === p.milestones.length - 1}
              onClick={() => void go('milestones.rank', { id: m.id, after: p.milestones[at + 1]!.id })}
            >
              <ArrowDown aria-hidden />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Edit ${m.name}`}
              onClick={() => ask({ do: 'milestone', milestone: m })}
            >
              <Pencil aria-hidden />
            </button>
          </>
        )
      }
    >
      {(m.completedAt ?? m.late ?? (m.progress.total > 0 && m.progress.done === m.progress.total)) && (
        <div>
          <State m={m} />
        </div>
      )}
      {m.description && <p className="ms-text">{m.description}</p>}
      {m.completedWhen && (
        <div>
          <h3 className="overline">Completed when</h3>
          <p className="ms-text">{m.completedWhen}</p>
        </div>
      )}
      <dl className="kv">
        <Kv k="Target date">{day(m.targetDate)}</Kv>
        {!can.noTasks && (
          <>
            <Kv k="Earliest task start">{day(m.startsOn)}</Kv>
            <Kv k="Latest task due">{day(m.dueOn)}</Kv>
            <Kv k="Tasks done">
              {m.progress.done} of {m.progress.total}
            </Kv>
          </>
        )}
        <Kv k="Spent">
          {money(m.spentCents)}
          {m.budgetPlannedCents !== null && ` of ${money(m.budgetPlannedCents)}`}
        </Kv>
        <Kv k="Owners">
          {m.owners.length ? (
            <span className="row">
              <Avatars people={m.owners} />
              {m.owners.map((o) => o.name).join(', ')}
            </span>
          ) : (
            'Nobody yet'
          )}
        </Kv>
      </dl>
      {waiting > 0 && !m.completedAt && (
        <p className="meta">
          {plural(waiting, 'task')} {waiting === 1 ? 'waits' : 'wait'} for it to be complete.
        </p>
      )}
      {can.project && (
        <>
          <button
            type="button"
            className={`btn ${m.completedAt ? '' : 'soft'}`}
            onClick={() =>
              void go(
                m.completedAt ? 'milestones.reopen' : 'milestones.complete',
                { id: m.id },
                m.completedAt ? 'Open again' : 'Milestone complete',
              )
            }
          >
            <Flag aria-hidden />
            {m.completedAt ? 'Reopen' : 'Mark complete'}
          </button>
          <button type="button" className="link danger" onClick={() => ask({ do: 'delete-milestone', milestone: m })}>
            <Trash2 aria-hidden />
            Delete milestone
          </button>
        </>
      )}
    </Panel>
  );
}
function WorkPanel({ p, w, ask }: { p: Project; w: WorkItem; ask: Shown['ask'] }) {
  const can = useCan(),
    go = useDo(),
    { all, loose } = groups(p),
    parent = p.tasks.find((t) => t.id === w.taskId),
    of = [...all, loose].find((g) => g.tasks.some((t) => t.id === w.taskId))?.milestone,
    in_ = p.milestones.find((m) => m.id === w.milestoneId);
  return (
    <Panel
      kind={w.doneAt ? 'Work item · done' : 'Work item'}
      title={w.title}
      tools={
        can.project && (
          <button
            type="button"
            className="icon-btn"
            aria-label={`Edit ${w.title}`}
            onClick={() => ask({ do: 'edit-work', work: w })}
          >
            <Pencil aria-hidden />
          </button>
        )
      }
    >
      {w.details && <p className="ms-text">{w.details}</p>}
      {can.project ? (
        <>
          {!parent && p.milestones.length > 0 && (
            <div className="field">
              <label htmlFor="w-m">Milestone</label>
              <Choose
                id="w-m"
                label="Milestone"
                value={in_?.id ?? ''}
                options={[['', 'None'], ...p.milestones.map((m) => [m.id, m.name] as const)]}
                onChange={(m) => void go('work_items.update', { id: w.id, milestoneId: m || null })}
              />
            </div>
          )}
          {p.tasks.length > 0 && (
            <div className="field">
              <label htmlFor="w-t">Part of a task</label>
              <Choose
                id="w-t"
                label="Part of a task"
                value={parent?.id ?? ''}
                options={[
                  ['', 'None'],
                  ...p.tasks.filter((t) => !t.completedAt || t === parent).map((t) => [t.id, t.title] as const),
                ]}
                onChange={(t) =>
                  void go(
                    'work_items.update',
                    // Out of a task, it stays in the milestone the task is in.
                    { id: w.id, ...(t ? { taskId: t } : { taskId: null, milestoneId: of?.id ?? null }) },
                  )
                }
              />
              {parent && of && <p className="help">In {of.name}, with its task.</p>}
            </div>
          )}
          {!w.doneAt && can.tasks && (
            <>
              <button type="button" className="btn primary" onClick={() => ask({ do: 'make-task', work: w })}>
                <SquareCheck aria-hidden />
                Make it a task
              </button>
              <p className="meta">
                Nobody is assigned and nothing is due until it is a task. It shows only in this project.
              </p>
            </>
          )}
          <button
            type="button"
            className="btn"
            onClick={() =>
              void go('work_items.update', { id: w.id, done: !w.doneAt }, w.doneAt ? 'Open again' : 'Done')
            }
          >
            <Check aria-hidden />
            {w.doneAt ? 'Reopen' : 'Mark done'}
          </button>
          <button type="button" className="link danger" onClick={() => ask({ do: 'delete-work', work: w })}>
            <Trash2 aria-hidden />
            Delete work item
          </button>
        </>
      ) : (
        (parent ?? in_) && <p className="meta">In {parent?.title ?? in_?.name}</p>
      )}
    </Panel>
  );
}
function TaskCard({ p, id }: { p: Project; id: string }) {
  const { access } = useMe(),
    go = useDo(),
    { data, error } = useAction('tasks.get', { id }),
    line = p.tasks.find((t) => t.id === id),
    t = data?.id === id ? data : undefined;
  if (!t)
    return (
      <Panel kind="Task" title={line?.title ?? 'Task'}>
        {error ? <Problem error={error} /> : <Loading />}
      </Panel>
    );
  const readOnly = access.tasks === 'view',
    here = new Set(p.tasks.map((x) => x.id));
  return (
    <Panel
      kind={t.completedAt ? 'Task · done' : 'Task'}
      title={t.title}
      tools={
        <Link className="link" to={`/tasks/${id}`}>
          Full task
          <ArrowRight aria-hidden />
        </Link>
      }
    >
      {t.notes && <p className="ms-text">{t.notes}</p>}
      <fieldset disabled={readOnly} className="stack">
        <div className="kv">
          <div>
            <label htmlFor="k-start" className="muted">
              Start
            </label>
            <DayInput
              id="k-start"
              value={t.startOn}
              clear="Remove the start date"
              save={(startOn) => go('tasks.update', { id, startOn })}
            />
          </div>
          <div>
            <label htmlFor="k-due" className="muted">
              Due
            </label>
            <DayInput
              id="k-due"
              value={t.dueOn}
              clear="Remove the due date"
              save={(dueOn) => go('tasks.update', { id, dueOn })}
            />
          </div>
          {access.tasks !== 'own' && (
            <div>
              <label htmlFor="k-who" className="muted">
                Assigned to
              </label>
              <AssigneeSelect id="k-who" t={t} />
            </div>
          )}
          <MilestoneRows t={t} />
        </div>
        <TaskPlan
          t={t}
          readOnly={readOnly}
          open={(x) => (here.has(x) ? `/projects/${p.id}?task=${x}` : `/tasks/${x}`)}
        />
      </fieldset>
    </Panel>
  );
}
/** The card of the milestone, task or work item that is open. */
export function OpenCard({ p, open, ask }: Shown & { open: Open }) {
  const m = open.type === 'milestone' ? p.milestones.find((x) => x.id === open.id) : null,
    w = open.type === 'work' ? p.workItems.find((x) => x.id === open.id) : null;
  if (open.type === 'task') return <TaskCard key={open.id} p={p} id={open.id} />;
  if (m) return <MilestonePanel key={m.id} p={p} m={m} ask={ask} />;
  if (w) return <WorkPanel key={w.id} p={p} w={w} ask={ask} />;
  return (
    <Panel kind={open.type === 'milestone' ? 'Milestone' : 'Work item'} title="It isn’t here any more">
      <p className="muted">It was deleted, or made into something else.</p>
    </Panel>
  );
}

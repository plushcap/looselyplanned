import type { ActionInput, ActionOutput } from '@lp/server/api';
import { PRIORITIES, type RepeatRule } from '@lp/shared';
import { ArrowDown, ArrowUp, Check, Link2, Plus, Repeat, Layers, SquareCheck, Trash2, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAct, useAction, useActionPages, useDo, useMe, type LinkRef } from '../lib/api.ts';
import { findContacts, findEach, findPurchases } from '../lib/choices.ts';
import { byDue } from '../lib/days.ts';
import { dueText, fullDate, moment, plural, shortDate } from '../lib/format.ts';
import { useKept, useWide } from '../lib/layout.ts';
import { mayChange } from '../lib/things.ts';
import { CloseLink, LAYOUTS, LayoutSwitch, Panes, SortTable, type Column } from '../panes.tsx';
import { Choose, FindWindow } from '../picker.tsx';
import {
  Avatar,
  Back,
  Badge,
  CheckCircle,
  Chip,
  Confirm,
  Empty,
  Folder,
  FormDialog,
  ItemRow,
  Loading,
  PRIORITY,
  PageHead,
  Problem,
  Ranked,
  SearchBox,
  Segmented,
  ShowMore,
  TaskOnLine,
  TYPE_NAME,
  TaskRow,
  repeatsText,
  useComplete,
  useDraft,
  usePeople,
  useSettled,
  type FieldSpec,
  type TaskLine,
} from '../ui.tsx';
import { ItemFiles } from '../files.tsx';
import { SharedLinks } from '../shared-links.tsx';
import { TaskDone, TaskRoutine } from './maintenance.tsx';
import { AssigneeSelect, MilestoneRows, TaskDates, TaskPlan } from './task-plan.tsx';
import { TaskSide, TasksOverview } from './tasks-overview.tsx';
import { Purchases } from './thing-tabs.tsx';

type LinkType = LinkRef['type'];
/** Pick something to link: searched by name, people listed. */
export function LinkPicker({
  types,
  onPick,
  onClose,
}: {
  types: LinkType[];
  onPick: (l: { type: LinkType; id: string }) => Promise<unknown>;
  onClose: () => void;
}) {
  const { access } = useMe(),
    // What the person can't open isn't offered.
    can = (t: LinkType, area: boolean) => types.includes(t) && area,
    projects = useActionPages('projects.list', { status: 'all' }, (p) => p.length, {
      enabled: can('project', access.projects !== 'none'),
      all: true,
    }),
    trips = useAction('trips.list', {}, can('trip', access.trips !== 'none')).data ?? [],
    cars = useAction('autos.list', {}, can('auto', access.autos !== 'none')).data?.cars ?? [],
    houses =
      useAction('house.list', {}, (types.includes('room') || types.includes('house')) && access.stuff !== 'none')
        .data ?? [],
    stuff = useAction('stuff.list', { status: 'all' }, can('stuff', access.stuff !== 'none')).data ?? [],
    people = usePeople();
  const options = [
    ...(types.includes('person') ? people : []).map((p) => ({ id: `person:${p.id}`, name: p.name, group: 'Family' })),
    // A query that is off still answers with what another page loaded.
    ...(can('project', access.projects !== 'none') ? (projects.pages?.flat() ?? []) : []).map((p) => ({
      id: `project:${p.id}`,
      name: p.name,
      meta: p.categoryName ?? undefined,
      group: 'Projects',
    })),
    ...(can('trip', access.trips !== 'none') ? trips : []).map((t) => ({
      id: `trip:${t.id}`,
      name: t.name,
      meta: [t.destination, t.startDate && fullDate(t.startDate)].filter(Boolean).join(' · '),
      group: 'Trips',
    })),
    ...(can('auto', access.autos !== 'none') ? cars : []).map((c) => ({
      id: `auto:${c.id}`,
      name: c.name,
      meta: c.description,
      group: 'Autos',
    })),
    ...(can('house', access.stuff !== 'none') ? houses : []).map((h) => ({
      id: `house:${h.id}`,
      name: h.name,
      meta: h.place,
      group: 'Houses',
    })),
    ...(can('stuff', access.stuff !== 'none') ? stuff : []).map((x) => ({
      id: `stuff:${x.id}`,
      name: x.name,
      meta: [x.home?.name, x.room?.name].filter(Boolean).join(' · '),
      group: 'Stuff',
    })),
    ...(can('room', access.stuff !== 'none') ? houses : []).flatMap((h) =>
      h.rooms.map((r) => ({ id: `room:${r.id}`, name: r.name, meta: h.name, group: 'Rooms' })),
    ),
  ];
  const find = findEach({
    ...(can('purchase', access.purchases !== 'none') && { purchase: ['Purchases', findPurchases] as const }),
    ...(can('contact', access.shared_contacts !== 'none') && {
      contact: ['Contacts', findContacts()] as const,
    }),
  });
  return (
    <FindWindow
      title="Link to"
      options={options}
      find={find}
      onClose={onClose}
      onPick={(c) => {
        const [type, id] = c.id.split(':') as [LinkType, string];
        void onPick({ type, id }).then(onClose);
      }}
    />
  );
}
export function AddTask({
  onClose,
  link,
  milestoneId,
}: {
  onClose: () => void;
  link?: LinkRef;
  /** Of the project it is linked to. */
  milestoneId?: string | null;
}) {
  const act = useAct(),
    me = useMe(),
    people = usePeople(),
    categories = useAction('categories.list', {}).data,
    inProject = link?.type === 'project',
    { data: project, error } = useAction('projects.get', { id: link?.id ?? '' }, inProject);
  // Who has it, and which milestones there are, come from the project. Without them it can still be added.
  if (!categories || (inProject && !project && !error)) return null;
  const fields: FieldSpec[] = [
    { name: 'title', label: 'Task', required: true, max: 200 },
    {
      name: 'categoryId',
      label: 'Category',
      type: 'select',
      half: true,
      options: categories.map((c) => [c.id, c.name]),
    },
    {
      name: 'priority',
      label: 'Priority',
      type: 'select',
      half: true,
      options: [['', 'The category’s usual'], ...PRIORITIES.map((p) => [p, PRIORITY[p]!.name] as const)],
    },
    ...(inProject ? [{ name: 'startOn', label: 'Start', type: 'date', half: true } satisfies FieldSpec] : []),
    { name: 'dueOn', label: 'Due', type: 'date', half: true },
    ...(project?.milestones.length
      ? [
          {
            name: 'milestoneId',
            label: 'Milestone',
            type: 'select',
            half: true,
            options: [['', 'None'], ...project.milestones.map((m) => [m.id, m.name] as const)],
          } satisfies FieldSpec,
        ]
      : []),
    {
      name: 'assigneeId',
      label: 'Assigned to',
      type: 'select',
      half: true,
      options: [['', 'Nobody yet'], ...people.map((p) => [p.id, p.name] as const)],
    },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  return (
    <FormDialog
      title="Add a task"
      submit="Add task"
      onClose={onClose}
      fields={fields}
      initial={{ assigneeId: project?.defaultAssignee === 'nobody' ? '' : me.member.id, milestoneId }}
      onSubmit={({ priority, milestoneId: stone, ...v }) =>
        act('tasks.create', {
          ...v,
          ...(priority ? { priority } : {}),
          ...(stone ? { milestoneId: stone } : {}),
          ...(link ? { links: [link] } : {}),
        } as ActionInput<'tasks.create'>)
      }
    />
  );
}

function RepeatEditor({
  t,
  save,
}: {
  t: ActionOutput<'tasks.get'>;
  save: (i: Omit<ActionInput<'tasks.update'>, 'id'>) => void;
}) {
  const { today } = useMe(),
    rule = t.repeatRule,
    anchorDay = Number((t.dueOn ?? today).slice(8)),
    weekday = new Date(`${t.dueOn ?? today}T00:00:00Z`).getUTCDay();
  const [every, setEvery] = useState(String(rule?.every ?? 1)),
    [day, setDay] = useState(String(rule?.day ?? anchorDay));
  useEffect(() => {
    setEvery(String(rule?.every ?? 1));
    setDay(String(rule?.day ?? anchorDay));
  }, [rule?.every, rule?.day, anchorDay]);
  const choose = (unit: string) =>
    save({
      repeat:
        unit === 'never'
          ? null
          : {
              unit: unit as RepeatRule['unit'],
              every: 1,
              ...(unit === 'month' ? { day: anchorDay } : unit === 'week' ? { weekday } : {}),
            },
    });
  const whole = (s: string, max: number, then: (n: number) => void) => {
    const n = Number(s);
    if (Number.isInteger(n) && n >= 1 && n <= max) then(n);
  };
  const end = t.repeatUntil ? 'date' : t.repeatLeft !== null ? 'times' : 'never',
    unit = rule?.unit === 'day' ? 'days' : `${rule?.unit}s`;
  return (
    <div className="stack">
      <h3 className="overline">
        <Repeat aria-hidden />
        Repeats
      </h3>
      <Segmented
        label="Repeats"
        value={rule?.unit ?? 'never'}
        onChange={choose}
        options={[
          ['never', 'Never'],
          ['day', 'Daily'],
          ['week', 'Weekly'],
          ['month', 'Monthly'],
          ['year', 'Yearly'],
        ]}
      />
      {rule && (
        <>
          <div className="row wrap">
            <label className="row">
              Every
              <input
                className="input n"
                inputMode="numeric"
                value={every}
                onChange={(e) => setEvery(e.target.value)}
                onBlur={() => whole(every, 365, (n) => n !== rule.every && save({ repeat: { ...rule, every: n } }))}
              />
            </label>
            <span>{unit}</span>
            {rule.unit === 'month' && (
              <label className="row">
                on day
                <input
                  className="input n"
                  inputMode="numeric"
                  value={day}
                  onChange={(e) => setDay(e.target.value)}
                  onBlur={() => whole(day, 31, (n) => n !== rule.day && save({ repeat: { ...rule, day: n } }))}
                />
              </label>
            )}
            {rule.unit === 'week' && (
              <label className="row">
                on
                <select
                  className="input slim"
                  value={rule.weekday ?? weekday}
                  onChange={(e) => save({ repeat: { ...rule, weekday: Number(e.target.value) } })}
                >
                  {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="row wrap">
            <label className="row">
              Ends
              <select
                className="input slim"
                value={end}
                onChange={(e) =>
                  save(
                    e.target.value === 'never'
                      ? { repeatUntil: null, repeatTimes: null }
                      : e.target.value === 'times'
                        ? { repeatTimes: 5, repeatUntil: null }
                        : { repeatUntil: t.nextDates.at(-1) ?? t.dueOn ?? today, repeatTimes: null },
                  )
                }
              >
                <option value="never">Never</option>
                <option value="date">On a date</option>
                <option value="times">After a number of times</option>
              </select>
            </label>
            {end === 'date' && (
              <input
                className="input slim"
                type="date"
                aria-label="Last date"
                value={t.repeatUntil!}
                onChange={(e) => e.target.value && save({ repeatUntil: e.target.value })}
              />
            )}
            {end === 'times' && (
              <label className="row">
                <input
                  className="input n"
                  type="number"
                  min={1}
                  key={t.repeatLeft}
                  defaultValue={t.repeatLeft!}
                  aria-label="More times"
                  onBlur={(e) => whole(e.target.value, 1000, (n) => save({ repeatTimes: n }))}
                />
                more
              </label>
            )}
          </div>
          <fieldset>
            <legend className="muted">Next due date counts from</legend>
            {(
              [
                ['due', 'The due date, on schedule'],
                ['done', 'The day it is marked done'],
              ] as const
            ).map(([v, text]) => (
              <label className="tick" key={v}>
                <input
                  type="radio"
                  name="anchor"
                  checked={t.repeatAnchor === v}
                  onChange={() => save({ repeatAnchor: v })}
                />
                {text}
              </label>
            ))}
          </fieldset>
          {t.nextDates.length > 0 && (
            <div className="note">
              <div>
                Next: <span className="strong">{t.nextDates.map((d) => shortDate(d, today)).join(', ')}</span>. Checking
                it off creates the next one.
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
const TABS = [
  ['details', 'Details'],
  ['purchases', 'Purchases'],
  ['documents', 'Documents'],
  ['links', 'Links'],
] as const;
/** One task, with tabs of its own. */
export function TaskPanel({
  id,
  order,
  list,
  back = { to: '/tasks', name: 'Tasks' },
}: {
  id: string;
  order: string[];
  list: 'mine' | 'everyone';
  /** Where it was opened from, which closing it goes back to. */
  back?: { to: string; name: string };
}) {
  const { data: t, error } = useAction('tasks.get', { id }),
    me = useMe(),
    go = useDo(),
    act = useAct(),
    nav = useNavigate(),
    complete = useComplete(),
    categories = useAction('categories.list', {}).data ?? [],
    sees = me.access.documents !== 'none',
    files = useAction('documents.of_item', { for: { type: 'task', id } }, sees).data?.files.length;
  const mine = t?.id === id ? t : undefined,
    [title, setTitle] = useDraft(mine?.title),
    [notes, setNotes] = useDraft(mine?.notes),
    [tab, setTab] = useState<(typeof TABS)[number][0]>('details'),
    [open, setOpen] = useState<'link' | 'delete' | 'project' | null>(null);
  if (!t || t.id !== id)
    return error ? (
      <div className="stack">
        <Back to={back.to}>{back.name}</Back>
        <Problem error={error} />
      </div>
    ) : (
      <Loading />
    );
  const change = (i: Omit<ActionInput<'tasks.update'>, 'id'>) => go('tasks.update', { id, ...i }),
    save = (i: Omit<ActionInput<'tasks.update'>, 'id'>) => void change(i),
    at = order.indexOf(id),
    readOnly = me.access.tasks === 'view',
    repeats = repeatsText(t),
    // The routine maintenance this is, with what each time of it needs.
    of = t.maintenance,
    ofCar = of?.type === 'auto',
    // Routine maintenance goes with the area of what it is for too.
    keeps = !t.routineId || (!!of && mayChange(me, of.type)),
    // How often a car's comes round goes by its mileage as well, and is set with how it is done.
    setsRepeat = keeps && !ofCar,
    // Its links are for every time, until it is done.
    shared = !!of && t.currentTurn,
    links = shared ? of.links : t.webLinks,
    counts = { details: 0, purchases: t.purchases.length, documents: files ?? 0, links: links.length },
    tabs = TABS.filter(
      ([x]) => (x !== 'documents' || sees) && (x !== 'purchases' || me.access.purchases !== 'none'),
    ).map(([x, name]) => ({ id: x, name: counts[x] ? `${name} (${counts[x]})` : name }));
  const move = (by: -1 | 1) =>
    void go('tasks.rank', by < 0 ? { id, list, before: order[at - 1]! } : { id, list, after: order[at + 1]! });
  const details = (
    <fieldset disabled={readOnly} className="stack">
      <section className="card clip">
        <div className="kv lines">
          {t.doneOn && (
            <div>
              <label htmlFor="t-done" className="muted">
                Done on
              </label>
              <input
                id="t-done"
                className="input slim"
                type="date"
                max={me.today}
                key={t.doneOn}
                defaultValue={t.doneOn}
                onBlur={(e) => e.target.value && e.target.value !== t.doneOn && save({ doneOn: e.target.value })}
              />
            </div>
          )}
          <div>
            <label htmlFor="t-cat" className="muted">
              Category
            </label>
            <Choose
              id="t-cat"
              className="slim"
              label="Category"
              value={t.categoryId}
              onChange={(categoryId) => save({ categoryId })}
              options={categories.map((c) => [c.id, c.name] as const)}
            />
          </div>
          <div>
            <span className="muted">Priority</span>
            <Segmented
              label="Priority"
              value={t.priority}
              onChange={(priority) => save({ priority })}
              options={[
                ['low', 'Low'],
                ['medium', 'Medium'],
                ['high', 'High'],
              ]}
            />
          </div>
          <TaskDates t={t} id="t" save={change} />
          <div>
            <label htmlFor="t-who" className="muted">
              Assigned to
            </label>
            <AssigneeSelect id="t-who" t={t} />
          </div>
          <MilestoneRows t={t} />
        </div>
      </section>
      {t.history.map((h) => (
        <TaskDone key={h.id} type={h.type} assetId={h.assetId} id={h.id} name={h.name} />
      ))}
      <section className="card pad stack sm">
        <h2>
          <label htmlFor="t-notes">Notes</label>
        </h2>
        <textarea
          id="t-notes"
          className="input"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          onBlur={() => notes !== t.notes && save({ notes })}
        />
        {!t.completedAt && repeats && <p className="meta">These come along to the next time.</p>}
      </section>
      {of && <TaskRoutine type={of.type} assetId={of.assetId} id={of.id} taskId={id} />}
      <section className="card clip">
        <div className="task-more">
          {!t.completedAt && (
            <>
              {setsRepeat && (
                <>
                  <RepeatEditor t={t} save={save} />
                  <hr className="hr" />
                </>
              )}
              <TaskPlan t={t} readOnly={readOnly} />
              <hr className="hr" />
            </>
          )}
          <div className="stack">
            <h3 className="overline">Linked to</h3>
            {t.links.some((l) => l.type !== 'purchase') && (
              <div className="list flush" style={{ margin: '0 -16px' }}>
                {t.links
                  .filter((l) => l.type !== 'purchase')
                  .map((l) => (
                    <div key={l.type + l.id} style={{ padding: 0 }}>
                      <div className="grow list">
                        <ItemRow
                          type={l.type}
                          id={l.id}
                          of={l.of}
                          title={l.name}
                          meta={l.milestone ? `${TYPE_NAME[l.type]} · ${l.milestone.name}` : TYPE_NAME[l.type]}
                          end={<span />}
                        />
                      </div>
                      {!readOnly && l.id !== of?.assetId && (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Unlink ${l.name}`}
                          onClick={() => void go('tasks.unlink', { id, to: { type: l.type, id: l.id } as LinkRef })}
                        >
                          <X aria-hidden />
                        </button>
                      )}
                    </div>
                  ))}
              </div>
            )}
            {!readOnly && (
              <button type="button" className="btn soft full" onClick={() => setOpen('link')}>
                <Link2 aria-hidden />
                Link something
              </button>
            )}
          </div>
          <hr className="hr" />
          <p className="meta">
            Added by {t.createdByName ?? 'someone who has left'}
            {repeats && ` · ${repeats}`}
          </p>
          {!readOnly && (!t.currentTurn || keeps) && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete task
            </button>
          )}
        </div>
      </section>
    </fieldset>
  );
  return (
    <div className="stack">
      <Back to={back.to}>{back.name}</Back>
      <section className="card clip task-open" aria-label={t.title}>
        <div className="stack" style={{ padding: 20 }}>
          <div className="row between wrap">
            <span className="meta">
              Task
              {at >= 0
                ? ` · rank ${at + 1} of ${order.length}`
                : t.completedAt
                  ? ` · done ${t.doneOn ? fullDate(t.doneOn) : moment(t.completedAt)}`
                  : ''}
            </span>
            <div className="row">
              {at >= 0 && !readOnly && (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Move up"
                    disabled={at === 0}
                    onClick={() => move(-1)}
                  >
                    <ArrowUp aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Move down"
                    disabled={at === order.length - 1}
                    onClick={() => move(1)}
                  >
                    <ArrowDown aria-hidden />
                  </button>
                </>
              )}
              {!t.completedAt &&
                !t.routineId &&
                !t.repeatRule &&
                !readOnly &&
                me.access.projects === 'all' &&
                !t.links.some((l) => l.type === 'project') && (
                  <button type="button" className="btn" onClick={() => setOpen('project')}>
                    <Layers aria-hidden />
                    Make it a project
                  </button>
                )}
              <button
                type="button"
                className={t.completedAt ? 'btn' : 'btn primary'}
                disabled={readOnly}
                onClick={() => void complete(t)}
              >
                {t.completedAt ? (
                  'Reopen'
                ) : (
                  <>
                    <Check aria-hidden />
                    Done
                  </>
                )}
              </button>
              <CloseLink to={back.to} />
            </div>
          </div>
          <input
            className="input bare h"
            aria-label="Title"
            value={title}
            maxLength={200}
            disabled={readOnly}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => {
              const next = title.trim() || t.title;
              setTitle(next);
              if (next !== t.title) save({ title: next });
            }}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        </div>
      </section>
      <Folder sub label="Parts of the task" value={tab} tabs={tabs} onChange={setTab}>
        {tab === 'details' ? (
          details
        ) : tab === 'purchases' ? (
          <Purchases
            bought={t.purchases}
            can={!readOnly}
            add={(purchase) => go('tasks.link', { id, to: { type: 'purchase', id: purchase } })}
            remove={(purchase) => go('tasks.unlink', { id, to: { type: 'purchase', id: purchase } })}
          />
        ) : tab === 'documents' ? (
          <ItemFiles
            title="Documents"
            of={{ type: 'task', id }}
            folder={null}
            root=""
            hint="Drop a manual, a photo or the invoice"
          />
        ) : (
          <SharedLinks
            of={shared ? { type: 'routine', id: of.id } : { type: 'task', id }}
            links={links}
            can={!readOnly && keeps}
          />
        )}
      </Folder>
      {open === 'link' && (
        <LinkPicker
          types={['project', 'trip', 'contact', 'person', 'auto', 'house', 'room', 'stuff']}
          onClose={() => setOpen(null)}
          onPick={(to) => go('tasks.link', { id, to })}
        />
      )}
      {open === 'project' && (
        <FormDialog
          narrow
          title="Make it a project"
          intro="The project takes its place, with its notes, links, purchases and documents. Then add the steps as tasks."
          submit="Make it a project"
          onClose={() => setOpen(null)}
          fields={[{ name: 'name', label: 'Name', required: true, max: 100 }]}
          initial={{ name: t.title.slice(0, 100) }}
          onSubmit={async (v) => {
            const made = await act('tasks.make_project', { id, name: String(v['name']) });
            await nav(`/projects/${made.id}`);
          }}
        />
      )}
      {open === 'delete' && (
        <Confirm
          title="Delete this task"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await nav(back.to);
            await go('tasks.delete', { id }, 'Task deleted');
          }}
        >
          “{t.title}” leaves every list it is on.
          {t.currentTurn && of && ' It won’t come round again, and its steps and links go.'}
          {(t.history.length > 0 || (t.currentTurn && of)) &&
            ` What was done stays in the history of ${of?.name ?? t.history[0]!.name}.`}
        </Confirm>
      )}
    </div>
  );
}
/** Every column of the table, with what it sorts by. */
function taskColumns(today: string, readOnly: boolean, complete: (t: TaskLine) => Promise<void>): Column<TaskLine>[] {
  const order = { high: 0, medium: 1, low: 2 } as Record<string, number>;
  return [
    {
      name: 'Task',
      by: (t) => t.title,
      cell: (t) => (
        <span className="row">
          <CheckCircle title={t.title} done={!!t.completedAt} disabled={readOnly} onClick={() => void complete(t)} />
          <Link className="title" to={`/tasks/${t.id}`}>
            {t.title}
          </Link>
        </span>
      ),
    },
    {
      name: 'Person',
      by: (t) => t.assigneeName,
      cell: (t) =>
        t.assigneeName && (
          <span className="row">
            <Avatar name={t.assigneeName} tint={t.assigneeTint} />
            <span aria-hidden>{t.assigneeName}</span>
          </span>
        ),
    },
    {
      name: 'Due',
      by: (t) => t.dueOn,
      cell: (t) =>
        t.dueOn && t.dueOn < today && !t.completedAt ? (
          <span className="danger strong">Overdue, {dueText(t.dueOn, today)}</span>
        ) : (
          t.dueOn && <span className={t.dueOn === today ? 'strong' : ''}>{dueText(t.dueOn, today)}</span>
        ),
    },
    {
      name: 'Priority',
      by: (t) => order[t.priority] ?? null,
      cell: (t) => (
        <Badge tint={PRIORITY[t.priority]!.tint} icon={PRIORITY[t.priority]!.icon}>
          {PRIORITY[t.priority]!.name}
        </Badge>
      ),
    },
    { name: 'Category', by: (t) => t.categoryName, cell: (t) => t.categoryName },
    {
      name: 'Linked to',
      by: (t) => t.links[0]?.name ?? null,
      cell: (t) =>
        t.links.length > 0 && (
          <span className="chips">
            {t.links.map((l) => (
              <Chip key={l.type + l.id} link={l} />
            ))}
          </span>
        ),
    },
    {
      name: 'Repeats',
      by: repeatsText,
      cell: repeatsText,
    },
  ];
}
const SORTS = ['rank', 'priority', 'due'] as const;
export function Tasks() {
  const { id } = useParams(),
    me = useMe(),
    go = useDo(),
    wide = useWide(),
    complete = useComplete(),
    [adding, setAdding] = useState(false),
    [later, setLater] = useState(false),
    readOnly = me.access.tasks === 'view';
  const [view, setView] = useState<'mine' | 'everyone' | 'done'>('mine'),
    [layout, setLayout] = useKept('tasks', LAYOUTS, 'list'),
    [categoryId, setCategory] = useState(''),
    // A long list on a big screen reads best by date. A phone starts with what matters most.
    [kept, keep] = useKept('tasks-sort', SORTS, 'due'),
    [chosen, choose] = useState<(typeof SORTS)[number]>('rank'),
    [picked, setSort] = wide ? [kept, keep] : [chosen, choose],
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    table = wide && layout === 'table' && !id,
    // By rank, done tasks come with the last one finished first.
    sort = wide && view === 'done' ? 'rank' : table ? 'due' : picked;
  const { pages, error, more } = useActionPages(
      'tasks.list',
      { view, sort, ...(later ? { later } : {}), ...(categoryId ? { categoryId } : {}), ...(search ? { search } : {}) },
      (p) => p.tasks.length,
      { all: table },
    ),
    data = pages?.[0],
    categories = useAction('categories.list', {}).data ?? [];
  const tasks = pages?.flatMap((p) => p.tasks) ?? [],
    ranked = sort === 'rank' && view !== 'done' && !readOnly,
    Row = wide ? TaskOnLine : TaskRow;
  const head = (
    <PageHead
      title="Tasks"
      sub={
        data
          ? `${data.total} ${view === 'done' ? 'done' : 'open'}${ranked && !table ? ' · ranked, drag to reorder' : ''}`
          : ' '
      }
    >
      {!readOnly && (
        <button type="button" className="btn primary" onClick={() => setAdding(true)}>
          <Plus aria-hidden />
          Add task
        </button>
      )}
    </PageHead>
  );
  const whose = (
    <Segmented
      label="Whose tasks"
      value={view}
      onChange={setView}
      options={[
        ['mine', 'Mine'],
        ['everyone', 'Everyone'],
        ['done', 'Done'],
      ]}
    />
  );
  const sorting = (
    <label className="row">
      <span className={wide ? 'sr' : 'muted'}>Sort</span>
      <select className="input slim" value={sort} onChange={(e) => setSort(e.target.value as typeof picked)}>
        <option value="rank">{wide ? 'By rank' : 'Rank'}</option>
        <option value="priority">{wide ? 'By priority' : 'Priority'}</option>
        <option value="due">{wide ? 'By due date' : 'Due date'}</option>
      </select>
    </label>
  );
  const oneCategory = (
    <Choose
      className="slim"
      label="Category"
      value={categoryId}
      onChange={setCategory}
      options={[['', 'All categories'], ...categories.map((c) => [c.id, c.name] as const)]}
    />
  );
  const none = (
    <Empty
      icon={SquareCheck}
      title={search || categoryId ? 'No tasks match' : view === 'done' ? 'Nothing done yet' : 'Nothing to do'}
    >
      {view === 'mine' && !search && !categoryId && 'Tasks for you show here.'}
    </Empty>
  );
  // Routine maintenance that isn't due for months stays out of the way until it is asked for.
  const hidden = data && data.later > 0 && (
    <button type="button" className="link" aria-pressed={later} onClick={() => setLater(!later)}>
      {later ? 'Hide' : 'Show'} {plural(data.later, 'task')} not due for a while
    </button>
  );
  const add = adding && <AddTask onClose={() => setAdding(false)} />;
  let page: ReactNode;
  if (table)
    page = (
      <>
        {head}
        <div className="row wrap tools">
          <LayoutSwitch value={layout} onChange={setLayout} />
          {whose}
          {oneCategory}
          <SearchBox label="Search tasks" value={q} onChange={setQ} />
        </div>
        {error && <Problem error={error} />}
        {!data && !error && <Loading />}
        {data &&
          (tasks.length ? (
            <>
              <SortTable
                key={view}
                label={view === 'done' ? 'Done tasks' : 'Tasks'}
                columns={taskColumns(me.today, readOnly, complete)}
                rows={tasks}
                {...(view === 'done' ? {} : { start: 'Due' })}
              />
              {error && <ShowMore more={more} />}
            </>
          ) : (
            <div className="card">{none}</div>
          ))}
        {hidden}
      </>
    );
  const rows = ranked ? (
    <Ranked
      items={tasks}
      name={(t) => t.title}
      move={(tid, to) => void go('tasks.rank', { id: tid, list: view === 'everyone' ? 'everyone' : 'mine', ...to })}
    >
      {(t, handle, cls) => <Row key={t.id} task={t} on={t.id === id} handle={handle} className={cls} />}
    </Ranked>
  ) : wide && sort === 'due' && view !== 'done' ? (
    byDue(tasks, me.today).map(([group, of]) => (
      <section key={group}>
        <div className="line-head">
          <h2>{group}</h2>
          <span>{of.length}</span>
        </div>
        {of.map((t) => (
          <TaskOnLine key={t.id} task={t} on={t.id === id} />
        ))}
      </section>
    ))
  ) : (
    <div className={wide ? '' : 'list'}>
      {tasks.map((t) => (
        <Row key={t.id} task={t} on={t.id === id} />
      ))}
    </div>
  );
  page ??= (
    <Panes
      label="Tasks"
      open={id}
      head={
        <>
          {head}
          {wide ? (
            <>
              <div className="row wrap">
                {whose}
                <LayoutSwitch value={layout} onChange={setLayout} />
              </div>
              <div className="row pair">
                {oneCategory}
                {view !== 'done' && sorting}
              </div>
              <SearchBox label="Search tasks" value={q} onChange={setQ} />
            </>
          ) : (
            <div className="stack">
              <div className="row wrap between">
                {whose}
                {sorting}
              </div>
              <div className="scroll-x" role="group" aria-label="Category">
                <button type="button" className="filter" aria-pressed={!categoryId} onClick={() => setCategory('')}>
                  All
                </button>
                {categories.map((c) => (
                  <button
                    type="button"
                    className="filter"
                    key={c.id}
                    aria-pressed={categoryId === c.id}
                    onClick={() => setCategory(c.id)}
                  >
                    {c.name}
                  </button>
                ))}
              </div>
              <SearchBox label="Search tasks" value={q} onChange={setQ} />
            </div>
          )}
        </>
      }
      list={
        <>
          {error && <Problem error={error} />}
          {!data && !error && <Loading />}
          {data && <div className={wide ? '' : 'card'}>{tasks.length ? rows : none}</div>}
          <ShowMore more={more} />
          {hidden && <div className={wide ? 'line-end' : ''}>{hidden}</div>}
        </>
      }
      side={id && <TaskSide key={id} id={id} />}
    >
      {id ? (
        <TaskPanel
          key={id}
          id={id}
          list={view === 'everyone' ? 'everyone' : 'mine'}
          order={ranked ? tasks.map((t) => t.id) : []}
        />
      ) : (
        <TasksOverview />
      )}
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
/** The tasks linked to a project, trip, contact, person or purchase. */
export function LinkedTasks({
  tasks,
  link,
  name,
  title = 'Linked tasks',
  sub,
}: {
  tasks: ActionOutput<'tasks.list'>['tasks'];
  link: LinkRef;
  name: string;
  title?: string;
  sub?: string;
}) {
  const { access } = useMe(),
    [adding, setAdding] = useState(false);
  if (access.tasks === 'none') return null;
  return (
    <section className="card">
      <div className="row between" style={{ padding: '14px 20px' }}>
        <div>
          <h2>{title}</h2>
          {sub && <p className="meta">{sub}</p>}
        </div>
        {access.tasks === 'all' && (
          <button type="button" className="link no-wrap" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add task<span className="sr"> for {name}</span>
          </button>
        )}
      </div>
      <hr className="hr" />
      {tasks.length ? (
        <div className="list">
          {tasks.map((t) => (
            <TaskRow key={t.id} task={{ ...t, links: t.links.filter((l) => l.id !== link.id) }} />
          ))}
        </div>
      ) : (
        <p className="muted" style={{ padding: 20 }}>
          No tasks yet.
        </p>
      )}
      {adding && <AddTask link={link} onClose={() => setAdding(false)} />}
    </section>
  );
}

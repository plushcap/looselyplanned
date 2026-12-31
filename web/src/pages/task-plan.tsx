import type { ActionOutput } from '@lp/server/api';
import { mi } from '@lp/shared';
import { Check, CircleDashed, Hourglass, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQueries } from '@tanstack/react-query';
import { call, queryClient, refresh, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { findTasks, type Choice } from '../lib/choices.ts';
import { dueText, shortDate } from '../lib/format.ts';
import { Fact } from '../panes.tsx';
import { Choose, FindWindow } from '../picker.tsx';
import { Confirm, FormDialog, usePeople, type FieldSpec } from '../ui.tsx';

// How a task fits a project: its days, its milestone, what it waits for and its work items. The Tasks page and the
// project's page both show it.

type Task = ActionOutput<'tasks.get'>;
/** The projects it is in, that this person can open. */
const useIn = (t: Pick<Task, 'links'>) => {
  const { access } = useMe();
  return access.projects === 'none' ? [] : t.links.filter((l) => l.type === 'project');
};
/** A day of a task, saved when it is left. */
function DayInput({
  id,
  value,
  clear,
  save,
}: {
  id: string;
  value: string | null;
  /** What the button that empties it is called. Without one it always has a day. */
  clear?: string;
  save: (day: string | null) => Promise<unknown>;
}) {
  // Counts what was saved, so a day the server refused goes back to what it was.
  const [n, setN] = useState(0),
    put = (day: string | null) => void save(day).then(() => setN((x) => x + 1));
  return (
    <span className="row">
      <input
        id={id}
        key={`${value}:${n}`}
        className="input slim"
        type="date"
        defaultValue={value ?? ''}
        onBlur={(e) => {
          const day = e.target.value || null;
          if (day !== value) put(day);
        }}
      />
      {value && clear && (
        <button type="button" className="icon-btn" aria-label={clear} onClick={() => put(null)}>
          <X aria-hidden />
        </button>
      )}
    </span>
  );
}
/**
 * When a task starts and is due. A car's routine maintenance always comes due, and has no start: by miles, its rule sets
 * the day, and by date someone may choose another.
 */
export function TaskDates({
  t,
  id,
  save,
}: {
  t: Task;
  id: string;
  save: (dates: { startOn: string | null } | { dueOn: string | null }) => Promise<unknown>;
}) {
  const { today } = useMe(),
    ofCar = !!t.routineId;
  return (
    <>
      {!ofCar && (
        <div>
          <label htmlFor={`${id}-start`} className="muted">
            Start
          </label>
          <DayInput
            id={`${id}-start`}
            value={t.startOn}
            clear="Remove the start date"
            save={(startOn) => save({ startOn })}
          />
        </div>
      )}
      <div>
        <label htmlFor={`${id}-due`} className="muted">
          Due
        </label>
        {ofCar && (t.dueMiles || t.repeatMiles || t.completedAt) ? (
          <span id={`${id}-due`}>
            {[
              t.dueMiles && `At ${mi(t.dueMiles)}`,
              t.dueOn && (t.dueMiles ? `about ${dueText(t.dueOn, today)}` : dueText(t.dueOn, today)),
            ]
              .filter(Boolean)
              .join(', ')}
          </span>
        ) : (
          <DayInput
            id={`${id}-due`}
            value={t.dueOn}
            {...(ofCar ? {} : { clear: 'Remove the due date' })}
            save={(dueOn) => save({ dueOn })}
          />
        )}
      </div>
    </>
  );
}
export function AssigneeSelect({ id, t }: { id: string; t: Pick<Task, 'id' | 'assigneeId'> }) {
  const go = useDo(),
    people = usePeople();
  return (
    <select
      id={id}
      className="input slim"
      value={t.assigneeId ?? ''}
      onChange={(e) => void go('tasks.update', { id: t.id, assigneeId: e.target.value || null })}
    >
      <option value="">Nobody yet</option>
      {people.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}
/** A row for each project it is in that has milestones, to choose one. */
export function MilestoneRows({ t }: { t: Pick<Task, 'id' | 'links'> }) {
  const projects = useIn(t);
  return projects.map((p) => <MilestoneRow key={p.id} t={t} project={p} many={projects.length > 1} />);
}
function MilestoneRow({ t, project: p, many }: { t: Pick<Task, 'id'>; project: Task['links'][number]; many: boolean }) {
  const go = useDo(),
    all = useAction('milestones.list', { projectId: p.id }).data ?? [],
    id = `t-m-${p.id}`;
  if (!all.length) return null;
  return (
    <div>
      <label htmlFor={id} className="muted">
        Milestone{many && ` in ${p.name}`}
      </label>
      <Choose
        id={id}
        className="slim"
        label="Milestone"
        value={p.milestone?.id ?? ''}
        options={[['', 'None'], ...all.map((m) => [m.id, m.name] as const)]}
        onChange={(m) => void go('tasks.set_milestone', { id: t.id, projectId: p.id, milestoneId: m || null })}
      />
    </div>
  );
}

function WaitPicker({ t, onClose }: { t: Task; onClose: () => void }) {
  const go = useDo(),
    projects = useIn(t),
    // Not the milestone it is in: that waits for this.
    has = new Set([
      t.id,
      ...t.waits.map((w) => w.id),
      ...t.links.flatMap((l) => (l.milestone ? [l.milestone.id] : [])),
    ]);
  const near = useQueries({
    queries: projects.map((p) => ({
      queryKey: ['projects.get', { id: p.id }],
      queryFn: () => call('projects.get', { id: p.id }, true),
    })),
  }).flatMap((q) => q.data ?? []);
  const options: Choice[] = [
    ...near.flatMap((p) =>
      p.milestones
        .filter((m) => !m.completedAt && !has.has(m.id))
        .map((m) => ({
          id: `milestone:${m.id}`,
          name: m.name,
          meta: near.length > 1 ? p.name : undefined,
          group: 'Milestones',
        })),
    ),
    ...near.flatMap((p) =>
      p.tasks
        .filter((x) => !x.completedAt && !has.has(x.id))
        .map((x) => ({ id: `task:${x.id}`, name: x.title, meta: x.categoryName, group: 'In the same project' })),
    ),
  ];
  return (
    <FindWindow
      title="Wait for"
      options={options}
      find={{
        ...findTasks,
        as: (c) => (has.has(c.id) ? null : { ...c, id: `task:${c.id}`, group: 'Tasks' }),
      }}
      onClose={onClose}
      onPick={(c) => {
        const [type, id] = c.id.split(':') as ['task' | 'milestone', string];
        void go('tasks.wait_for', { id: t.id, on: { type, id } }).then(onClose);
      }}
    />
  );
}
/** What it waits for and holds up, its work items, and the way to make it one. */
export function TaskPlan({
  t,
  readOnly,
  open: to = (id) => `/tasks/${id}`,
}: {
  t: Task;
  readOnly: boolean;
  /** Where another task opens. */
  open?: (taskId: string) => string;
}) {
  const { access, today } = useMe(),
    go = useDo(),
    act = useAct(),
    nav = useNavigate(),
    projects = useIn(t),
    canWork = access.projects === 'all' && projects.length > 0,
    left = t.waits.filter((w) => !w.done).length,
    [asked, ask] = useState<'wait' | 'work' | 'make' | null>(null);
  // Which project, where there is a choice.
  const which: FieldSpec[] =
    projects.length > 1
      ? [{ name: 'projectId', label: 'Project', type: 'select', options: projects.map((p) => [p.id, p.name]) }]
      : [];
  const inProject = (v: Record<string, unknown>): string => (v['projectId'] as string | undefined) ?? projects[0]!.id;
  return (
    <>
      <div className="stack">
        <h3 className="overline">
          <Hourglass aria-hidden />
          Waiting on
        </h3>
        {t.waits.length > 0 && (
          <div>
            {t.waits.map((w) => (
              <div className="fact" key={w.id}>
                {w.done && <Check aria-hidden />}
                <span className="grow">
                  <Link to={w.type === 'task' ? to(w.id) : `/projects/${w.projectId}?milestone=${w.id}`}>{w.name}</Link>
                  <span className="meta">
                    {w.done
                      ? 'Done'
                      : [
                          w.type === 'milestone' ? 'Milestone' : (w.assigneeName ?? 'Nobody yet'),
                          w.on && `${w.type === 'milestone' ? 'target' : 'due'} ${shortDate(w.on, today)}`,
                        ]
                          .filter(Boolean)
                          .join(', ')}
                  </span>
                </span>
                {!readOnly && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Stop waiting on ${w.name}`}
                    onClick={() => void go('tasks.stop_waiting', { id: t.id, on: { type: w.type, id: w.id } })}
                  >
                    <X aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {!readOnly && !t.completedAt && (
          <button type="button" className="btn soft full" onClick={() => ask('wait')}>
            <Plus aria-hidden />
            Wait for a task{projects.length > 0 && ' or milestone'}
          </button>
        )}
        {left > 0 ? (
          <p className="meta">
            When {left > 1 ? 'they are all' : 'it is'} done, whoever has this task is told it’s ready to start.
          </p>
        ) : (
          t.waits.length > 0 && !t.completedAt && <p className="meta">Ready to start.</p>
        )}
        {t.holdsUp.length > 0 && (
          <p className="meta">
            Waiting on this one:{' '}
            {t.holdsUp.map((h, i) => (
              <span key={h.id}>
                {i > 0 && ', '}
                <Link className="link" to={to(h.id)}>
                  {h.title}
                </Link>
              </span>
            ))}
          </p>
        )}
      </div>
      {(canWork || t.workItems.length > 0) && (
        <>
          <hr className="hr" />
          <div className="stack">
            <h3 className="overline">
              <CircleDashed aria-hidden />
              Work items
            </h3>
            {t.workItems.length > 0 && (
              <div>
                {t.workItems.map((w) => (
                  <Fact key={w.id} icon={w.doneAt ? Check : CircleDashed} end={w.doneAt && 'Done'}>
                    <Link to={`/projects/${w.projectId}?work=${w.id}`}>{w.title}</Link>
                  </Fact>
                ))}
              </div>
            )}
            {canWork && !readOnly && (
              <>
                <button type="button" className="btn soft full" onClick={() => ask('work')}>
                  <Plus aria-hidden />
                  Add a work item
                </button>
                {!t.routineId && (
                  <button type="button" className="btn full" onClick={() => ask('make')}>
                    <CircleDashed aria-hidden />
                    Make it a work item
                  </button>
                )}
              </>
            )}
          </div>
        </>
      )}
      {asked === 'wait' && <WaitPicker t={t} onClose={() => ask(null)} />}
      {asked === 'work' && (
        <FormDialog
          narrow
          title="Add a work item"
          intro={`Part of “${t.title}”.`}
          submit="Add"
          onClose={() => ask(null)}
          fields={[...WORK_FIELDS, ...which]}
          onSubmit={(v) =>
            act('work_items.create', {
              projectId: inProject(v),
              taskId: t.id,
              title: v['title'],
              details: v['details'],
            })
          }
        />
      )}
      {asked === 'make' &&
        (which.length ? (
          <FormDialog
            narrow
            title="Make it a work item"
            intro={GOES}
            submit="Make it a work item"
            onClose={() => ask(null)}
            fields={which}
            onSubmit={(v) => make(inProject(v))}
          />
        ) : (
          <Confirm
            title="Make it a work item"
            action="Make it a work item"
            onClose={() => ask(null)}
            onConfirm={() => make(projects[0]!.id)}
          >
            {GOES}
            {t.private &&
              t.workItems.length > 0 &&
              ' Its own work items are deleted, since everyone with the project would see them.'}
          </Confirm>
        ))}
    </>
  );
  async function make(projectId: string): Promise<void> {
    const { id } = await call('tasks.make_work_item', { id: t.id, projectId });
    // The project with its new work item, then off the task, then everything else.
    await queryClient.fetchQuery({
      queryKey: ['projects.get', { id: projectId }],
      queryFn: () => call('projects.get', { id: projectId }, true),
      staleTime: 0,
    });
    await nav(`/projects/${projectId}?work=${id}`, { replace: true });
    await refresh(t.id);
  }
}
const GOES =
  'It keeps its title, notes and milestone. Its dates, its person, what it waits on, its repeats and its other links go. It is off everyone’s lists until it is a task again.';
export const WORK_FIELDS: FieldSpec[] = [
  { name: 'title', label: 'What needs doing', required: true, max: 200 },
  { name: 'details', label: 'Details', type: 'textarea' },
];

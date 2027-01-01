import type { ActionInput } from '@lp/server/api';
import { addDays, daysBetween, isDate } from '@lp/shared';
import {
  ArrowRight,
  CalendarRange,
  Columns3,
  Copy,
  Flag,
  Layers,
  ListTree,
  Pause,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { DocumentBrowser } from '../documents-browser.tsx';
import { whereFields } from '../kept.tsx';
import { SharedLinks } from '../shared-links.tsx';
import type { House } from '../lib/house.ts';
import { call, refresh, useAct, useAction, useDo, useMe, useActionPages } from '../lib/api.ts';
import { fullDate, money, plural, shortDate } from '../lib/format.ts';
import {
  Avatars,
  Badge,
  Modal,
  Back,
  Chip,
  Confirm,
  Empty,
  Form,
  Folder,
  FormDialog,
  GearButton,
  Loading,
  PageHead,
  Problem,
  Progress,
  Segmented,
  usePeople,
  type FieldSpec,
} from '../ui.tsx';
import { useKept, useWide } from '../lib/layout.ts';
import { groups, lateText, type Milestone, type Project as Whole } from '../lib/plan.ts';
import { Bar, CloseLink, Fact, Panes } from '../panes.tsx';
import { Board, Lines, OpenCard, Outline, PlanTimeline, useCan, type Ask, type Open } from './project-plan.tsx';
import { WORK_FIELDS } from './task-plan.tsx';
import { AddTask, LinkPicker } from './tasks.tsx';

/** A trip's budget: planned against spent, with its lines. */
export function Budget({
  id,
  planned,
  spent,
  lines,
  canEdit,
}: {
  id: string;
  planned: number | null;
  spent: number;
  lines: { id: string; name: string; amountCents: number }[];
  canEdit: boolean;
}) {
  const go = useDo(),
    act = useAct(),
    [adding, setAdding] = useState(false);
  return (
    <section className="card pad stack">
      <div className="row between">
        <h2>Budget</h2>
        {canEdit && (
          <button type="button" className="link" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add spending
          </button>
        )}
      </div>
      <div>
        <span className="figure">{money(spent)}</span>{' '}
        <span className="meta">{planned === null ? 'spent, no budget set' : `of ${money(planned)} planned`}</span>
      </div>
      {planned !== null && planned > 0 && (
        <Progress
          value={spent}
          of={planned}
          label={spent > planned ? `${money(spent - planned)} over` : `${Math.round((spent / planned) * 100)}% spent`}
        />
      )}
      {lines.length > 0 && (
        <dl className="kv">
          {lines.map((l) => (
            <div key={l.id}>
              <dt>{l.name}</dt>
              <dd className="row">
                {money(l.amountCents)}
                {canEdit && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove ${l.name}`}
                    onClick={() => void go('trips.remove_budget_line', { id: l.id }, 'Removed')}
                  >
                    <X aria-hidden />
                  </button>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {adding && (
        <FormDialog
          narrow
          title="Add spending"
          submit="Add"
          onClose={() => setAdding(false)}
          fields={[
            { name: 'name', label: 'What for', required: true, max: 100 },
            { name: 'amountCents', label: 'Amount in dollars', type: 'money', required: true, placeholder: '49.95' },
          ]}
          onSubmit={(v) => act('trips.add_budget_line', { id, ...v } as ActionInput<'trips.add_budget_line'>)}
        />
      )}
    </section>
  );
}
export function Notes({ value, save, canEdit }: { value: string; save: (notes: string) => void; canEdit: boolean }) {
  return (
    <section className="card pad stack">
      <h2>Notes</h2>
      {canEdit ? (
        <textarea
          key={value}
          className="input"
          aria-label="Notes"
          defaultValue={value}
          onBlur={(e) => e.target.value !== value && save(e.target.value)}
        />
      ) : (
        <p style={{ whiteSpace: 'pre-wrap' }}>{value || 'None'}</p>
      )}
    </section>
  );
}
export const STATUS = { active: 'Active', planned: 'Planned', on_hold: 'On hold', done: 'Done' } as const;
type Status = keyof typeof STATUS;
/** `house` asks where in it the work is, and links the project to that. */
export function ProjectForm({
  initial,
  onClose,
  id,
  house,
}: {
  initial?: Record<string, unknown>;
  id?: string;
  house?: Pick<House, 'id' | 'rooms' | 'appliances'>;
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    me = useMe(),
    categories = useAction('categories.list', {}).data ?? [];
  const fields: FieldSpec[] = [
    { name: 'name', label: 'Name', required: true, max: 100 },
    {
      name: 'categoryId',
      label: 'Category',
      type: 'select',
      options: [['', 'None'], ...categories.map((c) => [c.id, c.name] as const)],
      half: true,
    },
    { name: 'budgetPlannedCents', label: 'Budget in dollars', type: 'money', half: true },
    { name: 'startedOn', label: 'Starts', type: 'date', half: true, required: true },
    { name: 'targetDate', label: 'Target date', type: 'date', half: true },
    ...(id
      ? []
      : [
          {
            name: 'status',
            label: 'Status',
            type: 'select',
            options: [
              ['active', STATUS.active],
              ['planned', STATUS.planned],
              ...(house ? [['done', 'Already done'] as const] : []),
            ],
          } satisfies FieldSpec,
        ]),
    ...(house ? whereFields(house) : []),
    { name: 'ownerIds', label: 'Who is on it', type: 'people' },
  ];
  return (
    <FormDialog
      title={id ? 'Edit project' : 'New project'}
      submit={id ? 'Save' : 'Add project'}
      onClose={() => onClose()}
      fields={fields}
      initial={id ? (initial ?? {}) : { startedOn: me.today, ownerIds: [me.member.id], ...initial }}
      onSubmit={async ({ roomId, applianceId, ...v }) => {
        if (id) await act('projects.update', { id, ...v });
        else {
          const r = await act('projects.create', {
            ...v,
            ...(house && {
              links: [
                { type: 'purchase', id: house.id, about: true },
                ...(roomId ? [{ type: 'room', id: roomId }] : []),
                ...(applianceId ? [{ type: 'purchase', id: applianceId, about: true }] : []),
              ],
            }),
          } as ActionInput<'projects.create'>);
          onClose(r.id);
        }
      }}
    />
  );
}
type Line = Whole['budgetLines'][number];
type Bought = Whole['purchases'][number];
const inMilestone = (p: Whole): FieldSpec[] =>
  p.milestones.length
    ? [
        {
          name: 'milestoneId',
          label: 'Milestone',
          type: 'select',
          options: [['', 'None'], ...p.milestones.map((m) => [m.id, m.name] as const)],
        },
      ]
    : [];
const FEW = 8;
/** What was planned and spent, by milestone, then each thing it was spent on. Linked purchases are among them. */
function ProjectBudget({ p, canEdit }: { p: Whole; canEdit: boolean }) {
  const act = useAct(),
    go = useDo(),
    [all, setAll] = useState(false),
    [open, setOpen] = useState<'add' | { line: Line } | { bought: Bought } | null>(null);
  const planned = p.budgetPlannedCents,
    spent = p.spentCents,
    shown = p.milestones.filter((m) => m.budgetPlannedCents !== null || m.spentCents > 0),
    given = p.milestones.reduce((a, m) => a + (m.budgetPlannedCents ?? 0), 0),
    nameOf = (id: string | null) => p.milestones.find((m) => m.id === id)?.name;
  const lines = [
    ...p.budgetLines.map((line) => ({
      id: line.id,
      name: line.name,
      cents: line.amountCents,
      in: line.milestoneId,
      line,
    })),
    ...p.purchases
      .filter((b) => b.priceCents !== null && !b.isAbout)
      .map((bought) => ({
        id: bought.id,
        name: bought.name,
        cents: bought.priceCents!,
        in: bought.milestoneId,
        bought,
      })),
  ];
  const line = open && typeof open === 'object' && 'line' in open ? open.line : null,
    bought = open && typeof open === 'object' && 'bought' in open ? open.bought : null;
  return (
    <section className="card pad stack">
      <div className="row between">
        <h2>Budget</h2>
        {canEdit && (
          <button type="button" className="link" onClick={() => setOpen('add')}>
            <Plus aria-hidden />
            Add spending
          </button>
        )}
      </div>
      <div>
        <span className="figure">{money(spent)}</span>{' '}
        <span className="meta">{planned === null ? 'spent, no budget set' : `of ${money(planned)} planned`}</span>
      </div>
      {planned !== null && planned > 0 && (
        <Progress
          value={spent}
          of={planned}
          label={spent > planned ? `${money(spent - planned)} over` : `${Math.round((spent / planned) * 100)}% spent`}
        />
      )}
      {shown.length > 0 && (
        <div>
          {shown.map((m) => {
            const over = m.budgetPlannedCents === null ? 0 : m.spentCents - m.budgetPlannedCents;
            return (
              <Fact
                key={m.id}
                meta={
                  m.budgetPlannedCents !== null && (
                    <Bar value={m.spentCents} of={m.budgetPlannedCents} tone={over > 0 ? 'warn' : ''} />
                  )
                }
                end={
                  <>
                    {money(m.spentCents)}
                    {m.budgetPlannedCents !== null && ` of ${money(m.budgetPlannedCents)}`}
                    {over > 0 && <span className="meta danger">{money(over)} over</span>}
                  </>
                }
              >
                <Link to={`/projects/${p.id}?milestone=${m.id}`}>{m.name}</Link>
              </Fact>
            );
          })}
        </div>
      )}
      {planned !== null && given > 0 && given !== planned && (
        <p className="meta">
          {given < planned
            ? `${money(planned - given)} of the plan isn’t in a milestone.`
            : `The milestones plan ${money(given - planned)} more than the project.`}
        </p>
      )}
      {lines.length > 0 && (
        <div>
          {lines.slice(0, all ? undefined : FEW).map((l) => {
            const under = [nameOf(l.in), 'bought' in l && 'Purchase'].filter(Boolean).join(' · ');
            return (
              <Fact key={l.id} meta={under} end={money(l.cents)}>
                {canEdit ? (
                  <button
                    type="button"
                    className="link plain"
                    onClick={() => setOpen('bought' in l ? { bought: l.bought } : { line: l.line })}
                  >
                    {l.name}
                    <span className="sr">, change it</span>
                  </button>
                ) : (
                  l.name
                )}
              </Fact>
            );
          })}
          {lines.length > FEW && (
            <button type="button" className="link" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${lines.length}`}
            </button>
          )}
        </div>
      )}
      <p className="meta">A purchase linked to this project counts here on its own.</p>
      {open === 'add' && (
        <FormDialog
          narrow
          title="Add spending"
          submit="Add"
          onClose={() => setOpen(null)}
          fields={[
            { name: 'name', label: 'What for', required: true, max: 100 },
            { name: 'amountCents', label: 'Amount in dollars', type: 'money', required: true, placeholder: '49.95' },
            ...inMilestone(p),
          ]}
          onSubmit={(v) =>
            act('projects.add_budget_line', { id: p.id, ...v } as ActionInput<'projects.add_budget_line'>)
          }
        />
      )}
      {line && (
        <Modal narrow title="Change spending" onClose={() => setOpen(null)}>
          <Form
            submit="Save"
            initial={line}
            fields={[
              { name: 'name', label: 'What for', required: true, max: 100 },
              { name: 'amountCents', label: 'Amount in dollars', type: 'money', required: true },
              ...inMilestone(p),
            ]}
            onSubmit={async (v) => {
              await act('projects.update_budget_line', { id: line.id, ...v });
              setOpen(null);
            }}
          >
            <button
              type="button"
              className="link danger"
              onClick={() => {
                setOpen(null);
                void go('projects.remove_budget_line', { id: line.id }, 'Removed');
              }}
            >
              <Trash2 aria-hidden />
              Remove
            </button>
          </Form>
        </Modal>
      )}
      {bought && (
        <FormDialog
          narrow
          title={bought.name}
          submit="Save"
          onClose={() => setOpen(null)}
          intro={
            <>
              {money(bought.priceCents)}, from{' '}
              <Link className="link" to={`/purchases/${bought.id}`}>
                the purchase
              </Link>
              . {p.milestones.length > 0 && 'Choose the milestone it counts in.'}
            </>
          }
          initial={bought}
          fields={inMilestone(p)}
          onSubmit={async (v) => {
            if (p.milestones.length)
              await act('projects.link', {
                id: p.id,
                to: { type: 'purchase', id: bought.id },
                milestoneId: v['milestoneId'],
              });
          }}
        />
      )}
    </section>
  );
}
function MilestoneForm({ p, m, onClose }: { p: Whole; m: Milestone | null; onClose: () => void }) {
  const act = useAct(),
    me = useMe();
  return (
    <FormDialog
      title={m ? 'Edit milestone' : 'New milestone'}
      submit={m ? 'Save' : 'Add milestone'}
      onClose={onClose}
      initial={m ? { ...m, ownerIds: m.owners.map((o) => o.id) } : { ownerIds: [me.member.id] }}
      fields={[
        { name: 'name', label: 'Name', required: true, max: 100 },
        { name: 'description', label: 'Description', type: 'textarea' },
        {
          name: 'completedWhen',
          label: 'Completed when',
          type: 'textarea',
          help: 'What is true once it is done, such as “The inspector has signed off”.',
        },
        { name: 'targetDate', label: 'Target date', type: 'date', half: true },
        { name: 'budgetPlannedCents', label: 'Budget in dollars', type: 'money', half: true },
        { name: 'ownerIds', label: 'Owners', type: 'people' },
      ]}
      onSubmit={(v) =>
        m
          ? act('milestones.update', { id: m.id, ...v })
          : act('milestones.create', { projectId: p.id, ...v } as ActionInput<'milestones.create'>)
      }
    />
  );
}
function CopyForm({ p, onClose }: { p: Whole; onClose: () => void }) {
  const act = useAct(),
    nav = useNavigate(),
    { today, access } = useMe(),
    mayTask = access.tasks === 'all' || access.tasks === 'own',
    targets = [
      ...p.milestones.filter((m) => m.targetDate),
      ...(p.targetDate ? [{ ...p, name: 'The whole project' }] : []),
    ];
  return (
    <FormDialog
      title="Copy this project"
      submit="Copy project"
      onClose={onClose}
      initial={{ name: p.name, startedOn: today, tasks: mayTask, workItems: true, people: true, budget: true }}
      fields={[
        { name: 'name', label: 'Name', required: true, max: 100 },
        { name: 'startedOn', label: 'Starts', type: 'date', required: true },
        { name: 'tasks', label: 'Milestones and tasks', type: 'check', section: 'Bring along' },
        { name: 'workItems', label: 'Work items', type: 'check' },
        { name: 'people', label: 'Who each one is for', type: 'check' },
        { name: 'budget', label: 'Planned budget', type: 'check' },
      ]}
      preview={(v) => {
        const by = isDate(String(v['startedOn'])) ? daysBetween(p.startedOn, v['startedOn'] as string) : 0,
          of = v['tasks'] ? targets : targets.filter((x) => x.id === p.id);
        return (
          <>
            {by !== 0 && (
              <div>
                <h3 className="overline">
                  Every date moves {plural(Math.abs(by), 'day')} {by > 0 ? 'later' : 'earlier'}
                </h3>
                <dl className="kv">
                  {of.slice(0, 6).map((x) => (
                    <div key={x.id}>
                      <dt>{x.name}</dt>
                      <dd>
                        {shortDate(x.targetDate!, today)} <ArrowRight className="ms-to" aria-label="becomes" />{' '}
                        {fullDate(addDays(x.targetDate!, by))}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
            <p className="meta">Everything starts out not done. Spending, files and notes stay with this project.</p>
          </>
        );
      }}
      onSubmit={async (v) => {
        const { id } = await act('projects.copy', { id: p.id, ...v } as ActionInput<'projects.copy'>);
        await nav(`/projects/${id}`);
      }}
    />
  );
}
/** The forms that what is on the page opens. They are here so that turning a tablet doesn't lose what is half typed. */
function Asked({ p, a, onClose }: { p: Whole; a: Ask; onClose: () => void }) {
  const act = useAct(),
    [, set] = useSearchParams(),
    me = useMe(),
    people = usePeople();
  if (a.do === 'task')
    return <AddTask link={{ type: 'project', id: p.id }} milestoneId={a.milestoneId} onClose={onClose} />;
  if (a.do === 'milestone') return <MilestoneForm p={p} m={a.milestone} onClose={onClose} />;
  if (a.do === 'work' || a.do === 'edit-work') {
    const w = a.do === 'edit-work' ? a.work : null,
      in_ = a.do === 'work' && p.milestones.find((m) => m.id === a.milestoneId)?.name;
    return (
      <FormDialog
        narrow
        title={w ? 'Edit work item' : 'Add a work item'}
        intro={w ? null : `${in_ ? `In ${in_}. ` : ''}It isn’t a task yet, so it is on nobody’s list.`}
        submit={w ? 'Save' : 'Add'}
        onClose={onClose}
        initial={w ?? {}}
        fields={WORK_FIELDS}
        onSubmit={(v) =>
          a.do === 'work'
            ? act('work_items.create', {
                projectId: p.id,
                milestoneId: a.milestoneId,
                title: v['title'],
                details: v['details'],
              })
            : act('work_items.update', { id: a.work.id, ...v })
        }
      />
    );
  }
  if (a.do === 'make-task')
    return (
      <FormDialog
        narrow
        title="Make it a task"
        submit="Make it a task"
        onClose={onClose}
        initial={{ assigneeId: p.defaultAssignee === 'nobody' ? '' : me.member.id }}
        fields={[
          ...(me.access.tasks === 'own'
            ? []
            : [
                {
                  name: 'assigneeId',
                  label: 'Assigned to',
                  type: 'select',
                  options: [['', 'Nobody yet'], ...people.map((x) => [x.id, x.name] as const)],
                } satisfies FieldSpec,
              ]),
          { name: 'startOn', label: 'Start', type: 'date', half: true },
          { name: 'dueOn', label: 'Due', type: 'date', half: true },
        ]}
        onSubmit={async (v) => {
          const { id } = await call('work_items.make_task', { id: a.work.id, ...v });
          set({ task: id }, { replace: true });
          await refresh();
        }}
      />
    );
  const stone = a.do === 'delete-milestone';
  return (
    <Confirm
      title={stone ? 'Delete this milestone' : 'Delete this work item'}
      action="Delete"
      onClose={onClose}
      onConfirm={async () => {
        await call(stone ? 'milestones.delete' : 'work_items.delete', { id: stone ? a.milestone.id : a.work.id });
        set({}, { replace: true });
        await refresh();
      }}
    >
      {stone
        ? `The tasks, work items and spending in “${a.milestone.name}” stay in the project.`
        : `“${a.work.title}” leaves the project.`}
    </Confirm>
  );
}
const VIEWS = ['outline', 'board', 'timeline'] as const;
function Project({ id }: { id: string }) {
  const { data, error } = useAction('projects.get', { id }),
    me = useMe(),
    { tab: given = '' } = useParams(),
    sees = me.access.documents !== 'none',
    tab = ['budget', 'links', ...(sees ? ['documents'] : [])].includes(given) ? given : 'plan',
    files = useAction('documents.tree', { for: { type: 'project', id } }, sees).data?.all,
    go = useDo(),
    act = useAct(),
    nav = useNavigate(),
    wide = useWide(),
    can = useCan(),
    [q] = useSearchParams(),
    [view, setView] = useKept('project', VIEWS, 'outline'),
    [asked, ask] = useState<Ask | null>(null),
    [dialog, setDialog] = useState<'edit' | 'delete' | 'link' | 'settings' | 'copy' | null>(null);
  const type = (['milestone', 'task', 'work'] as const).find((k) => q.get(k)),
    open: Open | null = type ? { type, id: q.get(type)! } : null,
    alone = !wide && !!open,
    // A phone shows what is open by itself, then goes back to the same place in the list.
    place = useRef(0),
    openId = open?.id;
  useLayoutEffect(() => {
    if (wide) return;
    window.scrollTo(0, openId ? 0 : place.current);
  }, [wide, openId]);
  const p = data?.id === id ? data : undefined;
  if (!p)
    return error ? (
      <>
        <Back to="/projects">Projects</Back>
        <Problem error={error} />
      </>
    ) : (
      <Loading />
    );
  const links = [
      ...p.contacts.map((c) => ({ type: 'contact' as const, ...c })),
      ...p.trips.map((c) => ({ type: 'trip' as const, ...c })),
      ...p.purchases.map((c) => ({ type: 'purchase' as const, ...c })),
      ...p.autos.map((c) => ({ type: 'auto' as const, ...c })),
      ...p.rooms.map((c) => ({ type: 'room' as const, ...c })),
    ],
    late = p.milestones.filter((m) => m.late).length,
    day = (d: string | null): string => (d ? shortDate(d, me.today) : 'None');
  const facts: [string, string, (string | false | null)?][] = [
    ['Target date', day(p.targetDate), p.late && lateText(p.late)],
    ...(can.noTasks
      ? []
      : ([
          ['Earliest task start', day(p.startsOn)],
          ['Latest task due', day(p.dueOn)],
        ] as [string, string][])),
    ...(p.milestones.length
      ? ([
          [
            'Milestones',
            `${p.milestones.filter((m) => m.completedAt).length} of ${p.milestones.length} complete`,
            late > 0 && `${late} running late`,
          ],
        ] as [string, string, string | false][])
      : []),
    ...(can.noTasks ? [] : ([['Tasks', `${p.progress.done} of ${p.progress.total} done`]] as [string, string][])),
  ];
  const mine = open?.type === 'milestone' && groups(p).all.find((g) => g.milestone!.id === open.id);
  const shown = { p, open, ask };
  const page = alone ? (
    <>
      <Back to={`/projects/${id}`}>{p.name}</Back>
      <OpenCard {...shown} open={open} />
      {mine && (
        <section className="card clip ms" aria-label="What is in it">
          <Lines g={mine} under={groups(p).under} open={open} ask={ask} />
        </section>
      )}
    </>
  ) : (
    <>
      <Back to="/projects">Projects</Back>
      <PageHead
        big
        title={p.name}
        sub={`${p.startedOn > me.today ? 'Starts' : 'Started'} ${fullDate(p.startedOn)}${can.project ? '' : ` · ${STATUS[p.status as Status]}`}`}
      >
        <Avatars people={p.owners} />
        {can.project && (
          <>
            <button type="button" className="btn" onClick={() => setDialog('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
            <select
              className="input slim"
              aria-label="Status"
              value={p.status}
              onChange={(e) => {
                const status = e.target.value as Status;
                void go('projects.update', { id, status }, `Project is ${STATUS[status].toLowerCase()}`);
              }}
            >
              {(['planned', 'active', 'on_hold', 'done'] as const).map((s) => (
                <option key={s} value={s}>
                  {STATUS[s]}
                </option>
              ))}
            </select>
            <GearButton label="Project settings" onClick={() => setDialog('settings')} />
          </>
        )}
        <CloseLink to="/projects" />
      </PageHead>
      {p.status === 'on_hold' && (
        <div className="note t-amber">
          <Pause aria-hidden />
          <div className="grow">
            On hold{p.statusSince && ` since ${shortDate(p.statusSince, me.today)}`}. Its open tasks are off Home and
            everyone’s lists, and nothing in it counts as late.
          </div>
          {can.project && (
            <button
              type="button"
              className="btn"
              onClick={() => void go('projects.update', { id, status: 'active' }, 'Project is active')}
            >
              Pick it up again
            </button>
          )}
        </div>
      )}
      <section className="card ms-facts" aria-label="Where it stands">
        {facts.map(([k, v, more]) => (
          <div key={k}>
            <span className="meta">{k}</span>
            <span className="strong">{v}</span>
            {more && <span className="ms-warn">{more}</span>}
          </div>
        ))}
      </section>
      <Folder
        label="Sections"
        value={tab}
        tabs={[
          ['plan', 'Plan'],
          ['budget', 'Budget'],
          ...(sees ? [['documents', `Documents${files ? ` (${files})` : ''}`]] : []),
          ['links', `Links${p.links.length ? ` (${p.links.length})` : ''}`],
        ].map(([t, name]) => ({ id: t!, name: name!, to: `/projects/${id}${t === 'plan' ? '' : `/${t}`}` }))}
      >
        {tab === 'documents' ? (
          <DocumentBrowser of={{ type: 'project', id }} hint="Drop quotes, plans or photos" />
        ) : tab === 'links' ? (
          <SharedLinks of={{ type: 'project', id, name: p.name }} links={p.links as never} can={can.project} />
        ) : tab === 'budget' ? (
          <ProjectBudget p={p} canEdit={can.project} />
        ) : (
          <div className={`split ms-split ${view === 'outline' || open ? '' : 'full'} ${open ? 'open' : ''}`}>
            {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- it only remembers how far down the page was */}
            <div className="stack" onClickCapture={() => (place.current = window.scrollY)}>
              <div className="row between wrap">
                <Segmented
                  label="Show as"
                  value={view}
                  onChange={setView}
                  options={[
                    [
                      'outline',
                      <>
                        <ListTree aria-hidden />
                        Outline
                      </>,
                    ],
                    [
                      'board',
                      <>
                        <Columns3 aria-hidden />
                        Board
                      </>,
                    ],
                    [
                      'timeline',
                      <>
                        <CalendarRange aria-hidden />
                        Timeline
                      </>,
                    ],
                  ]}
                />
                {can.project && (
                  <button type="button" className="btn" onClick={() => ask({ do: 'milestone', milestone: null })}>
                    <Flag aria-hidden />
                    Add milestone
                  </button>
                )}
              </div>
              {view === 'board' ? (
                <Board {...shown} />
              ) : view === 'timeline' ? (
                <PlanTimeline {...shown} />
              ) : (
                <Outline {...shown} />
              )}
            </div>
            {open && (
              <div className="ms-open">
                <OpenCard {...shown} open={open} />
              </div>
            )}
            <div className="stack ms-rest">
              <Notes
                value={p.notes}
                canEdit={can.project}
                save={(notes) => void go('projects.update', { id, notes })}
              />
              <section className="card pad stack">
                <h2>Goes with</h2>
                {links.length ? (
                  <div className="chips">
                    {links.map((l) => (
                      <Chip
                        key={l.id}
                        link={l}
                        {...(can.project
                          ? { onRemove: () => void go('projects.unlink', { id, to: { type: l.type, id: l.id } }) }
                          : {})}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="muted">Nothing yet.</p>
                )}
                {can.project && (
                  <button type="button" className="btn soft" onClick={() => setDialog('link')}>
                    Add something
                  </button>
                )}
              </section>
              {can.project && (
                <div className="row wrap between">
                  <button type="button" className="link" onClick={() => setDialog('copy')}>
                    <Copy aria-hidden />
                    Copy this project
                  </button>
                  <button type="button" className="link danger" onClick={() => setDialog('delete')}>
                    <Trash2 aria-hidden />
                    Delete project
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </Folder>
    </>
  );
  return (
    <>
      {page}
      {asked && <Asked p={p} a={asked} onClose={() => ask(null)} />}
      {dialog === 'edit' && (
        <ProjectForm id={id} initial={{ ...p, ownerIds: p.owners.map((o) => o.id) }} onClose={() => setDialog(null)} />
      )}
      {dialog === 'copy' && <CopyForm p={p} onClose={() => setDialog(null)} />}
      {dialog === 'settings' && (
        <FormDialog
          narrow
          title="Project settings"
          submit="Save"
          onClose={() => setDialog(null)}
          initial={{ defaultAssignee: p.defaultAssignee }}
          fields={[
            {
              name: 'defaultAssignee',
              label: 'New tasks without an owner go to',
              type: 'select',
              options: [
                ['creator', 'Whoever adds them'],
                ['nobody', 'Nobody'],
              ],
              help: 'A task with nobody on it stays in this project and under Everyone in Tasks. It isn’t on anyone’s Home until someone takes it. Tasks an agent adds follow this too.',
            },
          ]}
          onSubmit={(v) => act('projects.update', { id, ...v })}
        />
      )}
      {dialog === 'link' && (
        <LinkPicker
          types={['contact', 'trip', 'purchase', 'auto', 'room']}
          onClose={() => setDialog(null)}
          onPick={(to) => go('projects.link', { id, to: to as { type: 'contact'; id: string } })}
        />
      )}
      {dialog === 'delete' && (
        <Confirm
          files={!!p.folder}
          title="Delete this project"
          action="Delete"
          onClose={() => setDialog(null)}
          onConfirm={async (files) => {
            await nav('/projects');
            await go('projects.delete', { id, files }, 'Project deleted');
          }}
        >
          Its tasks stay on your lists. Its milestones and work items go.
        </Confirm>
      )}
    </>
  );
}
export default function Projects() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    { pages, error } = useActionPages('projects.list', { status: 'all' }, (p) => p.length, {
      enabled: !id || wide,
      // The counts and categories here are of all of them.
      all: true,
    }),
    data = pages?.flat(),
    [status, setStatus] = useState<Status>('active'),
    [category, setCategory] = useState(''),
    [adding, setAdding] = useState(false);
  if (id)
    return (
      <Panes
        label="Projects"
        open={id}
        alone
        head={<PageHead title="Projects" second />}
        list={
          data ? (
            (['active', 'planned', 'on_hold', 'done'] as const).map((s) => {
              const of = data.filter((p) => p.status === s);
              return (
                of.length > 0 && (
                  <section key={s}>
                    <div className="line-head">
                      <h2>{STATUS[s]}</h2>
                      <span>{of.length}</span>
                    </div>
                    {of.map((p) => (
                      <Link
                        key={p.id}
                        className="line tall"
                        to={`/projects/${p.id}`}
                        aria-current={p.id === id ? 'true' : undefined}
                      >
                        <span className="grow">
                          <span className="title">{p.name}</span>
                          {me.access.tasks !== 'none' && <Bar value={p.progress.done} of={p.progress.total} />}
                        </span>
                        <span className="meta">
                          {p.targetDate && (
                            <span className={p.late ? 'warning' : ''} title={p.late ? lateText(p.late) : undefined}>
                              {shortDate(p.targetDate, me.today)}
                              {p.late && <span className="sr">, {lateText(p.late)}</span>}
                            </span>
                          )}
                          {me.access.tasks !== 'none' && (
                            <span className="meta">
                              {p.progress.done} of {p.progress.total}
                            </span>
                          )}
                        </span>
                      </Link>
                    ))}
                  </section>
                )
              );
            })
          ) : error ? (
            <Problem error={error} />
          ) : (
            <Loading />
          )
        }
      >
        <Project key={id} id={id} />
      </Panes>
    );
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const count = (s: string) => data.filter((p) => p.status === s).length,
    categories = [...new Map(data.filter((p) => p.categoryId).map((p) => [p.categoryId!, p.categoryName!]))],
    shown = data.filter((p) => p.status === status && (!category || p.categoryId === category));
  return (
    <>
      <PageHead
        title="Projects"
        sub={`${count('active')} active · ${count('planned')} planned · ${count('on_hold')} on hold · ${count('done')} done`}
      >
        {me.access.projects === 'all' && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            New project
          </button>
        )}
      </PageHead>
      <div className="row wrap">
        <Segmented
          label="Status"
          value={status}
          onChange={setStatus}
          options={(['active', 'planned', 'on_hold', 'done'] as const).map((x) => [x, STATUS[x]])}
        />
        {categories.length > 0 && (
          <div className="scroll-x" role="group" aria-label="Category">
            <button type="button" className="filter" aria-pressed={!category} onClick={() => setCategory('')}>
              All
            </button>
            {categories.map(([cid, name]) => (
              <button
                type="button"
                key={cid}
                className="filter"
                aria-pressed={category === cid}
                onClick={() => setCategory(cid)}
              >
                {name}
              </button>
            ))}
          </div>
        )}
      </div>
      {shown.length ? (
        <div className="cards">
          {shown.map((p) => (
            <div key={p.id} className="card pad stack">
              <div className="row between top">
                <div>
                  <h2>
                    <Link to={`/projects/${p.id}`}>{p.name}</Link>
                  </h2>
                  <p className="meta">
                    {[p.categoryName, p.targetDate ? `Target ${shortDate(p.targetDate, me.today)}` : 'No target date']
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                <Avatars people={p.owners} />
              </div>
              {p.late && (
                <div>
                  <Badge tint="amber">{lateText(p.late)}</Badge>
                </div>
              )}
              {me.access.tasks !== 'none' && (
                <Progress
                  value={p.progress.done}
                  of={p.progress.total}
                  label={`${p.progress.done} of ${plural(p.progress.total, 'task')}`}
                />
              )}
              {p.links.length > 0 && (
                <div className="chips">
                  {p.links.map((l) => (
                    <Chip key={l.id} link={l} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="card">
          <Empty
            icon={Layers}
            title={
              {
                active: 'No projects yet',
                planned: 'Nothing planned',
                on_hold: 'Nothing on hold',
                done: 'No finished projects yet',
              }[status]
            }
          >
            A project groups tasks, a budget, people and files.
          </Empty>
        </div>
      )}
      {adding && (
        <ProjectForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(`/projects/${made}`);
          }}
        />
      )}
    </>
  );
}

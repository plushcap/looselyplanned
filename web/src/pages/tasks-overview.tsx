import type { ActionOutput } from '@lp/server/api';
import { addDays, toUtc } from '@lp/shared';
import { Calendar, Check, Flag, Layers, Mail, Phone, Target, Wallet } from 'lucide-react';
import { Link } from 'react-router';
import { useAction, useMe } from '../lib/api.ts';
import { dueGroup, endOfWeek } from '../lib/days.ts';
import { dueText, longDay, money, plural, shortDate } from '../lib/format.ts';
import { Bar, Block, Fact, Related } from '../panes.tsx';
import {
  Avatar,
  CheckCircle,
  Empty,
  ItemLink,
  Loading,
  Problem,
  usePeople,
  useComplete,
  type TaskLine,
} from '../ui.tsx';

const MOST = 200;
/** The household's open tasks by date, or a Kid's own. */
export function useOpenTasks() {
  const { access } = useMe();
  return useAction(
    'tasks.list',
    { view: access.tasks === 'own' ? 'mine' : 'everyone', sort: 'due', limit: MOST },
    access.tasks !== 'none',
  );
}
function TaskFact({ t, check }: { t: TaskLine; check?: boolean }) {
  const { today, access } = useMe(),
    complete = useComplete(),
    late = t.dueOn && t.dueOn < today;
  return (
    <Fact
      pre={
        check ? (
          <CheckCircle
            title={t.title}
            done={false}
            onClick={() => void complete(t)}
            disabled={access.tasks === 'view'}
          />
        ) : (
          t.assigneeName && <Avatar name={t.assigneeName} tint={t.assigneeTint} />
        )
      }
      end={
        <span className={late ? 'danger' : ''}>
          {late && 'Overdue, '}
          {dueText(t.dueOn, today)}
        </span>
      }
    >
      <ItemLink type="task" id={t.id}>
        {t.title}
      </ItemLink>
    </Fact>
  );
}
/** What the Tasks page shows beside the list until a task is opened. */
export function TasksOverview() {
  const { today, access } = useMe(),
    { data: open, error } = useOpenTasks(),
    people = usePeople(),
    projects = useAction('projects.list', {}, access.projects !== 'none').data ?? [];
  if (!open) return error ? <Problem error={error} /> : <Loading />;
  const { tasks } = open,
    now = tasks.filter((t) => t.dueOn && t.dueOn <= today),
    high = tasks.filter((t) => t.priority === 'high' && t.dueOn && t.dueOn > today).slice(0, 8),
    days = Array.from({ length: 14 }, (_, n) => {
      const on = addDays(today, n);
      return { on, n: tasks.filter((t) => t.dueOn === on).length };
    }),
    most = Math.max(...days.map((d) => d.n), 1),
    whole = open.total <= tasks.length,
    each = people
      .map((p) => {
        const of = tasks.filter((t) => t.assigneeId === p.id);
        return {
          ...p,
          open: of.length,
          late: of.filter((t) => dueGroup(t.dueOn, today) === 'Overdue').length,
          week: of.filter((t) => t.dueOn && t.dueOn >= today && t.dueOn <= endOfWeek(today)).length,
        };
      })
      .filter((p) => p.open),
    left = projects.filter((p) => p.progress.total > p.progress.done).slice(0, 8);
  return (
    <>
      <div>
        <h2>Where things stand</h2>
        <p className="meta">{open.total} open. Pick a task in the list to open it here.</p>
      </div>
      <div className="overview">
        <Block title="Do first">
          {now.length ? (
            now.slice(0, 12).map((t) => <TaskFact key={t.id} t={t} check />)
          ) : (
            <Fact icon={Check}>Nothing is due today or overdue.</Fact>
          )}
          {now.length > 12 && <p className="meta">{now.length - 12} more in the list.</p>}
        </Block>
        <Block title="Next 14 days">
          <div className="spark">
            {days.map((d) => (
              <div key={d.on} className={d.n ? 'some' : ''}>
                <span className="meta" aria-hidden>
                  {d.n || ' '}
                </span>
                <i style={{ height: Math.round((80 * d.n) / most) }} aria-hidden />
                <span className={`meta ${d.on === today ? 'now' : ''}`}>
                  <span className="sr">
                    {longDay(d.on)}: {plural(d.n, 'task')}
                  </span>
                  <span aria-hidden>
                    {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][toUtc(d.on).getUTCDay()]}
                    <br />
                    {Number(d.on.slice(8))}
                  </span>
                </span>
              </div>
            ))}
          </div>
        </Block>
        {high.length > 0 && (
          <Block title="High priority, coming up">
            {high.map((t) => (
              <TaskFact key={t.id} t={t} />
            ))}
          </Block>
        )}
        {whole && each.length > 1 && (
          <Block title="By person">
            {each.map((p) => (
              <Fact
                key={p.id}
                pre={<Avatar name={p.name} tint={p.tint} />}
                meta={<Bar value={p.open} of={Math.max(...each.map((x) => x.open))} />}
                end={
                  <>
                    {p.open} open, {p.week} this week
                    {p.late > 0 && <span className="meta danger">{p.late} overdue</span>}
                  </>
                }
              >
                <span className="strong" aria-hidden>
                  {p.name}
                </span>
              </Fact>
            ))}
          </Block>
        )}
        {left.length > 0 && (
          <Block title="Projects with open tasks">
            {left.map((p) => (
              <Fact
                key={p.id}
                icon={Layers}
                meta={p.targetDate ? `Target ${shortDate(p.targetDate, today)}` : 'No target date'}
                end={`${p.progress.total - p.progress.done} left`}
              >
                <ItemLink type="project" id={p.id}>
                  {p.name}
                </ItemLink>
              </Fact>
            ))}
          </Block>
        )}
        {!tasks.length && (
          <div className="card">
            <Empty icon={Check} title="Nothing is open" />
          </div>
        )}
      </div>
    </>
  );
}

function ProjectBrief({ id, task, milestone }: { id: string; task: string; milestone: string | undefined }) {
  const { data: p } = useAction('projects.get', { id }),
    { today } = useMe();
  if (!p) return null;
  const done = p.tasks.filter((t) => t.completedAt).length,
    others = p.tasks.filter((t) => t.id !== task).slice(0, 5),
    m = p.milestones.find((x) => x.id === milestone);
  return (
    <Related
      title={
        <ItemLink type="project" id={id}>
          {p.name}
        </ItemLink>
      }
    >
      <Bar value={done} of={p.tasks.length} />
      {m && (
        <Fact icon={Flag} end={m.targetDate && shortDate(m.targetDate, today)}>
          <Link to={`/projects/${id}?milestone=${m.id}`}>{m.name}</Link>
        </Fact>
      )}
      <Fact icon={Check} end={`${done} of ${p.tasks.length}`}>
        Tasks done
      </Fact>
      {p.budgetPlannedCents !== null && (
        <Fact icon={Wallet} end={`${money(p.spentCents)} of ${money(p.budgetPlannedCents)}`}>
          Spent
        </Fact>
      )}
      {p.targetDate && (
        <Fact icon={Target} end={shortDate(p.targetDate, today)}>
          Target
        </Fact>
      )}
      {others.map((t) => (
        <Fact key={t.id} end={t.completedAt ? 'Done' : t.dueOn && dueText(t.dueOn, today)}>
          <ItemLink type="task" id={t.id}>
            {t.title}
          </ItemLink>
        </Fact>
      ))}
    </Related>
  );
}
/** A contact, and how to reach them. */
export function ContactBrief({ id, title }: { id: string; title?: string }) {
  const { data: c } = useAction('contacts.get', { id }),
    { today } = useMe();
  if (!c) return null;
  const next = c.dates
    .map((d) => ({ name: d.kind === 'other' ? d.label : d.kind.replaceAll('-', ' '), on: d.next?.on }))
    .filter((d) => d.on)
    .sort((a, b) => a.on!.localeCompare(b.on!))[0];
  return (
    <Related
      title={
        title ?? (
          <ItemLink type="contact" id={id}>
            {c.displayName}
          </ItemLink>
        )
      }
    >
      {title && (
        <Fact pre={<Avatar name={c.displayName} photo={c.hasPhoto && c.id} />}>
          <ItemLink type="contact" id={id}>
            {c.displayName}
          </ItemLink>
        </Fact>
      )}
      {c.methods
        .filter((m) => m.kind === 'phone' || m.kind === 'email')
        .slice(0, 3)
        .map((m) => (
          <Fact key={m.id} icon={m.kind === 'phone' ? Phone : Mail} end={m.label}>
            <a href={`${m.kind === 'phone' ? 'tel' : 'mailto'}:${m.valueNormalized}`}>{m.value}</a>
          </Fact>
        ))}
      {next && (
        <Fact icon={Calendar} end={shortDate(next.on!, today)}>
          <span className="first-up">{next.name}</span>
        </Fact>
      )}
    </Related>
  );
}
/** What goes with an open task: the project and people it is linked to, and what else is due then. */
export function TaskSide({ id }: { id: string }) {
  const { today } = useMe(),
    { data, error } = useAction('tasks.get', { id }),
    { data: open, error: failed } = useOpenTasks();
  const t: ActionOutput<'tasks.get'> | undefined = data?.id === id ? data : undefined;
  // Beside it, the task itself says what is wrong.
  if (!t) return error ? null : <Loading />;
  if (!open && !failed) return <Loading />;
  const others = (open?.tasks ?? []).filter((o) => o.id !== id),
    same = t.dueOn ? others.filter((o) => o.dueOn === t.dueOn).slice(0, 8) : [],
    next = others.filter((o) => o.dueOn && o.dueOn >= today && o.dueOn !== t.dueOn).slice(0, 6);
  return (
    <>
      {t.links
        .filter((l) => l.type === 'project')
        .map((l) => (
          <ProjectBrief key={l.id} id={l.id} task={id} milestone={l.milestone?.id} />
        ))}
      {t.links
        .filter((l) => l.type === 'contact')
        .map((l) => (
          <ContactBrief key={l.id} id={l.id} />
        ))}
      {same.length > 0 && (
        <Related title={`Same day, ${shortDate(t.dueOn!, today)}`}>
          {same.map((o) => (
            <TaskFact key={o.id} t={o} />
          ))}
        </Related>
      )}
      {next.length > 0 && (
        <Related title="Coming up">
          {next.map((o) => (
            <TaskFact key={o.id} t={o} />
          ))}
        </Related>
      )}
      {open && !same.length && !next.length && !t.links.length && <p className="muted">Nothing else is due.</p>}
    </>
  );
}

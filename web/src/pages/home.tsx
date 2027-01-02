import { Check, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { BirthdayCard, DateRow } from '../dates.tsx';
import { useAction, useMe } from '../lib/api.ts';
import { ago, dateRange, inDays, longDay, plural, shortDate } from '../lib/format.ts';
import { useWide } from '../lib/layout.ts';
import { lateText } from '../lib/plan.ts';
import { Bar, Block, Fact, Panes } from '../panes.tsx';
import {
  Avatars,
  Badge,
  Empty,
  ItemLink,
  Loading,
  PageHead,
  Problem,
  SectionHead,
  TYPE_NAME,
  TaskOnLine,
  TaskRow,
} from '../ui.tsx';
import { DayList, HomeSide, PhoneWeeks, fortnight, useWeeks } from './home-weeks.tsx';
import { AddTask } from './tasks.tsx';

/** What is due today or late for this person, and what comes next on their list. */
function MyTasks({ next }: { next: Parameters<typeof TaskRow>[0]['task'][] }) {
  const { today } = useMe(),
    { data } = useAction('tasks.list', { view: 'mine', sort: 'due', limit: 50 });
  if (!data) return <Loading />;
  const now = data.tasks.filter((t) => t.dueOn && t.dueOn <= today),
    then = next.filter((t) => !now.some((n) => n.id === t.id));
  const all = (
    <Link className="link" to="/tasks">
      All tasks
    </Link>
  );
  return (
    <>
      <Block title="Today" end={all}>
        {now.length ? now.map((t) => <TaskOnLine key={t.id} task={t} />) : <Fact icon={Check}>Nothing is due.</Fact>}
      </Block>
      {then.length > 0 && (
        <Block title="Next on your list">
          {then.map((t) => (
            <TaskOnLine key={t.id} task={t} />
          ))}
        </Block>
      )}
    </>
  );
}
function Projects() {
  const { today } = useMe(),
    projects = useAction('projects.list', {}).data ?? [];
  if (!projects.length) return null;
  return (
    <Block
      title="Projects"
      end={
        <Link className="link" to="/projects">
          All projects
        </Link>
      }
    >
      {projects.slice(0, 8).map((p) => (
        <Fact
          key={p.id}
          meta={<Bar value={p.progress.done} of={p.progress.total} />}
          end={
            <>
              {p.targetDate && shortDate(p.targetDate, today)}
              {p.late && <span className="meta warning">{lateText(p.late)}</span>}
              <span className="meta">
                {p.progress.done} of {plural(p.progress.total, 'task')}
              </span>
            </>
          }
        >
          <ItemLink type="project" id={p.id}>
            {p.name}
          </ItemLink>
        </Fact>
      ))}
    </Block>
  );
}
export function Home() {
  const wide = useWide(),
    [adding, setAdding] = useState(false),
    add = () => setAdding(true);
  return (
    <>
      {wide ? <WideHome add={add} /> : <PhoneHome add={add} />}
      {adding && <AddTask onClose={() => setAdding(false)} />}
    </>
  );
}
/** The greeting, and a line about the days ahead. */
function useGreeting() {
  const me = useMe(),
    { data, error } = useAction('home.get', {}),
    hour = new Date().getHours();
  const title = `Good ${hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}, ${me.member.name}`;
  if (!data) return { data, error, title, sub: '' };
  const celebrate = data.birthdays.filter((b) => !b.belated).length,
    trip = data.nextTrip;
  const sub = [
    longDay(data.today),
    celebrate ? `${plural(celebrate, 'date')} to celebrate` : '',
    `${plural(data.thisWeek, 'thing')} this week`,
    trip?.daysUntil && trip.daysUntil > 0 ? `next trip ${inDays(trip.daysUntil)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return { data, error, title, sub };
}
type Attention = NonNullable<ReturnType<typeof useGreeting>['data']>['needsAttention'][number];
const attention = (n: Attention): string =>
  `${n.title} ${n.daysLeft < 0 ? 'has expired' : n.type === 'auto' || n.type === 'house' || n.type === 'stuff' ? `ends ${inDays(n.daysLeft)}` : `expires ${inDays(n.daysLeft)}`}`;
function WideHome({ add }: { add: () => void }) {
  const { access, today } = useMe(),
    { data, error, title, sub } = useGreeting(),
    weeks = useWeeks();
  return (
    <>
      <Panes
        label="Next two weeks"
        open={undefined}
        head={
          <div className="page-head">
            <div>
              <h2>Next two weeks</h2>
            </div>
            {access.tasks !== 'none' && access.tasks !== 'view' && (
              <button type="button" className="btn primary" onClick={add}>
                <Plus aria-hidden />
                Add task
              </button>
            )}
          </div>
        }
        list={
          weeks.items ? (
            <DayList items={fortnight(weeks.items, today)} />
          ) : weeks.error ? (
            <Problem error={weeks.error} />
          ) : (
            <Loading />
          )
        }
        side={<HomeSide />}
      >
        <PageHead big title={title} sub={sub} />
        {!data && (error ? <Problem error={error} /> : <Loading />)}
        {data && (
          <>
            {data.birthdays.map((c) => (
              <BirthdayCard key={c.id} c={c} />
            ))}
            <div className="overview">
              {access.tasks !== 'none' && <MyTasks next={data.tasks} />}
              {access.projects !== 'none' && <Projects />}
              {data.needsAttention.length > 0 && (
                <Block title="Needs attention">
                  {data.needsAttention.map((n) => (
                    <Fact key={n.type + n.id + n.title} pre={<TriangleAlert className="warning" aria-hidden />}>
                      <ItemLink type={n.type} id={n.id}>
                        {attention(n)}
                      </ItemLink>
                    </Fact>
                  ))}
                </Block>
              )}
              {data.recent.length > 0 && (
                <Block title="Recently added">
                  {data.recent.map((r) => (
                    <Fact key={r.id} end={`${TYPE_NAME[r.type]}, ${ago(r.createdAt)}`}>
                      <ItemLink type={r.type} id={r.id}>
                        {r.title}
                      </ItemLink>
                    </Fact>
                  ))}
                </Block>
              )}
            </div>
          </>
        )}
      </Panes>
    </>
  );
}
function PhoneHome({ add }: { add: () => void }) {
  const { access: may } = useMe(),
    { data, error, title, sub } = useGreeting();
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const trip = data.nextTrip;
  return (
    <>
      <PageHead big title={title} sub={sub}>
        {may.tasks !== 'none' && may.tasks !== 'view' && (
          <button type="button" className="btn primary" onClick={add}>
            <Plus aria-hidden />
            Add task
          </button>
        )}
      </PageHead>
      {data.birthdays.map((c) => (
        <BirthdayCard key={c.id} c={c} />
      ))}
      <div className="split even">
        <div className="stack lg">
          {may.tasks !== 'none' && (
            <section className="stack">
              <SectionHead title="Your next tasks">
                <Link className="link" to="/tasks">
                  See all tasks
                </Link>
              </SectionHead>
              <div className="card">
                {data.tasks.length ? (
                  <div className="list">
                    {data.tasks.map((t) => (
                      <TaskRow key={t.id} task={t} plain />
                    ))}
                  </div>
                ) : (
                  <Empty icon={Check} title="Nothing on your list">
                    Add a task when something comes up.
                  </Empty>
                )}
              </div>
            </section>
          )}
        </div>
        <div className="stack lg">
          {trip && (
            <Link className="card" to={`/trips/${trip.id}`}>
              <div
                className={`hero ${data.birthdays.length ? 't-coral' : 'sunset'}`}
                style={data.birthdays.length ? { background: 'var(--tint)' } : {}}
              >
                <Badge>{trip.daysUntil! > 0 ? `In ${plural(trip.daysUntil!, 'day')}` : 'Now'}</Badge>
                <Avatars people={trip.travelers} />
              </div>
              <div style={{ padding: 18 }}>
                <h2>{trip.name}</h2>
                <p className="meta">
                  {dateRange(trip.startDate, trip.endDate, data.today)} · {plural(trip.travelers.length, 'traveler')} ·{' '}
                  {plural(trip.bookings, 'booking')}
                </p>
              </div>
            </Link>
          )}
          {data.needsAttention.length > 0 && (
            <section className="stack">
              <h2>Needs attention</h2>
              <div className="stack sm">
                {data.needsAttention.map((n) => (
                  <div className="note t-amber" key={n.type + n.id + n.title}>
                    <TriangleAlert aria-hidden />
                    <div>
                      <ItemLink type={n.type} id={n.id} className="strong">
                        {attention(n)}
                      </ItemLink>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
          <PhoneWeeks />
          {data.dates.length > 0 && (
            <section className="stack">
              <SectionHead title="Important dates">
                <Link className="link" to="/calendar">
                  Calendar
                </Link>
              </SectionHead>
              <div className="card list">
                {data.dates.map((d) => (
                  <DateRow key={d.id} d={d} />
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </>
  );
}

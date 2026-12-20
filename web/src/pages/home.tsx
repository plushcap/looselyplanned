import type { ActionOutput } from '@lp/server/api';
import {
  Bot,
  Briefcase,
  CakeSlice,
  Calendar,
  Check,
  Copy,
  Flower2,
  Handshake,
  Heart,
  MessageSquare,
  Phone,
  Plus,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useAction, useDo, useMe } from '../lib/api.ts';
import { ago, dateRange, dueIn, inDays, longDay, ordinal, plural } from '../lib/format.ts';
import {
  Avatar,
  Avatars,
  Badge,
  Empty,
  ItemLink,
  ItemRow,
  Loading,
  PageHead,
  Problem,
  SectionHead,
  TYPE_NAME,
  TaskRow,
  toast,
} from '../ui.tsx';
import { AddTask } from './tasks.tsx';

export const DATE_ICON: Record<string, LucideIcon> = {
  birthday: CakeSlice,
  anniversary: Heart,
  death: Flower2,
  'work-anniversary': Briefcase,
  'met-on': Handshake,
  other: Calendar,
};
export const DATE_KIND_NAME: Record<string, string> = {
  birthday: 'Birthday',
  anniversary: 'Anniversary',
  death: 'Passed away',
  'work-anniversary': 'Work anniversary',
  'met-on': 'Met',
  other: 'Another date',
};
type Upcoming = ActionOutput<'dates.upcoming'>[number];
export const dateTitle = (d: Pick<Upcoming, 'kind' | 'contactName' | 'turning' | 'label'>): string =>
  d.kind === 'birthday'
    ? d.turning
      ? `${d.contactName} turns ${d.turning}`
      : `${d.contactName}’s birthday`
    : d.kind === 'anniversary'
      ? `${d.contactName}’s ${d.turning ? `${ordinal(d.turning)} ` : ''}anniversary`
      : `${d.contactName}: ${d.label || DATE_KIND_NAME[d.kind]?.toLowerCase() || 'date'}`;
export function DateRow({ d }: { d: Upcoming }) {
  const { today } = useMe(),
    I = DATE_ICON[d.kind]!;
  return (
    <ItemLink type="contact" id={d.contactId} className="item">
      <span className="with-badge">
        <Avatar name={d.contactName} photo={d.hasPhoto && d.contactId} size="md" />
        <span className="corner">
          <I aria-hidden />
        </span>
      </span>
      <span className="grow">
        <span className="title">{dateTitle(d)}</span>
        <span className="meta">{dueIn(d.on, d.daysUntil, today)}</span>
      </span>
    </ItemLink>
  );
}
function BirthdayCard({ c }: { c: ActionOutput<'home.get'>['birthdays'][number] }) {
  const go = useDo(),
    occasion = c.kind === 'birthday' ? 'birthday' : c.kind === 'anniversary' ? 'anniversary' : c.label;
  const sms = `sms:${c.phone ?? ''}?&body=${encodeURIComponent(c.message)}`;
  return (
    <section className="card pad bday stack">
      <div className="row" style={{ gap: 16 }}>
        <Avatar name={c.name} photo={c.hasPhoto && c.contactId} size="lg" />
        <div>
          <h2>{c.belated ? `${c.name}’s ${occasion} was yesterday` : `It’s ${c.name}’s ${occasion}`}</h2>
          {c.age && (
            <p className="meta">
              {c.kind === 'birthday' ? `${c.belated ? 'Turned' : 'Turning'} ${c.age}` : `${ordinal(c.age)} year`}
            </p>
          )}
        </div>
      </div>
      <div className="note" style={{ display: 'block' }}>
        <div className="row between">
          <span className="overline">
            {c.draftBy ? (
              <>
                <Bot aria-hidden />
                {c.draftBy} drafted this
              </>
            ) : (
              'A message to start from'
            )}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label="Copy the message"
            onClick={() =>
              void navigator.clipboard.writeText(c.message).then(
                () => toast('Copied'),
                () => toast('This browser didn’t allow copying.', { bad: true }),
              )
            }
          >
            <Copy aria-hidden />
          </button>
        </div>
        <p>{c.message}</p>
      </div>
      <div className="row wrap">
        {c.phone && (
          <>
            <a className="btn primary" href={sms}>
              <MessageSquare aria-hidden />
              Text
            </a>
            <a className="btn" href={`tel:${c.phone}`}>
              <Phone aria-hidden />
              Call
            </a>
          </>
        )}
        {c.mayMark && (
          <button
            type="button"
            className="btn"
            onClick={() => void go('dates.mark_wished', { id: c.id, year: c.year }, 'Marked as wished')}
          >
            <Check aria-hidden />
            Wished
          </button>
        )}
      </div>
    </section>
  );
}
export function Home() {
  const me = useMe(),
    { data, error } = useAction('home.get', {}),
    [adding, setAdding] = useState(false);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const hour = new Date().getHours(),
    trip = data.nextTrip,
    may = me.access;
  const sub = [
    longDay(data.today),
    data.birthdays.filter((b) => !b.belated).length
      ? `${plural(data.birthdays.filter((b) => !b.belated).length, 'date')} to celebrate`
      : '',
    `${plural(data.thisWeek, 'thing')} this week`,
    trip?.daysUntil && trip.daysUntil > 0 ? `next trip ${inDays(trip.daysUntil)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <PageHead
        big
        title={`Good ${hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}, ${me.member.name}`}
        sub={sub}
      >
        {may.tasks !== 'none' && may.tasks !== 'view' && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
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
                        {n.title}{' '}
                        {n.daysLeft < 0
                          ? 'has expired'
                          : n.type === 'purchase'
                            ? `ends ${inDays(n.daysLeft)}`
                            : `expires ${inDays(n.daysLeft)}`}
                      </ItemLink>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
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
          {data.recent.length > 0 && (
            <div className="only-wide">
              <section className="stack">
                <h2>Recently added</h2>
                <div className="card list">
                  {data.recent.map((r) => (
                    <ItemRow
                      key={r.id}
                      type={r.type}
                      id={r.id}
                      title={r.title}
                      meta={`${TYPE_NAME[r.type]} · ${ago(r.createdAt)}`}
                    />
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
      {adding && <AddTask onClose={() => setAdding(false)} />}
    </>
  );
}

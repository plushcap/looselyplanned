import type { CalendarItem } from '@lp/server/api';
import { addDays, toUtc } from '@lp/shared';
import { Map as MapIcon } from 'lucide-react';
import { Link } from 'react-router';
import { dateTitle } from '../dates.tsx';
import { KINDS } from '../events.tsx';
import { useAction, useMe } from '../lib/api.ts';
import { ahead } from '../lib/days.ts';
import { clock, dateRange, longDay, monthName, shortDate } from '../lib/format.ts';
import { Fact, Related } from '../panes.tsx';
import { Avatar, CheckCircle, ItemLink, usePeople, useComplete } from '../ui.tsx';

const WEEKS = 6;
/** Six whole weeks of everything dated, from this week's Sunday: the list and the small calendar both read it. */
export function useWeeks() {
  const { today } = useMe(),
    from = addDays(today, -toUtc(today).getUTCDay()),
    to = addDays(from, WEEKS * 7 - 1),
    { data, error } = useAction('calendar.list', { from, to });
  return { from, to, items: data?.items, error };
}
/** What is still to come in the next two weeks. */
export const fortnight = (items: readonly CalendarItem[], today: string): CalendarItem[] =>
  ahead(
    items.filter((i) => !i.done),
    today,
    addDays(today, 13),
  );
/** Where a trip started already, or runs past the day it is listed on. */
const until = (i: CalendarItem, today: string): string =>
  i.until && i.until > i.on ? `to ${shortDate(i.until, today)}` : '';

/** The next two weeks, day by day. */
export function DayList({ items }: { items: readonly CalendarItem[] }) {
  const { today, access } = useMe(),
    people = usePeople(),
    complete = useComplete();
  const days = [...new Set(items.map((i) => i.on))];
  if (!days.length)
    return (
      <p className="muted" style={{ margin: 16 }}>
        Nothing is dated in the next two weeks.
      </p>
    );
  return days.map((d) => (
    <section key={d}>
      <div className="line-head">
        <h3>{d === today ? `Today, ${shortDate(d, today)}` : longDay(d)}</h3>
      </div>
      {items
        .filter((i) => i.on === d)
        .map((i, n) => {
          const k = KINDS[i.kind],
            who = people.find((p) => p.id === i.memberId);
          return (
            <div key={i.id + n} className={`line ${i.kind === 'task' ? 'task-line' : ''}`}>
              {i.kind === 'task' ? (
                <CheckCircle
                  title={i.title}
                  done={false}
                  onClick={() => void complete({ id: i.id, completedAt: null })}
                  disabled={access.tasks === 'view'}
                />
              ) : (
                <span className={`tile sm t-${k.tint}`}>
                  <k.icon aria-label={k.one} />
                </span>
              )}
              <ItemLink type={i.type} id={i.id} className="title grow">
                {i.title}
              </ItemLink>
              <span className="meta">{i.time ? clock(i.time) : until(i, today)}</span>
              {who && <Avatar name={who.name} tint={who.tint} />}
            </div>
          );
        })}
    </section>
  ));
}
/** The same, without tasks, for a phone: its tasks have a list of their own. */
export function PhoneWeeks() {
  const { today } = useMe(),
    { items } = useWeeks(),
    soon = fortnight(items ?? [], today).filter((i) => i.kind !== 'task');
  if (!soon.length) return null;
  return (
    <section className="stack">
      <h2>Next two weeks</h2>
      <div className="card list">
        {soon.map((i, n) => {
          const k = KINDS[i.kind];
          return (
            <ItemLink key={i.id + n} type={i.type} id={i.id} className="item">
              <span className={`tile t-${k.tint}`}>
                <k.icon aria-hidden />
              </span>
              <span className="grow">
                <span className="title">{i.title}</span>
                <span className="meta">
                  {[i.on === today ? 'Today' : longDay(i.on), i.time ? clock(i.time) : until(i, today)]
                    .filter(Boolean)
                    .join(', ')}
                </span>
              </span>
            </ItemLink>
          );
        })}
      </div>
    </section>
  );
}
/** Six weeks at a glance. The list beside it says the same in words, so this is only to look at. */
function MiniCalendar({ from, items }: { from: string; items: readonly CalendarItem[] }) {
  const { today } = useMe(),
    trips = items.filter((i) => i.kind === 'trip' && i.until),
    days = Array.from({ length: WEEKS * 7 }, (_, n) => addDays(from, n)),
    dots = (d: string) => [
      items.some((i) => i.on === d && i.kind === 'task' && !i.done) && 'dot-task',
      items.some((i) => i.on === d && i.kind === 'date') && 'dot-date',
      items.some((i) => i.on === d && (i.kind === 'expiry' || i.kind === 'health' || i.kind === 'project')) &&
        'dot-other',
    ];
  return (
    <div className="card mini" aria-hidden>
      <div className="grid">
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, n) => (
          <span key={n} className="meta">
            {d}
          </span>
        ))}
        {days.map((d) => (
          <span
            key={d}
            className={[
              d === today ? 'now' : d < today ? 'past' : '',
              trips.some((t) => t.on <= d && t.until! >= d) ? 'away' : '',
            ].join(' ')}
          >
            <b>{Number(d.slice(8))}</b>
            <i>{dots(d).map((x) => x && <i key={x} className={x} />)}</i>
          </span>
        ))}
      </div>
      <p className="row wrap meta">
        <span>
          <i className="dot-task" />
          Task
        </span>
        <span>
          <i className="dot-date" />
          Important date
        </span>
        <span>
          <i className="dot-other" />
          Other
        </span>
        {trips.length > 0 && (
          <span>
            <i className="away" />
            Trip
          </span>
        )}
      </p>
    </div>
  );
}
/** Beside Home: the weeks ahead, the trips coming, and whose dates are next. */
export function HomeSide() {
  const { today, access } = useMe(),
    { from, to, items } = useWeeks(),
    trips = (useAction('trips.list', {}, access.trips !== 'none').data ?? []).filter((t) => t.status === 'upcoming'),
    dates =
      useAction('dates.upcoming', { days: 60 }, access.shared_contacts !== 'none' || access.private_contacts !== 'none')
        .data ?? [];
  return (
    <>
      <section>
        <div className="row between">
          <h2>
            {from.slice(0, 7) === to.slice(0, 7)
              ? monthName(from)
              : `${shortDate(from, today)} to ${shortDate(to, today)}`}
          </h2>
          <Link className="link" to="/calendar">
            Calendar
          </Link>
        </div>
        <MiniCalendar from={from} items={items ?? []} />
      </section>
      {trips.length > 0 && (
        <Related title="Trips">
          {trips.slice(0, 6).map((t) => (
            <Fact key={t.id} icon={MapIcon} end={dateRange(t.startDate, t.endDate, today)}>
              <ItemLink type="trip" id={t.id}>
                {t.name}
              </ItemLink>
            </Fact>
          ))}
        </Related>
      )}
      {dates.length > 0 && (
        <Related title="Important dates">
          {dates.slice(0, 8).map((d) => (
            <Fact
              key={d.id}
              pre={<Avatar name={d.contactName} photo={d.hasPhoto && d.contactId} />}
              end={d.daysUntil === 0 ? 'Today' : shortDate(d.on, today)}
            >
              <ItemLink type="contact" id={d.contactId}>
                {dateTitle(d)}
              </ItemLink>
            </Fact>
          ))}
        </Related>
      )}
    </>
  );
}

import type { CalendarItem } from '@lp/server/api';
import { addDays, addMonths, toUtc } from '@lp/shared';
import { Calendar, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useState } from 'react';
import { KINDS, kindsFor, type Kind } from '../events.tsx';
import { useAction, useMe } from '../lib/api.ts';
import { clock, longDay, monthName, shortDate } from '../lib/format.ts';
import { useWide } from '../lib/layout.ts';
import { Empty, ItemLink, Loading, PageHead, Problem, Segmented } from '../ui.tsx';
import { Timeline, Weeks } from './calendar-weeks.tsx';
import { AddTask } from './tasks.tsx';

type Shown = Omit<CalendarItem, 'on'> & { on: string };
/** A trip shows on each of its days. */
const spread = (items: Shown[], last: string): Shown[] =>
  items.flatMap((i) => {
    const days = [i];
    for (let d = addDays(i.on, 1); i.until && d <= i.until && d <= last; d = addDays(d, 1)) days.push({ ...i, on: d });
    return days;
  });
const Event = ({ i }: { i: Shown }) => {
  const k = KINDS[i.kind];
  return (
    <ItemLink
      type={i.type}
      id={i.id}
      className={`ev t-${k.tint} ${i.done ? 'done' : ''}`}
      label={`${k.one}: ${i.title}${i.done ? ', done' : ''}`}
    >
      <k.icon aria-hidden />
      <span>{i.title}</span>
    </ItemLink>
  );
};
export default function CalendarPage() {
  const { today, access } = useMe(),
    wide = useWide(),
    kinds = kindsFor(access),
    [month, setMonth] = useState(`${today.slice(0, 7)}-01`),
    [first, setFirst] = useState(today),
    [chosen, setView] = useState<'weeks' | 'month' | 'agenda' | null>(null),
    [kind, setKind] = useState<Kind | null>(null),
    [adding, setAdding] = useState(false),
    // A phone has no room for a fortnight.
    view = chosen === null || (chosen === 'weeks' && !wide) ? (wide ? 'weeks' : 'agenda') : chosen,
    weeks = view === 'weeks';
  const start = addDays(month, -toUtc(month).getUTCDay()),
    end = addDays(addMonths(month, 1, 1), -1),
    last = weeks ? addDays(first, 13) : view === 'month' ? addDays(end, 6 - toUtc(end).getUTCDay()) : end,
    from = weeks ? first : view === 'month' ? start : month,
    room = wide ? 6 : 4;
  const { data, error } = useAction('calendar.list', { from, to: last, ...(kind ? { kinds: [kind] } : {}) });
  const items = spread(data?.items ?? [], last),
    days: string[] = [];
  for (let d = from; d <= last; d = addDays(d, 1)) days.push(d);
  const go = (by: 1 | -1) => (weeks ? setFirst(addDays(first, 14 * by)) : setMonth(addMonths(month, by))),
    unit = weeks ? 'two weeks' : 'month';
  return (
    <>
      <PageHead title="Calendar" sub="Everything in Loosely Planned that has a date">
        {wide && access.tasks !== 'none' && access.tasks !== 'view' && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add task
          </button>
        )}
      </PageHead>
      <div className="row wrap between">
        <div className="row wrap">
          <button
            type="button"
            className="btn"
            style={{ padding: 0, width: 'var(--tap)' }}
            aria-label={`Previous ${unit}`}
            onClick={() => go(-1)}
          >
            <ChevronLeft aria-hidden />
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: 0, width: 'var(--tap)' }}
            aria-label={`Next ${unit}`}
            onClick={() => go(1)}
          >
            <ChevronRight aria-hidden />
          </button>
          <h2 aria-live="polite" style={{ minWidth: 170 }}>
            {weeks ? `${shortDate(first, today)} to ${shortDate(last, today)}` : monthName(month)}
          </h2>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setMonth(`${today.slice(0, 7)}-01`);
              setFirst(today);
            }}
          >
            Today
          </button>
        </div>
        <Segmented
          label="View"
          value={view}
          onChange={setView}
          options={[...(wide ? [['weeks', '2 weeks'] as const] : []), ['month', 'Month'], ['agenda', 'Agenda']]}
        />
      </div>
      <div className="scroll-x" role="group" aria-label="Show">
        <button type="button" className="filter" aria-pressed={!kind} onClick={() => setKind(null)}>
          All
        </button>
        {kinds.map((k) => {
          const { icon: I, name, tint } = KINDS[k];
          return (
            <button
              type="button"
              key={k}
              className={`filter t-${tint}`}
              aria-pressed={kind === k}
              onClick={() => setKind(kind === k ? null : k)}
            >
              <I aria-hidden />
              {name}
            </button>
          );
        })}
      </div>
      {error && <Problem error={error} />}
      {!data && !error && <Loading />}
      {data && weeks && (
        <>
          <Weeks days={days} items={data.items} kind={kind} />
          <Timeline kind={kind} />
        </>
      )}
      {data && view === 'month' && (
        <div className="card cal">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
            <div className="dow" key={d} aria-hidden>
              {d}
            </div>
          ))}
          {days.map((d) => {
            const on = items.filter((i) => i.on === d);
            return (
              <div
                key={d}
                className={`day ${d.slice(0, 7) === month.slice(0, 7) ? '' : 'out'} ${d === today ? 'today' : ''}`}
                role="group"
                aria-label={`${longDay(d)}${d === today ? ', today' : ''}`}
              >
                <span className="n" aria-hidden>
                  {Number(d.slice(8))}
                </span>
                {on.slice(0, room).map((i, n) => (
                  <Event key={i.id + n} i={i} />
                ))}
                {on.length > room && (
                  <button type="button" className="small muted" onClick={() => setView('agenda')}>
                    {on.length - room} more
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {data &&
        view === 'agenda' &&
        (items.length ? (
          <div className="stack agenda">
            {days
              .filter((d) => items.some((i) => i.on === d))
              .map((d) => (
                <section key={d} className="stack sm">
                  <h3 className="overline">
                    {d === today ? 'Today · ' : ''}
                    {longDay(d)}
                  </h3>
                  <div className="card list">
                    {items
                      .filter((i) => i.on === d)
                      .map((i, n) => {
                        const k = KINDS[i.kind];
                        return (
                          <ItemLink key={i.id + n} type={i.type} id={i.id} className="item">
                            <span className={`tile t-${k.tint}`}>
                              <k.icon aria-hidden />
                            </span>
                            <span className="grow">
                              <span className="title" style={i.done ? { textDecoration: 'line-through' } : {}}>
                                {i.title}
                              </span>
                              <span className="meta">
                                {k.one}
                                {i.time ? ` · ${clock(i.time)}` : ''}
                                {i.done ? ' · Done' : ''}
                              </span>
                            </span>
                          </ItemLink>
                        );
                      })}
                  </div>
                </section>
              ))}
          </div>
        ) : (
          <div className="card">
            <Empty icon={Calendar} title="Nothing dated this month">
              Tasks, trips, birthdays and expirations show here by themselves.
            </Empty>
          </div>
        ))}
      <p className="meta">A view only: open an item to change it. Done items are struck through.</p>
      {adding && <AddTask onClose={() => setAdding(false)} />}
    </>
  );
}

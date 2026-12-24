import type { CalendarItem } from '@lp/server/api';
import { addDays, addMonths, daysBetween, toUtc } from '@lp/shared';
import { Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { KINDS, type Kind } from '../events.tsx';
import { useAction, useMe } from '../lib/api.ts';
import { ahead, rowsFor } from '../lib/days.ts';
import { clock, dateRange, longDay, monthName, shortDate } from '../lib/format.ts';
import { Avatar, ItemLink, tintName, usePeople, type Tint } from '../ui.tsx';
import { useOpenTasks } from './tasks-overview.tsx';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekday = (d: string): number => toUtc(d).getUTCDay();
const shade = (d: string): string => (weekday(d) % 6 === 0 ? 'weekend' : '');
// oxlint-disable-next-line jsx-a11y/control-has-associated-label -- a day with nothing on it
const Blank = ({ d }: { d: string }) => <td className={shade(d)} />;
/** How many overdue tasks a person's box for today lists before it only counts them. */
const LATE = 4;

/** A trip's own row in the grid: its days, or null for a day before, between or after trips. */
function lanes(trips: readonly CalendarItem[], days: readonly string[]) {
  const bars = trips.map((t) => ({
      t,
      from: daysBetween(days[0]!, t.on),
      to: Math.min(daysBetween(days[0]!, t.until!), days.length - 1),
    })),
    at = rowsFor(bars);
  return Array.from({ length: Math.max(-1, ...at) + 1 }, (_, row) => bars.filter((_b, n) => at[n] === row));
}
/** Two weeks across, with a row for the household and one for each person. */
export function Weeks({
  days,
  items,
  kind,
}: {
  days: readonly string[];
  items: readonly CalendarItem[];
  kind: Kind | null;
}) {
  const { today } = useMe(),
    people = usePeople(),
    open = useOpenTasks().data,
    here = days.includes(today),
    late = here && (!kind || kind === 'task') ? (open?.tasks ?? []).filter((t) => t.dueOn && t.dueOn < today) : [],
    trips = ahead(
      items.filter((i) => i.kind === 'trip' && i.until),
      days[0]!,
      days.at(-1)!,
    ),
    rest = items.filter((i) => !(i.kind === 'trip' && i.until)),
    tripRows = lanes(trips, days),
    // Someone who has left still has what was theirs: it shows with everyone's.
    of = (memberId: string | null) => memberId !== null && people.some((p) => p.id === memberId);
  const box = (d: string, mine: (memberId: string | null) => boolean, tint?: Tint) => {
    const overdue = d === today ? late.filter((t) => mine(t.assigneeId)) : [];
    return (
      <td key={d} className={shade(d)}>
        <div>
          {overdue.slice(0, LATE).map((t) => (
            <Link key={t.id} className={`ev whole t-${tint ?? 'plum'}`} to={`/tasks/${t.id}`}>
              <span>
                <b>Overdue.</b> {t.title}
              </span>
            </Link>
          ))}
          {overdue.length > LATE && (
            <Link className="link small" to="/tasks">
              {overdue.length - LATE} more overdue
            </Link>
          )}
          {rest
            .filter((i) => i.on === d && mine(i.memberId))
            .map((i, n) => {
              const k = KINDS[i.kind];
              return (
                <ItemLink
                  key={i.id + n}
                  type={i.type}
                  id={i.id}
                  className={`ev whole t-${(i.kind === 'task' && tint) || k.tint} ${i.done ? 'done' : ''}`}
                >
                  {i.kind !== 'task' && <k.icon aria-hidden />}
                  <span>
                    <span className="sr">{k.one}: </span>
                    {i.time && <b>{clock(i.time)} </b>}
                    {i.title}
                    {i.done && <span className="sr">, done</span>}
                  </span>
                </ItemLink>
              );
            })}
        </div>
      </td>
    );
  };
  const everyone = (
    <th scope="rowgroup" rowSpan={tripRows.length + 1}>
      <span className="row">
        <Users aria-hidden />
        Everyone
      </span>
    </th>
  );
  return (
    <div className="card table-wrap weeks">
      <table aria-label={`${longDay(days[0]!)} to ${longDay(days.at(-1)!)}`}>
        <thead>
          <tr>
            <th scope="col">
              <span className="sr">Who</span>
            </th>
            {days.map((d, n) => (
              <th key={d} scope="col" className={d === today ? 'now' : shade(d)}>
                <span>{d === today ? 'Today' : DAYS[weekday(d)]}</span>
                <b>{n === 0 || d.endsWith('-01') ? shortDate(d, today) : Number(d.slice(8))}</b>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tripRows.map((bars, row) => {
            const cells: ReactNode[] = [];
            let n = 0;
            for (const b of bars) {
              for (; n < b.from; n++) cells.push(<Blank key={n} d={days[n]!} />);
              cells.push(
                <td key={n} colSpan={b.to - b.from + 1} className="span">
                  <Link className="ev whole t-coral" to={`/trips/${b.t.id}`}>
                    <KINDS.trip.icon aria-hidden />
                    <span>
                      <span className="sr">Trip: </span>
                      {b.t.title}
                      {b.t.until! > days.at(-1)! && `, to ${shortDate(b.t.until!, today)}`}
                    </span>
                  </Link>
                </td>,
              );
              n = b.to + 1;
            }
            for (; n < days.length; n++) cells.push(<Blank key={n} d={days[n]!} />);
            return (
              <tr key={bars[0]!.t.id} className="lane">
                {row === 0 && everyone}
                {cells}
              </tr>
            );
          })}
          <tr>
            {!tripRows.length && everyone}
            {days.map((d) => box(d, (m) => !of(m)))}
          </tr>
        </tbody>
        <tbody>
          {people.map((p) => (
            <tr key={p.id}>
              <th scope="row">
                <span className="row">
                  <Avatar name={p.name} tint={p.tint} />
                  <span aria-hidden>{p.name}</span>
                </span>
              </th>
              {days.map((d) => box(d, (m) => m === p.id, tintName(p.name, p.tint)))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const MOST_MONTHS = 8;
/** The active projects and coming trips over the next months, each a bar from its start to its end. */
export function Timeline({ kind }: { kind: Kind | null }) {
  const { today, access } = useMe(),
    projects =
      useAction('projects.list', { limit: 200 }, access.projects !== 'none' && (!kind || kind === 'project')).data ??
      [],
    trips = useAction('trips.list', {}, access.trips !== 'none' && (!kind || kind === 'trip')).data ?? [];
  const from = `${today.slice(0, 7)}-01`;
  const bars = [
    ...(kind && kind !== 'project' ? [] : projects)
      .filter((p) => p.targetDate && p.targetDate >= today)
      .map((p) => ({
        type: 'project',
        id: p.id,
        name: p.name,
        a: p.startedOn,
        b: p.targetDate!,
        done: p.progress.total ? p.progress.done / p.progress.total : 0,
        about: `${p.progress.total ? `${p.progress.done} of ${p.progress.total}, ` : ''}${shortDate(p.targetDate!, today)}`,
      })),
    ...(kind && kind !== 'trip' ? [] : trips)
      .filter((t) => t.status === 'upcoming')
      .map((t) => ({
        type: 'trip',
        id: t.id,
        name: t.name,
        a: t.startDate!,
        b: t.endDate ?? t.startDate!,
        done: 0,
        about: dateRange(t.startDate, t.endDate, today),
      })),
  ];
  if (!bars.length) return null;
  const far = bars.reduce((m, x) => (x.b > m ? x.b : m), today),
    months: string[] = [];
  for (let m = from; months.length < 3 || (m <= far && months.length < MOST_MONTHS); m = addMonths(m, 1))
    months.push(m);
  const to = addMonths(from, months.length),
    whole = daysBetween(from, to),
    at = (d: string): number => (Math.min(Math.max(daysBetween(from, d), 0), whole) / whole) * 100,
    shown = bars.filter((x) => x.a < to).toSorted((x, y) => x.b.localeCompare(y.b));
  if (!shown.length) return null;
  return (
    <section className="card clip timeline">
      <div className="row between wrap">
        <h2>
          {kind === 'trip' ? 'Trips' : kind === 'project' ? 'Projects' : 'Projects and trips'} to{' '}
          {monthName(months.at(-1)!)}
        </h2>
        <span className="meta">The stronger color is done. The line is today.</span>
      </div>
      <div className="months">
        {months.map((m) => (
          <span key={m} className="month" style={{ left: `${at(m)}%` }}>
            {monthName(m).split(' ')[0]}
          </span>
        ))}
        <i className="now" style={{ left: `${at(today)}%` }} aria-hidden />
        {shown.map((x) => {
          const a = at(x.a),
            b = at(addDays(x.b, 1));
          return (
            <ItemLink key={x.id} type={x.type} id={x.id} className={`bar t-${x.type === 'trip' ? 'coral' : 'plum'}`}>
              <i style={{ left: `${a}%`, width: `${b - a}%` }} aria-hidden>
                <i style={{ width: `${x.done * 100}%` }} />
              </i>
              <span style={{ marginLeft: `min(${a}%, 78%)` }}>
                <b>{x.name}</b> {x.about}
              </span>
            </ItemLink>
          );
        })}
      </div>
    </section>
  );
}

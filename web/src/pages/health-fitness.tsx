import { byWeek, daysBetween, fromUtc, inUnit } from '@lp/shared';
import { ResponsiveLine } from '@nivo/line';
import { Activity, Plus, Watch } from 'lucide-react';
import { useState, type PointerEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ChartCard, ChartFigure, useChartColors } from '../charts.tsx';
import { useAction, useMe, type ActionOutput } from '../lib/api.ts';
import { fullDate, plural } from '../lib/format.ts';
import {
  axisFromZero,
  dayTicks,
  isSparse,
  slots,
  tickLabel,
  trailingWeek,
  valueOf,
  withBreaks,
} from '../lib/health.ts';
import { Empty, Loading, Problem, SectionHead, Segmented, Tile } from '../ui.tsx';
import { WhoopCard, WhoopGear, WhoopNotice } from './health-whoop.tsx';
import { useConnects, useTrackerNews } from './tracker.tsx';
import { MarkerForm } from './health.tsx';

export type Marker = NonNullable<ReturnType<typeof useAction<'health.daily'>>['data']>['markers'][number];
const RANGES = [
  ['30', '30 days'],
  ['90', '90 days'],
  ['365', 'A year'],
  ['36500', 'All'],
] as const;
export type Range = (typeof RANGES)[number][0];
/** The values at the top, in this order. */
const FIRST = [
  'recovery-score',
  'heart-rate-variability',
  'resting-heart-rate',
  'sleep-duration',
  'day-strain',
  'steps',
];
/** The charts, by what they are about. What a person has besides these is listed under them. */
const GROUPS: [string, string[]][] = [
  ['Recovery', ['recovery-score', 'heart-rate-variability', 'resting-heart-rate', 'stress-level', 'body-battery']],
  ['Sleep', ['stages', 'sleep-performance', 'sleep-score', 'sleep-efficiency']],
  ['Movement', ['steps', 'day-strain', 'total-calories', 'vo2max']],
  ['Vitals', ['skin-temperature', 'spo2', 'respiratory-rate']],
];
/** Sleep's stages are drawn together, a night a bar. */
const STAGES = [
  ['deep-sleep-duration', 'Deep', 'deep'],
  ['rem-sleep-duration', 'REM', 'rem'],
  ['light-sleep-duration', 'Light', 'light'],
] as const;
/** What adds up over a day is a bar from zero, while there is room for a bar a day. */
const BARS = new Set(['steps', 'total-calories']);
const MOST_BARS = 100;
const COUNTS = [100, 250, 500, 1000, 2000, 2500, 5000, 10_000, 20_000];
const HOURS = [60, 120, 180, 240];

const short = (m: Marker) => m.name.replace(' (RMSSD)', '');
const say = (m: Marker, v: number) => valueOf(v, m.unit === 'steps' ? null : m.unit);
/** The day a value is from, unless it is as new as a tracker's gets. */
const stale = (m: Marker, today: string) => (daysBetween(m.latest.on, today) > 2 ? fullDate(m.latest.on) : null);

function useDaily(memberId: string, range: Range, key?: string) {
  const all = range === '36500';
  return useAction('health.daily', {
    memberId,
    days: Number(range),
    by: all ? 'week' : 'day',
    ...(key ? { key } : { tab: 'fitness' }),
  });
}
export const RangeChoice = ({ range, setRange }: { range: Range; setRange: (r: Range) => void }) => (
  <Segmented label="How far back" value={range} options={RANGES} onChange={setRange} />
);

/** What the person's trackers measure, whichever they wore, with their own Whoop connection when it is their page. */
export function Fitness({ memberId, link }: { memberId: string; link: (t: string) => string }) {
  const me = useMe(),
    own = memberId === me.member.id,
    connects = useConnects(memberId),
    [range, setRange] = useState<Range>('90'),
    { data, error } = useDaily(memberId, range);
  useTrackerNews({ path: 'whoop' }, connects);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  if (!data.markers.length && !data.notNumeric.length && !data.otherUnit.length)
    return (
      <div className="stack lg">
        {connects && <WhoopCard />}
        <Empty icon={Watch} title="No fitness data yet">
          {own
            ? 'Connect Whoop above, and each day’s recovery, sleep and strain show here. So does what another watch or tracker measured, once it is imported.'
            : 'Nothing shared here.'}
        </Empty>
        <NotMeasured list={data.notMeasured} tab="activity" link={link} />
      </div>
    );
  const of = (k: string) => data.markers.find((m) => m.key === k),
    // Sleep is drawn in minutes: a marker kept in what can't be turned into them has a card of its own.
    slept = (k: string) => {
      const m = of(k);
      return m && inUnit(0, m.unit, 'min') !== null ? m : undefined;
    },
    weekly = data.by === 'week',
    stages = STAGES.some(([k]) => slept(k)?.days.length),
    drawn = new Set<string>(stages ? ['sleep-duration', ...STAGES.map(([k]) => k)].filter(slept) : []);
  const groups = GROUPS.map(([name, keys]): [string, ReactNode[]] => [
    name,
    keys.flatMap((k) => {
      if (k === 'stages' && stages) return [<Stages key={k} of={slept} weekly={weekly} link={link} />];
      const m = of(k === 'stages' ? 'sleep-duration' : k);
      // One value is no trend: it is listed below, with its date.
      if (!m || m.days.length < 2) return [];
      drawn.add(m.key);
      return [<Trend key={k} m={m} weekly={weekly} to={link(`activity/${m.key}`)} />];
    }),
  ]);
  const rest = data.markers.filter((m) => !drawn.has(m.key)),
    tiles = FIRST.map(of).filter((m) => m !== undefined),
    gear = connects ? <WhoopGear /> : undefined;
  return (
    <div className="stack lg">
      {connects && <WhoopNotice />}
      {!tiles.length && gear && <SectionHead title="Activity" gear={gear} />}
      {tiles.length > 0 && (
        <section className="stack">
          <SectionHead title="Latest" sub="Next to the usual value over the month before it" gear={gear} />
          <div className="cards health-stats fit-tiles">
            {tiles.map((m) => (
              <Link key={m.id} className="card pad stat fit-tile" to={link(`activity/${m.key}`)}>
                <span className="meta">{short(m).replace(' Score', '')}</span>
                <span className="stat-value">{say(m, m.latest.value)}</span>
                <span className="meta">
                  {[m.usual !== null && `Usually ${say(m, m.usual)}`, stale(m, data.to)].filter(Boolean).join(' · ')}
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}
      <div className="row between wrap">
        <p className="meta">{lineSays(weekly)}</p>
        <RangeChoice range={range} setRange={setRange} />
      </div>
      <OtherUnit list={data.otherUnit} to={(k) => link(`activity/${k}`)} />
      {groups.every(([, charts]) => !charts.length) && <p className="muted">Nothing was measured in this time.</p>}
      {groups.map(
        ([name, charts]) =>
          charts.length > 0 && (
            <section key={name} className="stack">
              <SectionHead title={name} />
              <div className="fit-grid">{charts}</div>
            </section>
          ),
      )}
      <AlsoRecorded
        link={link}
        list={[
          ...rest.map((m) => ({
            to: `activity/${m.key}`,
            name: short(m),
            on: m.latest.on,
            value: say(m, m.latest.value),
          })),
          ...data.notNumeric.map((m) => ({ to: `activity/${m.key}`, name: m.name, on: m.latestOn })),
        ]}
      />
      <NotMeasured list={data.notMeasured} tab="activity" link={link} />
    </div>
  );
}

/** What the two lines of a chart are. */
export const lineSays = (weekly: boolean) =>
  weekly ? 'Each point is a week’s average' : 'Faint line: each day. Strong line: the average of the last 7 days.';
/** The markers of a tab that no chart of it shows, with the latest value of each. */
export function AlsoRecorded({ list, link }: { list: Recorded[]; link: (t: string) => string }) {
  return (
    list.length > 0 && (
      <section className="stack">
        <SectionHead title="Also recorded" sub="The latest of each. Open one for its chart." />
        <div className="card list many">
          {list.map((m) => (
            <Link key={m.to} className="item" to={link(m.to)}>
              <Tile icon={Activity} />
              <span className="grow">
                <span className="title">{m.name}</span>
                <span className="meta">{fullDate(m.on)}</span>
              </span>
              {m.value && <span className="strong">{m.value}</span>}
            </Link>
          ))}
        </div>
      </section>
    )
  );
}
/** Markers whose unit was changed to one that what was measured can't be turned into, which would hide it without a word. */
export function OtherUnit({
  list,
  to,
}: {
  list: ActionOutput<'health.daily'>['otherUnit'];
  /** Where a marker opens. Left out on its own page. */
  to?: (key: string) => string;
}) {
  return (
    list.length > 0 && (
      <div className="note stack sm" role="status">
        {list.map((m) => (
          <p key={m.id}>
            {to ? (
              <Link className="link" to={to(m.key)}>
                {m.name}
              </Link>
            ) : (
              m.name
            )}{' '}
            {m.isSet ? 'is set to' : 'has no unit set, and is shown in'} {m.unit}. What was measured in {m.measuredIn}{' '}
            can’t be shown in that. Edit the marker’s unit to see it.
          </p>
        ))}
      </div>
    )
  );
}
interface Recorded {
  to: string;
  name: string;
  on: string;
  /** Left out where it was only ever written in words. */
  value?: string;
}
/** The markers of a tab with nothing recorded yet, to open and set up, and where to add another. */
export function NotMeasured({
  list,
  tab,
  link,
}: {
  list: { id: string; key: string; name: string }[];
  tab: 'activity' | 'body';
  link: (t: string) => string;
}) {
  const me = useMe(),
    [adding, setAdding] = useState(false),
    can = me.access.health === 'all';
  if (!list.length && !can) return null;
  return (
    <section className="stack">
      <SectionHead title={list.length ? 'Not measured yet' : 'Another marker'}>
        {can && (
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add marker
          </button>
        )}
      </SectionHead>
      {list.length > 0 && (
        <div className="row wrap">
          {list.map((m) => (
            <Link key={m.id} className="btn" to={link(`${tab}/${m.key}`)}>
              {m.name}
            </Link>
          ))}
        </div>
      )}
      {adding && (
        <MarkerForm
          initial={{ domain: tab === 'body' ? 'body_composition' : 'fitness' }}
          onClose={() => setAdding(false)}
        />
      )}
    </section>
  );
}

/** One fitness marker on its own page: the same line, larger, with its ranges and its numbers. */
export function FitnessHistory({
  memberId,
  id,
  marks,
  undrawn,
}: {
  memberId: string;
  id: string;
  marks: Mark[];
  /** Its results that no chart can show: words, bounds, and values in another unit. */
  undrawn: ReactNode;
}) {
  const [range, setRange] = useState<Range>('36500'),
    { data, error } = useDaily(memberId, range, id),
    m = data?.markers[0];
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const other = data.otherUnit.length > 0 && <OtherUnit list={data.otherUnit} />;
  if (!m)
    return (
      <>
        {other}
        {undrawn || (!other && <p className="muted">No results for this marker yet.</p>)}
      </>
    );
  const weekly = data.by === 'week';
  return (
    <>
      {other}
      <section className="card pad stack">
        <div className="row between wrap">
          <p className="meta">{weekly ? 'Each point is a week’s average' : 'Each day'}</p>
          <RangeChoice range={range} setRange={setRange} />
        </div>
        <ChartFigure title="Over time" summary={summaryOf(m)} table={tableOf(m, weekly)}>
          {m.days.length ? (
            <Line m={m} weekly={weekly} marks={marks} />
          ) : (
            <p className="muted">Nothing in this time.</p>
          )}
        </ChartFigure>
      </section>
      {undrawn}
    </>
  );
}

const summaryOf = (m: Marker) =>
  `${m.days.length ? `${fullDate(m.days[0]!.on)} to ${fullDate(m.days.at(-1)!.on)}. ` : ''}Latest ${say(m, m.latest.value)} on ${fullDate(m.latest.on)}${
    m.usual !== null ? `, usually ${say(m, m.usual)}` : ''
  }.${m.takeovers.map((t) => ` From ${t.name} since ${fullDate(t.on)}.`).join('')}`;
export const tableOf = (m: Marker, weekly: boolean) => ({
  head: [weekly ? 'Week of' : 'Day', weekly ? 'Average' : 'Value'],
  rows: m.days.toReversed().map((d) => [fullDate(d.on), say(m, d.value)]),
});

function Trend({ m, weekly, to }: { m: Marker; weekly: boolean; to: string }) {
  const first = m.days[0]!.on,
    all = slots(first, m.days.at(-1)!.on, weekly ? 7 : 1),
    bars = BARS.has(m.key) && !weekly && all.length <= MOST_BARS,
    values = new Map(m.days.map((d) => [d.on, d.value])),
    old = stale(m, useMe().today);
  return (
    <ChartCard
      title={short(m)}
      to={to}
      value={`${say(m, m.latest.value)}${old ? ` · ${old}` : ''}`}
      summary={summaryOf(m)}
      table={tableOf(m, weekly)}
    >
      {bars ? (
        <Bars
          rows={all.map((on) => ({ on, parts: [values.get(on) ?? 0] }))}
          tones={['accent']}
          steps={COUNTS}
          axis={(v) => v.toLocaleString()}
          tip={(r) => (values.has(r.on) ? [say(m, r.parts[0]!)] : ['Nothing recorded'])}
        />
      ) : (
        <div className="fit-plot">
          <Line m={m} weekly={weekly} marks={[]} small />
        </div>
      )}
    </ChartCard>
  );
}

export interface Mark {
  v: number;
  label: string;
  color: string;
}
/** A marker's line: each day faint and the week's average strong, or a week a point over a long time. */
export function Line({ m, weekly, marks, small }: { m: Marker; weekly: boolean; marks: Mark[]; small?: boolean }) {
  const colors = useChartColors(),
    days = m.days,
    // A few values far apart are points joined by a line: an average or a break would hide them.
    sparse = isSparse(days),
    average = new Map(sparse || weekly ? [] : trailingWeek(days).map((d) => [d.on, d.value])),
    ys = [...days.map((d) => d.value), ...marks.map((x) => x.v)],
    [lo, hi] = [Math.min(...ys), Math.max(...ys)],
    pad = (hi - lo || Math.abs(hi) || 1) * 0.12,
    first = days[0]!.on,
    span = daysBetween(first, days.at(-1)!.on),
    // Where another tracker or scale took over. Drawn by the week, each starts at the week of its first day.
    swaps = m.takeovers
      .map((s) => ({ ...s, on: weekly ? byWeek([{ on: s.on, value: 0 }])[0]!.on : s.on }))
      .filter((s) => s.on > first && s.on <= days.at(-1)!.on),
    points = (list: { on: string; value: number | null }[]) => list.map((d) => ({ x: d.on, y: d.value })),
    line = sparse ? days : withBreaks(days);
  return (
    <ResponsiveLine
      data={
        average.size
          ? [
              { id: 'day', data: points(line) },
              {
                id: 'week',
                data: points(line.map((d) => ({ on: d.on, value: d.value === null ? null : average.get(d.on)! }))),
              },
            ]
          : [{ id: 'week', data: points(line) }]
      }
      theme={colors.nivo}
      colors={average.size ? [colors.axis, colors.accent] : [colors.accent]}
      layers={[
        'grid',
        'markers',
        ({ xScale, innerWidth, innerHeight }) => (
          <Swaps
            list={swaps.map((s) => ({
              ...s,
              x: (xScale as unknown as (d: Date) => number)(new Date(s.on)),
            }))}
            width={innerWidth}
            height={innerHeight}
            color={colors.text}
          />
        ),
        'axes',
        ({ series, lineGenerator }) =>
          series.map((s) => (
            <path
              key={s.id}
              d={lineGenerator(s.data.map((p) => p.position)) ?? ''}
              fill="none"
              stroke={s.color}
              strokeWidth={s.id === 'day' ? 1 : 2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )),
        ...(sparse ? (['points'] as const) : []),
        'mesh',
      ]}
      margin={{ top: swaps.length ? 22 : 8, right: 12, bottom: 24, left: 52 }}
      xScale={{ type: 'time', format: '%Y-%m-%d', useUTC: true }}
      yScale={{ type: 'linear', min: lo - pad, max: hi + pad }}
      axisBottom={{
        format: (d: Date) => tickLabel(fromUtc(d), span > 200),
        tickValues: dayTicks(first, days.at(-1)!.on, small ? 3 : 6).map((on) => new Date(on)),
        tickSize: 0,
        tickPadding: 8,
      }}
      axisLeft={{ format: (v: number) => v.toLocaleString(), tickValues: 4, tickSize: 0, tickPadding: 8 }}
      gridYValues={4}
      enableGridX={false}
      animate={false}
      pointSize={8}
      pointBorderWidth={2}
      pointBorderColor={colors.panel}
      useMesh
      markers={marks.map((x) => ({
        axis: 'y' as const,
        value: x.v,
        legend: x.label,
        legendPosition: 'top-left' as const,
        lineStyle: { stroke: x.color, strokeWidth: 1, strokeDasharray: '4 4' },
        textStyle: { fill: colors.text, fontSize: 11 },
      }))}
      tooltip={({ point }) => {
        const on = fromUtc(new Date(point.data.x)),
          value = days.find((d) => d.on === on)?.value,
          week = average.get(on);
        return value === undefined ? null : (
          <div className="chart-tip">
            <strong>{say(m, value)}</strong>
            {week !== undefined && <span>Week’s average {say(m, week)}</span>}
            <span>{weekly ? `Week of ${fullDate(on)}` : fullDate(on)}</span>
          </div>
        );
      }}
    />
  );
}

/** Where another tracker or scale took over: a line each, named where there is room, the newest first. */
function Swaps({
  list,
  width,
  height,
  color,
}: {
  list: { name: string; on: string; x: number }[];
  width: number;
  height: number;
  color: string;
}) {
  // The right edge of what is still free.
  let free = width;
  return list
    .toSorted((a, b) => b.x - a.x)
    .map(({ name, on, x }) => {
      const text = `${name} from here`,
        // At least as wide as it is drawn at this size.
        wide = text.length * 6.2,
        // Beside its own line: after it, else before it.
        after = x + wide <= free,
        fits = after || (x <= free && x >= wide);
      if (fits) free = (after ? x : x - wide) - 8;
      return (
        <g key={`${name} ${on}`}>
          <line x1={x} x2={x} y1={0} y2={height} stroke={color} strokeWidth={1.5} strokeDasharray="6 4">
            {!fits && <title>{text}</title>}
          </line>
          {fits && (
            <text x={x} y={-8} textAnchor={after ? 'start' : 'end'} fill={color} fontSize={11}>
              {text}
            </text>
          )}
        </g>
      );
    });
}

function Stages({
  of,
  weekly,
  link,
}: {
  of: (k: string) => Marker | undefined;
  weekly: boolean;
  link: (t: string) => string;
}) {
  const { today } = useMe(),
    // Drawn in minutes, whatever unit the household keeps it in: it is given only what can be.
    minutes = (m: Marker, v: number) => inUnit(v, m.unit, 'min')!,
    nightly = (m?: Marker) => m?.days.map((d) => ({ ...d, value: minutes(m, d.value) })) ?? [],
    total = of('sleep-duration'),
    split = STAGES.map(([k]) => nightly(of(k))),
    staged = new Set(split.flat().map((d) => d.on)),
    // A night whose tracker didn't tell the stages apart is one bar, of the whole.
    raw = [...split, nightly(total).filter((d) => !staged.has(d.on))],
    shades = raw[3]!.length ? [...STAGES, ['', 'Asleep', 'whole'] as const] : STAGES,
    nights = raw.flat().map((d) => d.on),
    // More nights than there is room for become weeks here too.
    long = !weekly && nights.length > 0 && new Set(nights).size > MOST_BARS,
    byWeeks = weekly || long,
    parts = raw.map((days) => new Map((long ? byWeek(days) : days).map((d) => [d.on, d.value]))),
    known = [...new Set(parts.flatMap((p) => [...p.keys()]))].sort(),
    rows = slots(known[0]!, known.at(-1)!, byWeeks ? 7 : 1).map((on) => ({
      on,
      parts: parts.map((p) => p.get(on) ?? 0),
    })),
    has = new Set(known),
    old = total && stale(total, today),
    day = (on: string) => (byWeeks ? `Week of ${fullDate(on)}` : fullDate(on));
  return (
    <ChartCard
      className="fit-two"
      title={byWeeks ? 'Sleep a night, by week' : 'Sleep each night'}
      {...(total && { to: link('activity/sleep-duration') })}
      value={total ? `${valueOf(minutes(total, total.latest.value), 'min')}${old ? ` · ${old}` : ''}` : ''}
      summary={`${plural(known.length, byWeeks ? 'week' : 'night')} from ${fullDate(known[0]!)} to ${fullDate(known.at(-1)!)}, split into deep, REM and light sleep where the tracker told them apart.`}
      table={{
        head: [byWeeks ? 'Week of' : 'Night', ...shades.map(([, name]) => name)],
        rows: known
          .toReversed()
          .map((on) => [
            fullDate(on),
            ...shades.map((_, i) => (parts[i]!.has(on) ? valueOf(parts[i]!.get(on)!, 'min') : '')),
          ]),
      }}
    >
      <Bars
        rows={rows}
        tones={shades.map(([, , tone]) => tone)}
        steps={HOURS}
        axis={(v) => `${v / 60} h`}
        tip={(r) =>
          has.has(r.on)
            ? shades.flatMap(([, name], i) => (parts[i]!.has(r.on) ? [`${name} ${valueOf(r.parts[i]!, 'min')}`] : []))
            : ['Nothing recorded']
        }
        day={day}
      />
      <div className="row wrap fit-legend">
        {shades.map(([, name, tone]) => (
          <span key={tone} className="meta">
            <i className={`tone-${tone}`} />
            {name}
          </span>
        ))}
      </div>
    </ChartCard>
  );
}

interface Row {
  on: string;
  parts: number[];
}
/** Bars from zero, stacked where a day has parts, with the one under the pointer said in full. */
export function Bars({
  rows,
  tones,
  steps,
  axis,
  tip,
  day = fullDate,
}: {
  rows: Row[];
  tones: readonly string[];
  steps: readonly number[];
  axis: (v: number) => string;
  tip: (r: Row) => string[];
  day?: (on: string) => string;
}) {
  const [over, setOver] = useState<number | null>(null),
    ticks = axisFromZero(Math.max(...rows.map((r) => r.parts.reduce((a, b) => a + b, 0))), steps),
    top = ticks.at(-1)!,
    at = over === null ? undefined : rows[over],
    long = daysBetween(rows[0]!.on, rows.at(-1)!.on) > 200,
    move = (e: PointerEvent<HTMLDivElement>) => {
      const box = e.currentTarget.getBoundingClientRect();
      setOver(Math.min(rows.length - 1, Math.max(0, Math.floor(((e.clientX - box.left) / box.width) * rows.length))));
    };
  return (
    <div className="fit-plot fit-bars">
      <div className="fit-y">
        {ticks.map((t) => (
          <span key={t} style={{ bottom: `${(t / top) * 100}%` }}>
            {axis(t)}
          </span>
        ))}
      </div>
      <div
        className={`fit-area${rows.length > MOST_BARS ? ' tight' : ''}`}
        onPointerMove={move}
        onPointerDown={move}
        onPointerLeave={() => setOver(null)}
      >
        {ticks.map((t) => (
          <hr key={t} style={{ bottom: `${(t / top) * 100}%` }} />
        ))}
        {rows.map((r, i) => (
          <div key={r.on} className={i === over ? 'over' : ''}>
            {r.parts.map(
              (p, j) => p > 0 && <i key={j} className={`tone-${tones[j]}`} style={{ height: `${(p / top) * 100}%` }} />,
            )}
          </div>
        ))}
        {at && (
          <div
            className={`chart-tip fit-tip${over! > rows.length / 2 ? ' left' : ''}`}
            style={{ insetInlineStart: `${((over! + 0.5) / rows.length) * 100}%` }}
          >
            {tip(at).map((line) => (
              <strong key={line}>{line}</strong>
            ))}
            <span>{day(at.on)}</span>
          </div>
        )}
      </div>
      <div className="fit-x">
        {[...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])].map((i) => (
          <span key={i}>{tickLabel(rows[i]!.on, long)}</span>
        ))}
      </div>
    </div>
  );
}

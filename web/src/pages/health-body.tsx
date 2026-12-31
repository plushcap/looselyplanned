import { addDays, bodyMeasure, byWeek, sameUnit, type DayValue } from '@lp/shared';
import { Weight } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ChartCard, ChartFigure } from '../charts.tsx';
import { useAction, useActionPages, useMe, type ActionOutput } from '../lib/api.ts';
import { dayAndDate, fullDate, monthName, plural, shortDate, timeOfDay } from '../lib/format.ts';
import { change, trailingWeek, valueOf } from '../lib/health.ts';
import { Empty, Loading, Problem, SectionHead, Segmented, ShowMore, Tile } from '../ui.tsx';
import {
  AlsoRecorded,
  Line,
  lineSays,
  NotMeasured,
  OtherUnit,
  RangeChoice,
  tableOf,
  type Marker,
  type Range,
} from './health-fitness.tsx';
import { WITHINGS } from './health-withings.tsx';
import { SignInGear, useOutcome } from './tracker-oauth.tsx';
import { SyncNow, TrackerCard, TrackerNotice, useConnects, useTrackerNews } from './tracker.tsx';

/** The measures a scale makes, in the order they are shown, with their short names. Any other marker comes after. */
const NAMES: Record<string, string> = {
  weight: 'Weight',
  'body-fat-percent': 'Body fat',
  'fat-mass': 'Fat mass',
  'muscle-mass': 'Muscle mass',
  'body-water': 'Body water',
  'bone-mass': 'Bone mass',
  'visceral-fat-index': 'Visceral fat',
  'basal-metabolic-rate': 'Basal metabolic rate',
  'metabolic-age': 'Metabolic age',
};
const ORDER = Object.keys(NAMES),
  place = (key: string) => (ORDER.includes(key) ? ORDER.indexOf(key) : ORDER.length);
/** What a weight adds up from, and the color each part keeps everywhere. */
const PARTS = [
  ['muscle-mass', 'Muscle'],
  ['fat-mass', 'Fat'],
  ['bone-mass', 'Bone'],
] as const;
const signed = (by: number, unit: string | null) => {
  const n = Math.round(by * 10) / 10;
  return n === 0
    ? 'No change'
    : `${n > 0 ? '+' : '−'}${unit === '%' ? `${Math.abs(n).toFixed(1)} points` : valueOf(Math.abs(n), unit)}`;
};
interface View {
  memberId: string;
  link: (t: string) => string;
}

/** What a scale measures: the person's own Withings, or a weight from anywhere else it is kept. */
export function BodyTab({ memberId, id, link }: View & { id: string | undefined }) {
  const navigate = useNavigate(),
    connects = useConnects(memberId),
    tracker = useTrackerNews(WITHINGS, connects),
    view = id === 'weigh-ins' ? 'weigh-ins' : 'trends',
    // All of it at once, by the day: a range is chosen from it, and the last weigh-in may be years ago.
    { data, error } = useAction('health.daily', { memberId, tab: 'body', days: 36_500 }, view === 'trends');
  useOutcome(WITHINGS);
  if (view === 'trends' && !data) return error ? <Problem error={error} /> : <Loading />;
  if (view === 'trends' && data && !data.markers.length && !data.notNumeric.length && !data.otherUnit.length)
    return (
      <div className="stack lg">
        {connects && <TrackerCard t={WITHINGS} />}
        <Empty icon={Weight} title="No weigh-ins yet">
          {!connects
            ? 'Nothing shared here.'
            : tracker?.connected
              ? 'Withings is connected. Your weigh-ins show here after the next read.'
              : tracker?.configured === false
                ? 'Your weight, body fat and muscle show here with every weigh-in, once Withings is set up.'
                : 'Connect Withings above, and your weight, body fat and muscle show here with every weigh-in you have ever made.'}
        </Empty>
        <NotMeasured list={data.notMeasured} tab="body" link={link} />
      </div>
    );
  return (
    <div className="stack lg">
      {connects && <TrackerNotice t={WITHINGS} />}
      <div className="row between wrap">
        <Segmented
          label="Body"
          value={view}
          onChange={(v) => void navigate(link(v === 'trends' ? 'body' : 'body/weigh-ins'))}
          options={
            [
              ['trends', 'Trends'],
              ['weigh-ins', 'Weigh-ins'],
            ] as const
          }
        />
        {connects && (
          <div className="row wk-source">
            <SyncNow t={WITHINGS} />
            <SignInGear t={WITHINGS} />
          </div>
        )}
      </div>
      {view === 'trends' && data ? (
        <>
          <OtherUnit list={data.otherUnit} to={(k) => link(`body/${k}`)} />
          <Trends markers={data.markers} words={data.notNumeric} link={link} />
          <NotMeasured list={data.notMeasured} tab="body" link={link} />
        </>
      ) : (
        <>
          <WeighIns memberId={memberId} />
          <TypedIn memberId={memberId} link={link} />
        </>
      )}
    </div>
  );
}

function Trends({
  markers,
  words,
  link,
}: {
  markers: Marker[];
  /** Markers only ever written as text, which no chart can draw. */
  words: ActionOutput<'health.daily'>['notNumeric'];
  link: View['link'];
}) {
  const { today } = useMe(),
    [range, setRange] = useState<Range>('90'),
    weekly = range === '36500',
    newest = markers.reduce((a, m) => (m.latest.on > a ? m.latest.on : a), ''),
    // Counted back from the last day there is anything, where that was longer ago than the range: never an empty page.
    stale = newest !== '' && newest < addDays(today, -Number(range)),
    from = addDays(stale ? newest : today, -Number(range));
  const shown = markers
      .map((m) => {
        const known = bodyMeasure(m),
          // One by its key comes before one only known by its name.
          is = markers.some((x) => x.key === known) ? m.key : known,
          all = m.days.filter((d) => d.on >= from);
        return { ...m, is, name: NAMES[is] ?? m.name, all, days: weekly ? byWeek(all) : all };
      })
      .sort((a, b) => place(a.is) - place(b.is)),
    weight = shown.find((m) => m.is === 'weight' && m.days.length > 1),
    others = shown.filter((m) => m !== weight),
    drawn = others.filter((m) => m.days.length > 1),
    listed = [
      ...others
        .filter((m) => m.days.length < 2)
        .map((m) => ({ to: `body/${m.key}`, name: m.name, on: m.latest.on, value: valueOf(m.latest.value, m.unit) })),
      ...words.map((w) => ({ to: `body/${w.key}`, name: w.name, on: w.latestOn })),
    ],
    // All over the same days, though a newer scale may have started on one of them later.
    made = PARTS.map(([key]) => shown.find((m) => m.is === key)?.all ?? []),
    start = made.reduce((a, d) => (d[0] && d[0].on > a ? d[0].on : a), ''),
    end = made.reduce((a, d) => (d.length && d.at(-1)!.on < a ? d.at(-1)!.on : a), today),
    parts = PARTS.flatMap(([key, name], i) => {
      const c = change(made[i]!.filter((d) => d.on >= start && d.on <= end));
      return c
        ? [{ name, tone: name.toLowerCase(), unit: shown.find((m) => m.is === key)!.unit, since: start, ...c }]
        : [];
    }),
    // A part missing, or one kept in another unit, and they add up to nothing.
    whole = parts.length === PARTS.length && parts.every((p) => sameUnit(p.unit, parts[0]!.unit));
  return (
    <>
      <div className="row between wrap">
        <p className="meta">
          {stale ? `Up to ${fullDate(newest)}, the last time anything was measured.` : lineSays(weekly)}
        </p>
        <RangeChoice range={range} setRange={setRange} />
      </div>
      {(weight || whole) && (
        <div className={weight && whole ? 'body-top' : 'stack'}>
          {weight && <WeightCard m={weight} weekly={weekly} today={today} link={link} />}
          {whole && <MadeOf parts={parts} />}
        </div>
      )}
      {drawn.length > 0 && (
        <section className="stack">
          <SectionHead title="Each measure" />
          <div className="fit-grid">
            {drawn.map((m) => {
              const c = change(m.all),
                said = c ? `${signed(c.by, m.unit)} since ${fullDate(m.all[0]!.on)}` : '';
              return (
                <ChartCard
                  key={m.key}
                  title={m.name}
                  to={link(`body/${m.key}`)}
                  value={valueOf(m.latest.value, m.unit)}
                  summary={said}
                  table={tableOf(m, weekly)}
                >
                  <p className="meta body-delta">{said}</p>
                  <div className="fit-plot">
                    <Line m={m} weekly={weekly} marks={[]} small />
                  </div>
                </ChartCard>
              );
            })}
          </div>
        </section>
      )}
      <AlsoRecorded list={listed} link={link} />
    </>
  );
}
type Shown = Marker & { all: DayValue[] };

function WeightCard({ m, weekly, today, link }: { m: Shown; weekly: boolean; today: string; link: View['link'] }) {
  const week = trailingWeek(m.all.slice(-7)).at(-1)!.value,
    c = change(m.all),
    since = fullDate(m.all[0]!.on);
  return (
    <section className="card pad stack">
      <div className="body-now">
        <div>
          <p className="meta">
            {m.latest.on === today
              ? 'Weight, average of the last 7 days'
              : `Weight, average of the 7 days to ${shortDate(m.latest.on, today)}`}
          </p>
          <p className="body-hero">{valueOf(week, m.unit)}</p>
        </div>
        {c && (
          <div>
            <p className="meta">Since {since}</p>
            <p className="body-second">{signed(c.by, m.unit)}</p>
          </div>
        )}
        <div>
          <p className="meta">Last day weighed, {shortDate(m.latest.on, today)}</p>
          <p className="body-second">{valueOf(m.latest.value, m.unit)}</p>
        </div>
      </div>
      <ChartFigure
        title={<Link to={link(`body/${m.key}`)}>Weight</Link>}
        summary={`${since} to ${fullDate(m.latest.on)}`}
        table={tableOf(m, weekly)}
      >
        <Line m={m} weekly={weekly} marks={[]} />
      </ChartFigure>
    </section>
  );
}

/** Whether what came off was fat or muscle, which a weight alone doesn't say. */
function MadeOf({
  parts,
}: {
  parts: { name: string; tone: string; unit: string | null; since: string; to: number; by: number }[];
}) {
  const total = parts.reduce((a, p) => a + p.to, 0),
    most = Math.max(...parts.map((p) => Math.abs(p.by)), 1);
  return (
    <section className="card pad stack">
      <SectionHead title="What it is made of" sub="The average of the last week measured" />
      <div className="body-split" aria-hidden>
        {parts.map((p) => (
          <i key={p.name} className={`tone-${p.tone}`} style={{ flexGrow: p.to }} />
        ))}
      </div>
      <ul className="body-parts">
        {parts.map((p) => (
          <li key={p.name}>
            <span className="fit-legend">
              <i className={`tone-${p.tone}`} />
              {p.name}
            </span>
            <span className="strong">{valueOf(p.to, p.unit)}</span>
            <span className="meta">{Math.round((p.to / total) * 100)}%</span>
          </li>
        ))}
      </ul>
      <hr className="hr" />
      <SectionHead title="What changed" sub={`Since ${fullDate(parts[0]!.since)}, first week against last`} />
      <div className="body-changed">
        {parts.map((p) => (
          <div key={p.name}>
            <span className="row between">
              <span className="strong">{p.name}</span>
              <span className="strong">{signed(p.by, p.unit)}</span>
            </span>
            <span className="body-bar">
              <i
                className={`tone-${p.tone}`}
                hidden={Math.abs(p.by) < 0.05}
                style={{ width: `${(Math.abs(p.by) / most) * 50}%`, [p.by < 0 ? 'right' : 'left']: '50%' }}
              />
            </span>
          </div>
        ))}
        <p className="row between meta">
          <span>Lost</span>
          <span>Gained</span>
        </p>
      </div>
      <p className="meta">A scale estimates fat and muscle, so read these over weeks, not from one day to the next.</p>
    </section>
  );
}

type WeighIn = ActionOutput<'health.list_weigh_ins'>[number];
const measure = (w: WeighIn, key: string) => w.measures.find((m) => m.key === key);
/** Every time on the scale, newest first, with the difference from the one before. */
function WeighIns({ memberId }: { memberId: string }) {
  const { today } = useMe(),
    { pages, error, more } = useActionPages('health.list_weigh_ins', { memberId }, (p) => p.length),
    list = pages?.flat() ?? [];
  if (!pages) return error ? <Problem error={error} /> : <Loading />;
  if (!list.length)
    return (
      <Empty icon={Weight} title="No weigh-ins from a scale">
        Each time on a Withings scale shows here. What another tracker measured is on Trends.
      </Empty>
    );
  // Only what this person's scale measures has a column.
  const columns = ORDER.slice(1)
    .filter((k) => list.some((w) => measure(w, k)))
    // A phone has room for the first.
    .map((k) => ({ k, look: k === 'body-fat-percent' ? 'num' : 'num body-more' }));
  return (
    <section className="stack">
      {[...Map.groupBy(list, (w) => w.on.slice(0, 7))].map(([month, rows]) => (
        <div key={month} className="card body-table">
          <h2>{monthName(`${month}-01`)}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Day</th>
                  <th className="num">Weight</th>
                  <th className="num">Change</th>
                  {columns.map(({ k, look }) => (
                    <th key={k} className={look}>
                      {NAMES[k]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((w) => {
                  const weight = measure(w, 'weight');
                  return (
                    <tr key={w.id}>
                      <td title={w.scale ?? undefined}>
                        {dayAndDate(w.on, today)}
                        <span className="meta">{timeOfDay(w.at, w.timeZone)}</span>
                      </td>
                      <td className="num strong">{weight && valueOf(weight.value, weight.unit)}</td>
                      <td className="num">
                        {w.change !== null &&
                          (Math.round(w.change * 10) ? signed(w.change, weight!.unit) : valueOf(0, weight!.unit))}
                      </td>
                      {columns.map(({ k, look }) => {
                        const m = measure(w, k);
                        return (
                          <td key={k} className={look}>
                            {m
                              ? valueOf(m.value, m.unit)
                              : k === 'body-fat-percent' &&
                                w.measures.length === 1 && <span className="meta">Weight only</span>}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <ShowMore more={more} />
    </section>
  );
}
/** Weigh-ins kept as results rather than a scale's readings: typed in, or imported from somewhere but a tracker. */
function TypedIn({ memberId, link }: View) {
  const { pages, error, more } = useActionPages('health.list_tests', { memberId, weighIns: true }, (p) => p.length),
    list = pages?.flat() ?? [];
  if (error && !pages) return <Problem error={error} />;
  if (!list.length) return null;
  return (
    <section className="stack">
      <SectionHead title="Typed in or imported" sub="Each opens with its notes and reports" />
      <div className="card list">
        {list.map((t) => (
          <Link key={t.id} className="item" to={link(`weigh-in/${t.id}`)}>
            <Tile icon={Weight} />
            <span className="grow">
              <span className="title">{t.name ?? 'Weigh-in'}</span>
              <span className="meta">
                {[
                  fullDate(t.collectedOn),
                  plural(t.results, 'measure'),
                  t.documents > 0 && plural(t.documents, 'report'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          </Link>
        ))}
      </div>
      <ShowMore more={more} />
    </section>
  );
}

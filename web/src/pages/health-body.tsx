import { addDays, byWeek, type DayValue } from '@lp/shared';
import { Activity, Weight } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ChartCard, ChartFigure } from '../charts.tsx';
import { useAction, useActionPages, useMe, type ActionOutput } from '../lib/api.ts';
import { fullDate, longDay, monthName, shortDate } from '../lib/format.ts';
import { change, trailingWeek, valueOf } from '../lib/health.ts';
import { Empty, Loading, Problem, SectionHead, Segmented, ShowMore, Tile } from '../ui.tsx';
import { Line, NotMeasured, RangeChoice, type Marker, type Range } from './health-fitness.tsx';
import { WITHINGS } from './health-withings.tsx';
import { SignInGear, useOutcome } from './tracker-oauth.tsx';
import { SyncNow, TrackerCard, TrackerNotice, useTracker } from './tracker.tsx';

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
  ['muscle-mass', 'Muscle', 'muscle'],
  ['fat-mass', 'Fat', 'fat'],
  ['bone-mass', 'Bone', 'bone'],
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
    me = useMe(),
    own = memberId === me.member.id,
    connects = own && (me.access.health === 'all' || me.access.health === 'own'),
    connected = useTracker(WITHINGS, connects).data?.connected,
    // All of it at once, by the day: a range is chosen from it, and the last weigh-in may be years ago.
    { data, error } = useAction('health.daily', { memberId, domain: 'body_composition', days: 36_500 }),
    view = id === 'weigh-ins' ? 'weigh-ins' : 'trends';
  useOutcome(WITHINGS);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  if (!data.markers.length && !data.notNumeric.length)
    return (
      <div className="stack lg">
        {connects && <TrackerCard t={WITHINGS} />}
        <Empty icon={Weight} title="No weigh-ins yet">
          {!connects
            ? 'Nothing shared here.'
            : connected
              ? 'Withings is connected. Your weigh-ins show here after the next read.'
              : 'Connect Withings above, and your weight, body fat and muscle show here with every weigh-in you have ever made.'}
        </Empty>
        <NotMeasured list={data.notMeasured} tab="body" domain="body_composition" link={link} />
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
      {view === 'trends' ? (
        <>
          <Trends markers={data.markers} words={data.notNumeric} link={link} />
          <NotMeasured list={data.notMeasured} tab="body" domain="body_composition" link={link} />
        </>
      ) : (
        <WeighIns memberId={memberId} />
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
      .map((m) => ({ ...m, all: m.days.filter((d) => d.on >= from), name: NAMES[m.key] ?? m.name }))
      .map((m) => ({ ...m, days: weekly ? byWeek(m.all) : m.all }))
      .sort((a, b) => place(a.key) - place(b.key)),
    weight = shown.find((m) => m.key === 'weight' && m.days.length > 1),
    others = shown.filter((m) => m !== weight),
    drawn = others.filter((m) => m.days.length > 1),
    listed = [
      ...others
        .filter((m) => m.days.length < 2)
        .map((m) => ({ key: m.key, name: m.name, on: m.latest.on, value: valueOf(m.latest.value, m.unit) })),
      ...words.map((w) => ({ key: w.key, name: w.name, on: w.latestOn, value: '' })),
    ],
    parts = PARTS.flatMap(([key, name, tone]) => {
      const m = shown.find((x) => x.key === key),
        c = m && change(m.all);
      return c ? [{ name, tone, unit: m.unit, since: m.all[0]!.on, ...c }] : [];
    }),
    // A part missing, or one kept in another unit, and they add up to nothing.
    whole = parts.length === PARTS.length && parts.every((p) => p.unit === parts[0]!.unit);
  return (
    <>
      <div className="row between wrap">
        <p className="meta">
          {stale
            ? `Up to ${fullDate(newest)}, the last time anything was measured.`
            : weekly
              ? 'Each point is a week’s average'
              : 'Faint line: each day. Strong line: the average of the last 7 days.'}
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
      {listed.length > 0 && (
        <section className="stack">
          <SectionHead title="Also recorded" sub="The latest of each. Open one for its chart." />
          <div className="card list many">
            {listed.map((m) => (
              <Link key={m.key} className="item" to={link(`body/${m.key}`)}>
                <Tile icon={Activity} />
                <span className="grow">
                  <span className="title">{m.name}</span>
                  <span className="meta">{fullDate(m.on)}</span>
                </span>
                <span className="strong">{m.value}</span>
              </Link>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
type Shown = Marker & { all: DayValue[] };
const tableOf = (m: Shown, weekly: boolean) => ({
  head: [weekly ? 'Week of' : 'Day', m.name],
  rows: m.days.toReversed().map((d) => [fullDate(d.on), valueOf(d.value, m.unit)]),
});

function WeightCard({ m, weekly, today, link }: { m: Shown; weekly: boolean; today: string; link: View['link'] }) {
  const week = trailingWeek(m.all).at(-1)!.value,
    c = change(m.all),
    since = fullDate(m.all[0]!.on);
  return (
    <section className="card pad stack">
      <div className="body-now">
        <div>
          <p className="meta">
            {m.latest.on < addDays(today, -7)
              ? `Weight, average of the 7 days to ${shortDate(m.latest.on, today)}`
              : 'Weight, average of the last 7 days'}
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
          <p className="meta">Last weigh-in, {shortDate(m.latest.on, today)}</p>
          <p className="body-second">{valueOf(m.latest.value, m.unit)}</p>
        </div>
      </div>
      <ChartFigure
        title={<Link to={link('body/weight')}>Weight</Link>}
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
        <p className="body-ends meta">
          <span>Lost</span>
          <span>Gained</span>
        </p>
      </div>
      <p className="meta">A scale estimates fat and muscle, so read these over weeks, not from one day to the next.</p>
    </section>
  );
}

type WeighIn = ActionOutput<'health.list_weigh_ins'>[number];
const timeOf = (at: string) => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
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
        What is on Trends was typed in or came from another tracker. Each time on a Withings scale shows here.
      </Empty>
    );
  // Only what this person's scale measures has a column.
  const columns = ORDER.slice(1).filter((k) => list.some((w) => measure(w, k)));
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
                  {columns.map((k) => (
                    <th key={k} className={`num ${k === 'body-fat-percent' ? '' : 'body-more'}`}>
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
                        {longDay(w.on).slice(0, 3)}, {shortDate(w.on, today)}{' '}
                        <span className="meta">{timeOf(w.at)}</span>
                      </td>
                      <td className="num strong">{weight && valueOf(weight.value, weight.unit)}</td>
                      <td className="num">
                        {w.change !== null && (w.change ? signed(w.change, weight!.unit) : valueOf(0, weight!.unit))}
                      </td>
                      {columns.map((k) => {
                        const m = measure(w, k);
                        return (
                          <td key={k} className={`num ${k === 'body-fat-percent' ? '' : 'body-more'}`}>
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

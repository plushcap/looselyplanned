import { daysBetween, fromUtc, type WorkoutSet } from '@lp/shared';
import { ResponsiveLine } from '@nivo/line';
import { Activity, Dumbbell, Trophy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ChartCard, ChartFigure, useChartColors } from '../charts.tsx';
import type { ActionOutput } from '@lp/server/api';
import { useAction, useActionPages, useMe } from '../lib/api.ts';
import { fullDate, longDay, monthName, plural, shortDate } from '../lib/format.ts';
import { dayTicks, tickLabel } from '../lib/health.ts';
import { useWide } from '../lib/layout.ts';
import { distanceText, figuresOf, muscleName, setText, totalText, whole, type Figure } from '../lib/workouts.ts';
import { Back, Badge, Empty, Loading, Problem, SearchBox, SectionHead, Segmented, ShowMore, Tile } from '../ui.tsx';
import { Bars } from './health-fitness.tsx';
import { HEVY } from './health-hevy.tsx';
import { SyncNow, TrackerCard, TrackerGear, TrackerNotice, useTracker } from './tracker.tsx';

type LinkTo = (t: string) => string;
type Unit = ActionOutput<'health.list_workouts'>['unit'];
type Session = ActionOutput<'health.list_workouts'>['workouts'][number];
interface View {
  memberId: string;
  /** What is open, or undefined for the list on its own. */
  id: string | undefined;
  link: LinkTo;
  /** The page is the person's own, and they may connect a source to it. */
  connects: boolean;
}
const day = (on: string, today: string) => `${longDay(on).slice(0, 3)}, ${shortDate(on, today)}`;
const time = (iso: string) => new Intl.DateTimeFormat('en-US', { timeStyle: 'short' }).format(new Date(iso));
const minutes = (n: number) => (n < 60 ? `${n} min` : `${Math.floor(n / 60)} h${n % 60 ? ` ${n % 60} min` : ''}`);

/**
 * What a person did in each workout, put together from every source that recorded it: a session at a time, an exercise
 * over time, and the weeks added up.
 */
export function WorkoutsTab({ memberId, id, link }: { memberId: string; id: string | undefined; link: LinkTo }) {
  const navigate = useNavigate(),
    me = useMe(),
    connects = memberId === me.member.id && (me.access.health === 'all' || me.access.health === 'own'),
    view = id === 'trends' ? 'trends' : id === 'exercises' || id?.startsWith('x-') ? 'exercises' : 'sessions',
    open = id === 'exercises' || id === 'trends' ? undefined : id,
    wide = useWide(),
    shown = { memberId, id: open?.replace(/^x-/, ''), link, connects };
  return (
    <div className="stack lg workouts">
      {connects && <TrackerNotice t={HEVY} />}
      {(wide || !open) && (
        <div className="row between wrap">
          <Segmented
            label="Workouts"
            value={view}
            onChange={(v) => void navigate(link(v === 'sessions' ? 'workouts' : `workouts/${v}`))}
            options={
              [
                ['sessions', 'Sessions'],
                ['exercises', 'Exercises'],
                ['trends', 'Trends'],
              ] as const
            }
          />
          {connects && (
            <div className="row wk-source">
              <SyncNow t={HEVY} />
              <TrackerGear t={HEVY} />
            </div>
          )}
        </div>
      )}
      {view === 'sessions' && <Sessions {...shown} />}
      {view === 'exercises' && <Exercises {...shown} />}
      {view === 'trends' && <Trends {...shown} />}
    </div>
  );
}
/** A list with what is open beside it from a computer's width, and one or the other below it. */
const Side = ({ list, children, open }: { list: ReactNode; children: ReactNode; open: boolean }) => {
  const wide = useWide();
  return (
    <div className="wk-side">
      {(wide || !open) && list}
      {(wide || open) && <div className="stack">{children}</div>}
    </div>
  );
};
function Nothing({ connects, title, children }: { connects: boolean; title: string; children: string }) {
  const connected = useTracker(HEVY, connects).data?.connected;
  return (
    <div className="stack lg">
      {connects && !connected && <TrackerCard t={HEVY} />}
      <Empty icon={Dumbbell} title={title}>
        {!connects
          ? 'Nothing shared here.'
          : connected
            ? 'Hevy is connected. What you log there shows here after the next read.'
            : children}
      </Empty>
    </div>
  );
}

function Sessions({ memberId, id, link, connects }: View) {
  const [kind, setKind] = useState<'all' | Session['kind']>('all'),
    wide = useWide(),
    { today } = useMe(),
    { pages, error, more } = useActionPages(
      'health.list_workouts',
      { memberId, ...(kind !== 'all' && { kind }) },
      (p) => p.workouts.length,
      { enabled: wide || !id },
    ),
    list = pages?.flatMap((p) => p.workouts) ?? [],
    shown = id ?? (wide ? list[0]?.id : undefined);
  if (!pages && (wide || !id)) return error ? <Problem error={error} /> : <Loading />;
  if (!list.length && kind === 'all' && !id)
    return (
      <Nothing connects={connects} title="No workouts yet">
        Connect Hevy above, and each workout shows here with its exercises and sets. What Whoop records shows here too.
      </Nothing>
    );
  return (
    <Side
      open={id !== undefined}
      list={
        <section className="card wk-list" aria-label="Sessions">
          <div className="wk-filter">
            <Segmented
              label="Kind"
              value={kind}
              onChange={setKind}
              options={
                [
                  ['all', 'All'],
                  ['lifting', 'Lifting'],
                  ['cardio', 'Cardio'],
                ] as const
              }
            />
          </div>
          {!list.length && <p className="muted wk-none">None of these yet.</p>}
          {[...Map.groupBy(list, (s) => s.on.slice(0, 7))].map(([m, rows]) => (
            <div key={m}>
              <h3 className="wk-month">{monthName(`${m}-01`)}</h3>
              <div className="list flush">
                {rows.map((s) => (
                  <Link
                    key={s.id}
                    className="item"
                    to={link(`workouts/${s.id}`)}
                    aria-current={s.id === shown ? 'page' : undefined}
                  >
                    <Tile
                      icon={s.kind === 'lifting' ? Dumbbell : Activity}
                      tint={s.kind === 'lifting' ? 'plum' : 'coral'}
                    />
                    <span className="grow">
                      <span className="title">{s.name}</span>
                      <span className="meta">
                        {[day(s.on, today), minutes(s.minutes), s.setCount > 0 && plural(s.setCount, 'set')]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    {s.bests > 0 && <Trophy className="wk-best" role="img" aria-label="Has a personal best" />}
                  </Link>
                ))}
              </div>
            </div>
          ))}
          {more && (
            <div className="wk-none">
              <ShowMore more={more} />
            </div>
          )}
        </section>
      }
    >
      {shown && <OneSession key={shown} memberId={memberId} id={shown} link={link} />}
    </Side>
  );
}

const Fact = ({ name, value, sub }: { name: string; value: string; sub?: string | false | undefined }) => (
  <div>
    <span className="meta">{name}</span>
    <strong>{value}</strong>
    {sub && <span className="meta">{sub}</span>}
  </div>
);
const KINDS: Partial<Record<WorkoutSet['kind'], [string, string]>> = {
  warmup: ['W', 'Warm-up'],
  failure: ['F', 'To failure'],
  dropset: ['D', 'Drop set'],
};
/** An exercise's sets, each as short as it can be said, the personal best marked. */
const Sets = ({
  measure,
  sets,
  best,
  unit,
}: {
  measure: string;
  sets: WorkoutSet[];
  best: number | null;
  unit: Unit;
}) => (
  <span className="wk-chips">
    {sets.map((s, i) => {
      const kind = KINDS[s.kind];
      return (
        <span key={i} className={i === best ? 'best' : s.kind === 'warmup' ? 'warm' : ''}>
          {kind && (
            <abbr title={kind[1]} aria-label={kind[1]}>
              {kind[0]}
            </abbr>
          )}
          {setText(measure, s, unit)}
          {i === best && <Trophy role="img" aria-label="Personal best" />}
        </span>
      );
    })}
  </span>
);
const ZONES = ['Rest', 'Zone 1', 'Zone 2', 'Zone 3', 'Zone 4', 'Zone 5'];
const SOURCE = { hevy: 'Hevy', whoop: 'Whoop' };
function OneSession({ memberId, id, link }: { memberId: string; id: string; link: LinkTo }) {
  const wide = useWide(),
    { data: s, error } = useAction('health.get_workout', { memberId, id });
  const back = !wide && <Back to={link('workouts')}>Workouts</Back>;
  if (!s)
    return (
      <>
        {back}
        {error ? <Problem error={error} /> : <Loading />}
      </>
    );
  const zones = s.zoneSeconds ?? [],
    sum = zones.reduce((a, b) => a + b, 0),
    weighed = s.exercises.some((e) => e.sets.some((x) => x.weight && x.reps));
  return (
    <>
      {back}
      <section className="card pad stack">
        <SectionHead title={s.name} sub={`${longDay(s.on)}, ${time(s.startedAt)} to ${time(s.endedAt)}`}>
          {s.bests > 0 && (
            <Badge tint="amber" icon={Trophy}>
              {plural(s.bests, 'personal best', 'personal bests')}
            </Badge>
          )}
        </SectionHead>
        {s.notes && <p className="wk-notes">{s.notes}</p>}
        <div className="wk-figures">
          <Fact name="Time" value={minutes(s.minutes)} />
          {s.setCount > 0 && <Fact name="Sets" value={String(s.setCount)} />}
          {s.lifted > 0 && <Fact name="Weight lifted" value={`${whole(s.lifted)} ${s.unit}`} />}
          {s.distanceM !== null && <Fact name="Distance" value={distanceText(s.distanceM, s.unit)} />}
          {s.strain !== null && <Fact name="Strain" value={String(Math.round(s.strain * 10) / 10)} />}
          {s.averageHeartRate !== null && (
            <Fact
              name="Heart rate"
              value={`${s.averageHeartRate} bpm`}
              sub={s.maxHeartRate !== null && `up to ${s.maxHeartRate}`}
            />
          )}
          {s.energyKcal !== null && <Fact name="Energy" value={`${whole(s.energyKcal)} kcal`} />}
        </div>
        {sum > 0 && (
          <div>
            <div className="wk-zones" aria-hidden>
              {zones.map((z, i) => z > 0 && <i key={i} className={`z${i}`} style={{ flexGrow: z / sum }} />)}
            </div>
            <div className="row wrap fit-legend">
              {zones.map(
                (z, i) =>
                  z > 0 && (
                    <span key={i} className="meta">
                      <i className={`z${i}`} />
                      {ZONES[i]} {z < 60 ? `${z} s` : `${Math.round(z / 60)} min`}
                    </span>
                  ),
              )}
            </div>
          </div>
        )}
      </section>
      {s.exercises.length > 0 && (
        <section className="card wk-sets" aria-label="Exercises">
          <div className="wk-row head">
            <span>Exercise</span>
            <span>{weighed ? `Sets, in ${s.unit} × reps` : 'Sets'}</span>
            <span>Total</span>
            <span>Best set last time</span>
          </div>
          {s.exercises.map((e, i) => (
            <div key={i} className="wk-row">
              <span>
                <Link className="title" to={link(`workouts/x-${e.id}`)}>
                  {e.name}
                </Link>
                <span className="meta">
                  {[muscleName(e.muscle), e.superset !== null && 'superset'].filter(Boolean).join(', ')}
                </span>
                {e.notes && <span className="meta wk-notes">{e.notes}</span>}
              </span>
              <Sets measure={e.measure} sets={e.sets} best={e.best} unit={s.unit} />
              <span className="wk-num">{totalText(e.sets, e.lifted, s.unit)}</span>
              <span className="meta wk-last">
                {e.lastTime && (
                  <>
                    <span className="only-narrow">Last time </span>
                    {setText(e.measure, e.lastTime.set, s.unit, true)}
                  </>
                )}
              </span>
            </div>
          ))}
        </section>
      )}
      <p className="meta">
        {s.sources.length > 1
          ? 'Exercises and sets from Hevy. Heart rate, strain and energy from Whoop.'
          : `From ${SOURCE[s.sources[0]!]}.`}
      </p>
    </>
  );
}

function Exercises({ memberId, id, link, connects }: View) {
  const [q, setQ] = useState(''),
    wide = useWide(),
    { today } = useMe(),
    { data, error } = useAction('health.list_exercises', { memberId }, wide || !id);
  if (!data && (wide || !id)) return error ? <Problem error={error} /> : <Loading />;
  const all = data?.exercises ?? [];
  if (!all.length && !id)
    return (
      <Nothing connects={connects} title="No exercises yet">
        Connect Hevy above, and every exercise you do shows here, with how it goes over time.
      </Nothing>
    );
  const words = q.toLowerCase().split(/\s+/),
    list = all.filter((x) => words.every((w) => `${x.name} ${muscleName(x.muscle)}`.toLowerCase().includes(w))),
    // The one done most is the one to look at first.
    shown = id ?? (wide ? all.reduce((a, b) => (b.workouts > a.workouts ? b : a)).id : undefined),
    muscles = [...Map.groupBy(list, (x) => muscleName(x.muscle))].sort(([a], [b]) => a.localeCompare(b));
  return (
    <Side
      open={id !== undefined}
      list={
        <section className="card wk-list" aria-label="Exercises">
          <div className="wk-filter">
            <SearchBox label="Find an exercise" value={q} onChange={setQ} />
          </div>
          {!list.length && <p className="muted wk-none">No exercise matches that.</p>}
          {muscles.map(([m, rows]) => (
            <div key={m}>
              <h3 className="wk-month">{m}</h3>
              <div className="list flush">
                {rows.map((x) => (
                  <Link
                    key={x.id}
                    className="item"
                    to={link(`workouts/x-${x.id}`)}
                    aria-current={x.id === shown ? 'page' : undefined}
                  >
                    <span className="grow">
                      <span className="title">{x.name}</span>
                      <span className="meta">
                        {plural(x.workouts, 'workout')}, last {shortDate(x.lastOn, today)}
                      </span>
                    </span>
                    {x.last && <span className="wk-num">{setText(x.measure, x.last, data!.unit, true)}</span>}
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </section>
      }
    >
      {shown && <OneExercise key={shown} memberId={memberId} id={shown} link={link} />}
    </Side>
  );
}
const TIMES = 10;
function OneExercise({ memberId, id, link }: { memberId: string; id: string; link: LinkTo }) {
  const wide = useWide(),
    { today } = useMe(),
    { data: x, error } = useAction('health.get_exercise', { memberId, id }),
    [by, setBy] = useState<string>(),
    [limit, setLimit] = useState(TIMES);
  const back = !wide && <Back to={link('workouts/exercises')}>Exercises</Back>;
  if (!x)
    return (
      <>
        {back}
        {error ? <Problem error={error} /> : <Loading />}
      </>
    );
  const { unit } = x,
    figures = figuresOf(x.measure, unit),
    figure = figures.find((g) => g.id === by) ?? figures[0]!,
    points = x.times
      .flatMap((t) => {
        const value = figure.of(t);
        return value === null ? [] : [{ on: t.on, value }];
      })
      .reverse(),
    weighed = x.times.some((t) => t.sets.some((s) => s.weight && s.reps)),
    say = (s: WorkoutSet) => setText(x.measure, s, unit, true),
    one = x.measure === 'weight_reps' ? Math.max(...x.times.map((t) => t.oneRepMax ?? 0)) : 0;
  return (
    <>
      {back}
      <section className="card pad stack">
        <SectionHead title={x.name} sub={[x.muscle, ...x.otherMuscles].map(muscleName).join(', ')} />
        <div className="wk-figures">
          {x.best && <Fact name="Best set" value={say(x.best.set)} sub={fullDate(x.best.on)} />}
          {one > 0 && <Fact name="Estimated one-rep max" value={`${whole(one)} ${unit}`} />}
          {x.last && <Fact name="Last time" value={say(x.last.set)} sub={fullDate(x.last.on)} />}
          <Fact
            name="Workouts"
            value={String(new Set(x.times.map((t) => t.workoutId)).size)}
            sub={x.times.length > 0 && `since ${fullDate(x.times.at(-1)!.on)}`}
          />
        </div>
      </section>
      {points.length > 1 && (
        <section className="card pad stack">
          {figures.length > 1 && (
            <Segmented
              label="Show"
              value={figure.id}
              onChange={setBy}
              options={figures.map((g) => [g.id, g.name] as const)}
            />
          )}
          <ChartFigure
            title={figure.title}
            summary={`${figure.text(points[0]!.value)} on ${fullDate(points[0]!.on)}, ${figure.text(points.at(-1)!.value)} on ${fullDate(points.at(-1)!.on)}.`}
            table={{
              head: ['Day', figure.name],
              rows: points.toReversed().map((p) => [fullDate(p.on), figure.text(p.value)]),
            }}
          >
            <Line points={points} figure={figure} />
          </ChartFigure>
        </section>
      )}
      <section className="card wk-sets history" aria-label="Every time">
        <div className="wk-row head">
          <span>Day</span>
          <span>{weighed ? `Sets, in ${unit} × reps` : 'Sets'}</span>
          <span>Total</span>
        </div>
        {x.times.slice(0, limit).map((t, i) => (
          <div key={i} className="wk-row">
            <span>
              <Link className="title" to={link(`workouts/${t.workoutId}`)}>
                {day(t.on, today)}
              </Link>
              <span className="meta">{t.workout}</span>
            </span>
            <Sets measure={x.measure} sets={t.sets} best={t.best} unit={unit} />
            <span className="wk-num">{totalText(t.sets, t.lifted, unit)}</span>
          </div>
        ))}
        {x.times.length > limit && (
          <div className="wk-none">
            <ShowMore more={() => setLimit((n) => n + 20)} />
          </div>
        )}
      </section>
    </>
  );
}
function Line({ points, figure }: { points: { on: string; value: number }[]; figure: Figure }) {
  const c = useChartColors(),
    wide = useWide(),
    ys = points.map((p) => p.value),
    lo = Math.min(...ys),
    hi = Math.max(...ys),
    pad = (hi - lo || Math.abs(hi) || 1) * 0.15;
  return (
    <ResponsiveLine
      data={[{ id: 'value', data: points.map((p) => ({ x: p.on, y: p.value })) }]}
      theme={c.nivo}
      colors={[c.accent]}
      margin={{ top: 8, right: 14, bottom: 24, left: 64 }}
      xScale={{ type: 'time', format: '%Y-%m-%d', useUTC: true }}
      yScale={{ type: 'linear', min: Math.max(0, lo - pad), max: hi + pad }}
      axisBottom={{
        format: (d: Date) => tickLabel(fromUtc(d), daysBetween(points[0]!.on, points.at(-1)!.on) > 200),
        tickValues: dayTicks(points[0]!.on, points.at(-1)!.on, wide ? 5 : 3).map((on) => new Date(on)),
        tickSize: 0,
        tickPadding: 8,
      }}
      axisLeft={{ format: (v: number) => figure.text(v), tickValues: 4, tickSize: 0, tickPadding: 8 }}
      gridYValues={4}
      enableGridX={false}
      animate={false}
      pointSize={points.length > 60 ? 0 : 6}
      lineWidth={2}
      useMesh
      tooltip={({ point }) => (
        <div className="chart-tip">
          <strong>{figure.text(Number(point.data.y))}</strong>
          <span>{fullDate(fromUtc(new Date(point.data.x)))}</span>
        </div>
      )}
    />
  );
}

function Trends({ memberId, link, connects }: View) {
  const { data, error } = useAction('health.workout_trends', { memberId });
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  if (!data.total)
    return (
      <Nothing connects={connects} title="No workouts yet">
        Connect Hevy above. Once there are some workouts, the weeks are added up here.
      </Nothing>
    );
  const { weeks, unit, muscles, bests } = data,
    week = (on: string) => `Week of ${fullDate(on)}`,
    done = weeks.map((w) => ({ on: w.on, parts: [w.lifting, w.cardio] })),
    weight = weeks.map((w) => ({ on: w.on, parts: [w.lifted] })),
    now = weeks.at(-1)!,
    most = muscles[0]?.sets ?? 1;
  return (
    <>
      <p className="meta">The last {weeks.length} weeks</p>
      <div className="fit-grid">
        <ChartCard
          title="Workouts a week"
          value={`${now.lifting + now.cardio} this week`}
          summary="Lifting and cardio each week"
          table={{
            head: ['Week of', 'Lifting', 'Cardio'],
            rows: weeks.toReversed().map((w) => [fullDate(w.on), String(w.lifting), String(w.cardio)]),
          }}
        >
          <Bars
            rows={done}
            tones={['accent', 'light']}
            steps={[1, 2, 5]}
            axis={(v) => String(v)}
            day={week}
            tip={(r) => [`${r.parts[0]} lifting`, `${r.parts[1]} cardio`]}
          />
          <div className="row wrap fit-legend">
            <span className="meta">
              <i className="tone-accent" />
              Lifting
            </span>
            <span className="meta">
              <i className="tone-light" />
              Cardio
            </span>
          </div>
        </ChartCard>
        {weeks.some((w) => w.lifted > 0) && (
          <ChartCard
            title="Weight lifted a week"
            value={`${whole(now.lifted)} ${unit} this week`}
            summary="Weight times reps, every set but the warm-ups"
            table={{
              head: ['Week of', `Lifted, ${unit}`],
              rows: weeks.toReversed().map((w) => [fullDate(w.on), whole(w.lifted)]),
            }}
          >
            <Bars
              rows={weight}
              tones={['accent']}
              steps={[500, 1000, 2500, 5000, 10_000, 20_000, 50_000]}
              axis={(v) => v.toLocaleString()}
              day={week}
              tip={(r) => [`${whole(r.parts[0]!)} ${unit}`]}
            />
          </ChartCard>
        )}
      </div>
      {muscles.length + bests.length > 0 && (
        <div className="fit-grid">
          {muscles.length > 0 && (
            <section className="card pad stack">
              <SectionHead title="Sets by muscle" sub="Last 4 weeks, by each exercise’s main muscle" />
              <div className="wk-muscles">
                {muscles.map(({ muscle, sets }) => (
                  <div key={muscle}>
                    <span>{muscleName(muscle)}</span>
                    <span className="bar">
                      <i style={{ width: `${(sets / most) * 100}%` }} />
                    </span>
                    <span className="wk-num">{sets}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
          {bests.length > 0 && (
            <section className="card stack">
              <div className="pad-x wk-top">
                <SectionHead title="Personal bests" sub="Newest first" />
              </div>
              <div className="list flush">
                {bests.map((b) => (
                  <Link key={b.exerciseId + b.on} className="item" to={link(`workouts/x-${b.exerciseId}`)}>
                    <Tile icon={Trophy} tint="amber" />
                    <span className="grow">
                      <span className="title">{b.name}</span>
                      <span className="meta">{fullDate(b.on)}</span>
                    </span>
                    <span className="wk-num strong">{setText(b.measure, b.set, unit, true)}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </>
  );
}

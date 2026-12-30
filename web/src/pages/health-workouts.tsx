// PROTOTYPE: the Workouts tab on made-up data, for the mock-up only.
import { addDays, daysBetween, fromUtc } from '@lp/shared';
import { ResponsiveLine } from '@nivo/line';
import { Activity, Dumbbell, Trophy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ChartCard, ChartFigure, useChartColors } from '../charts.tsx';
import { fullDate, longDay, plural } from '../lib/format.ts';
import { dayTicks, number, tickLabel, valueOf } from '../lib/health.ts';
import { useWide } from '../lib/layout.ts';
import { Back, Badge, GearButton, SearchBox, SectionHead, Segmented, Tile } from '../ui.tsx';
import { Bars } from './health-fitness.tsx';
import { EXERCISES, SESSIONS, TODAY, lifted, oneRep, top, type Session, type SetOf } from './health-workouts.data.ts';

type LinkTo = (t: string) => string;
const whole = (n: number) => Math.round(n).toLocaleString();
const setText = (s: SetOf) => (s.lb === null ? `${s.reps}` : `${s.lb} × ${s.reps}`);
const setSaid = (s: SetOf) => (s.lb === null ? plural(s.reps, 'rep') : `${s.lb} lb × ${s.reps}`);
const day = (on: string) => longDay(on).replace(/^(\w{3})\w*/, '$1');
const total = (s: Session) => s.exercises.reduce((n, e) => n + lifted(e.sets), 0);
const setsOf = (s: Session) => s.exercises.reduce((n, e) => n + e.sets.length, 0);

export function WorkoutsTab({ id, link }: { id: string | undefined; link: LinkTo }) {
  const navigate = useNavigate(),
    view = id === 'trends' ? 'trends' : id === 'exercises' || id?.startsWith('x-') ? 'exercises' : 'sessions',
    open = id !== undefined && id !== 'exercises' && id !== 'trends',
    wide = useWide();
  return (
    <div className="stack lg workouts">
      {(wide || !open) && (
        <div className="row between">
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
          <GearButton label="Hevy settings" onClick={() => undefined} />
        </div>
      )}
      {view === 'sessions' && <Sessions id={open ? id : undefined} link={link} />}
      {view === 'exercises' && <Exercises id={open ? id : undefined} link={link} />}
      {view === 'trends' && <Trends link={link} />}
    </div>
  );
}
const Side = ({ list, children, open }: { list: ReactNode; children: ReactNode; open: boolean }) => {
  const wide = useWide();
  return (
    <div className="wk-side">
      {(wide || !open) && list}
      {(wide || open) && <div className="stack">{children}</div>}
    </div>
  );
};

function Sessions({ id, link }: { id: string | undefined; link: LinkTo }) {
  const [kind, setKind] = useState<'all' | 'lifting' | 'cardio'>('all'),
    list = SESSIONS.filter((s) => kind === 'all' || s.lifting === (kind === 'lifting')).slice(0, 16),
    shown = SESSIONS.find((s) => s.id === id) ?? list.find((s) => s.lifting)!,
    months = Map.groupBy(list, (s) => s.on.slice(0, 7));
  return (
    <Side
      open={id !== undefined}
      list={
        <section className="card wk-list">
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
          {[...months].map(([m, rows]) => (
            <div key={m}>
              <h3 className="wk-month">{fullDate(`${m}-01`).replace(/ \d+,/, '')}</h3>
              <div className="list flush">
                {rows.map((s) => (
                  <Link
                    key={s.id}
                    className="item"
                    to={link(`workouts/${s.id}`)}
                    aria-current={s === shown ? 'page' : undefined}
                  >
                    <Tile icon={s.lifting ? Dumbbell : Activity} tint={s.lifting ? 'plum' : 'coral'} />
                    <span className="grow">
                      <span className="title">{s.title}</span>
                      <span className="meta">
                        {[day(s.on), `${s.minutes} min`, s.lifting && plural(setsOf(s), 'set')]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    {s.exercises.some((e) => e.best !== null) && (
                      <Trophy className="wk-best" aria-label="A personal best" />
                    )}
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </section>
      }
    >
      <OneSession s={shown} link={link} />
    </Side>
  );
}

const Figure = ({ name, value, sub }: { name: string; value: string; sub?: string }) => (
  <div>
    <span className="meta">{name}</span>
    <strong>{value}</strong>
    {sub && <span className="meta">{sub}</span>}
  </div>
);
const ZONES = ['Rest', 'Zone 1', 'Zone 2', 'Zone 3', 'Zone 4', 'Zone 5'];
function OneSession({ s, link }: { s: Session; link: LinkTo }) {
  const wide = useWide(),
    bests = s.exercises.filter((e) => e.best !== null).length,
    sum = s.zones?.reduce((a, b) => a + b, 0) ?? 0;
  return (
    <>
      {!wide && <Back to={link('workouts')}>Workouts</Back>}
      <section className="card pad stack">
        <SectionHead
          title={s.title}
          sub={`${longDay(s.on)}, 7:05 to ${7 + Math.floor((5 + s.minutes) / 60)}:${String((5 + s.minutes) % 60).padStart(2, '0')} am`}
        >
          {bests > 0 && (
            <Badge tint="amber" icon={Trophy}>
              {plural(bests, 'personal best', 'personal bests')}
            </Badge>
          )}
        </SectionHead>
        <div className="wk-figures">
          <Figure name="Time" value={`${s.minutes} min`} />
          {s.lifting && <Figure name="Sets" value={String(setsOf(s))} />}
          {s.lifting && <Figure name="Weight lifted" value={`${whole(total(s))} lb`} />}
          <Figure name="Strain" value={String(s.strain)} />
          <Figure name="Heart rate" value={`${s.hr} bpm`} sub={`up to ${s.max}`} />
          <Figure name="Energy" value={`${s.kcal} kcal`} />
        </div>
        <div>
          <div className="wk-zones" aria-hidden>
            {s.zones!.map((z, i) => z > 0 && <i key={i} className={`z${i}`} style={{ flexGrow: z / sum }} />)}
          </div>
          <div className="row wrap fit-legend">
            {s.zones!.map(
              (z, i) =>
                z > 0 && (
                  <span key={i} className="meta">
                    <i className={`z${i}`} />
                    {ZONES[i]} {z} min
                  </span>
                ),
            )}
          </div>
        </div>
      </section>
      {s.lifting && (
        <section className="card wk-sets">
          <div className="wk-row head">
            <span>Exercise</span>
            <span>Sets, in lb × reps</span>
            <span>Lifted</span>
            <span>Best set last time</span>
          </div>
          {s.exercises.map((e) => {
            const x = EXERCISES.find((y) => y.name === e.name)!;
            return (
              <div key={e.name} className="wk-row">
                <span>
                  <Link className="title" to={link(`workouts/${x.id}`)}>
                    {e.name}
                  </Link>
                  <span className="meta">{e.muscle}</span>
                </span>
                <span className="wk-chips">
                  {e.sets.map((t, i) => (
                    <span key={i} className={i === e.best ? 'best' : ''}>
                      {setText(t)}
                      {i === e.best && <Trophy aria-label="Personal best" />}
                    </span>
                  ))}
                </span>
                <span className="wk-num">{lifted(e.sets) ? `${whole(lifted(e.sets))} lb` : 'Body weight'}</span>
                <span className="meta wk-last">
                  {e.last && (
                    <>
                      <span className="only-narrow">Last time </span>
                      {setSaid(e.last)}
                    </>
                  )}
                </span>
              </div>
            );
          })}
        </section>
      )}
      <p className="meta">{s.lifting ? 'Sets from Hevy. Heart rate, strain and energy from Whoop.' : 'From Whoop.'}</p>
    </>
  );
}

const MEASURES = [
  ['one', 'One-rep max'],
  ['top', 'Heaviest'],
  ['vol', 'Lifted'],
] as const;
function Exercises({ id, link }: { id: string | undefined; link: LinkTo }) {
  const [q, setQ] = useState(''),
    shown = EXERCISES.find((x) => x.id === id) ?? EXERCISES.find((x) => x.name.startsWith('Bench'))!,
    list = EXERCISES.filter((x) => x.name.toLowerCase().includes(q.toLowerCase())),
    muscles = Map.groupBy(list, (x) => x.muscle);
  return (
    <Side
      open={id !== undefined}
      list={
        <section className="card wk-list">
          <div className="wk-filter">
            <SearchBox label="Find an exercise" value={q} onChange={setQ} />
          </div>
          {[...muscles].map(([m, rows]) => (
            <div key={m}>
              <h3 className="wk-month">{m}</h3>
              <div className="list flush">
                {rows.map((x) => (
                  <Link
                    key={x.id}
                    className="item"
                    to={link(`workouts/${x.id}`)}
                    aria-current={x === shown ? 'page' : undefined}
                  >
                    <span className="grow">
                      <span className="title">{x.name}</span>
                      <span className="meta">
                        {plural(x.days.length, 'workout')}, last {day(x.days[0]!.s.on).replace(/^\w+, /, '')}
                      </span>
                    </span>
                    <span className="wk-num">{setSaid(top(x.days[0]!.e.sets))}</span>
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </section>
      }
    >
      <OneExercise key={shown.id} x={shown} link={link} />
    </Side>
  );
}
function OneExercise({ x, link }: { x: (typeof EXERCISES)[number]; link: LinkTo }) {
  const wide = useWide(),
    [by, setBy] = useState<(typeof MEASURES)[number][0]>('one'),
    body = x.best.e.sets[0]!.lb === null,
    of = (sets: SetOf[]) =>
      body
        ? Math.max(...sets.map((s) => s.reps))
        : by === 'one'
          ? Math.round(oneRep(top(sets)))
          : by === 'top'
            ? Math.max(...sets.map((s) => s.lb!))
            : lifted(sets),
    points = x.days.map((d) => ({ on: d.s.on, value: of(d.e.sets) })).reverse(),
    best = top(x.best.e.sets),
    unit = body ? 'reps' : 'lb';
  return (
    <>
      {!wide && <Back to={link('workouts/exercises')}>Exercises</Back>}
      <section className="card pad stack">
        <SectionHead title={x.name} sub={x.muscle} />
        <div className="wk-figures">
          <Figure name="Best set" value={setSaid(best)} sub={fullDate(x.best.s.on)} />
          {!body && <Figure name="Estimated one-rep max" value={`${whole(oneRep(best))} lb`} />}
          <Figure name="Last time" value={setSaid(top(x.days[0]!.e.sets))} sub={fullDate(x.days[0]!.s.on)} />
          <Figure name="Workouts" value={String(x.days.length)} sub="in the last year" />
        </div>
      </section>
      <section className="card pad stack">
        {!body && <Segmented label="Show" value={by} onChange={setBy} options={MEASURES} />}
        <ChartFigure
          title={
            body
              ? 'Most reps in a set'
              : { one: 'Estimated one-rep max', top: 'Heaviest set', vol: 'Weight lifted each time' }[by]
          }
          summary={`${whole(points[0]!.value)} ${unit} in ${fullDate(points[0]!.on).replace(/ \d+,/, '')}, ${whole(points.at(-1)!.value)} ${unit} now.`}
          table={{ head: ['Day', unit], rows: points.toReversed().map((p) => [fullDate(p.on), whole(p.value)]) }}
        >
          <Line points={points} unit={unit} />
        </ChartFigure>
      </section>
      <section className="card wk-sets history">
        <div className="wk-row head">
          <span>Day</span>
          <span>{body ? 'Sets, in reps' : 'Sets, in lb × reps'}</span>
          <span>{body ? 'Total' : 'Lifted'}</span>
        </div>
        {x.days.slice(0, 8).map(({ s, e }) => (
          <div key={s.id} className="wk-row">
            <span>
              <Link className="title" to={link(`workouts/${s.id}`)}>
                {day(s.on)}
              </Link>
              <span className="meta">{s.title}</span>
            </span>
            <span className="wk-chips">
              {e.sets.map((t, i) => (
                <span key={i} className={i === e.best ? 'best' : ''}>
                  {setText(t)}
                  {i === e.best && <Trophy aria-label="Personal best" />}
                </span>
              ))}
            </span>
            <span className="wk-num">
              {body ? `${e.sets.reduce((n, t) => n + t.reps, 0)} reps` : `${whole(lifted(e.sets))} lb`}
            </span>
          </div>
        ))}
      </section>
    </>
  );
}
function Line({ points, unit }: { points: { on: string; value: number }[]; unit: string }) {
  const c = useChartColors(),
    ys = points.map((p) => p.value),
    lo = Math.min(...ys),
    hi = Math.max(...ys),
    pad = (hi - lo || 1) * 0.15;
  return (
    <div style={{ height: '100%' }}>
      <ResponsiveLine
        data={[{ id: 'v', data: points.map((p) => ({ x: p.on, y: p.value })) }]}
        theme={c.nivo}
        colors={[c.accent]}
        margin={{ top: 8, right: 14, bottom: 24, left: 52 }}
        xScale={{ type: 'time', format: '%Y-%m-%d', useUTC: true }}
        yScale={{ type: 'linear', min: lo - pad, max: hi + pad }}
        axisBottom={{
          format: (d: Date) => tickLabel(fromUtc(d), true),
          tickValues: dayTicks(points[0]!.on, points.at(-1)!.on, innerWidth < 760 ? 3 : 5).map((on) => new Date(on)),
          tickSize: 0,
          tickPadding: 8,
        }}
        axisLeft={{ format: (v: number) => v.toLocaleString(), tickValues: 4, tickSize: 0, tickPadding: 8 }}
        gridYValues={4}
        enableGridX={false}
        animate={false}
        pointSize={6}
        lineWidth={2}
        useMesh
        tooltip={({ point }) => (
          <div className="chart-tip">
            <strong>
              {whole(Number(point.data.y))} {unit}
            </strong>
            <span>{fullDate(fromUtc(new Date(point.data.x)))}</span>
          </div>
        )}
      />
    </div>
  );
}

function Trends({ link }: { link: LinkTo }) {
  const monday = addDays(TODAY, -((new Date(TODAY).getUTCDay() + 6) % 7)),
    weeks = Array.from({ length: 13 }, (_, i) => addDays(monday, (i - 12) * 7)),
    within = (w: string) => SESSIONS.filter((s) => s.on >= w && s.on < addDays(w, 7)),
    week = (on: string) => `Week of ${fullDate(on)}`,
    recent = SESSIONS.filter((s) => daysBetween(s.on, TODAY) <= 28),
    count = new Map<string, number>();
  for (const e of recent.flatMap((s) => s.exercises)) count.set(e.muscle, (count.get(e.muscle) ?? 0) + e.sets.length);
  const muscles = [...count].sort((a, b) => b[1] - a[1]),
    most = muscles[0]![1],
    done = weeks.map((on) => ({
      on,
      parts: [within(on).filter((s) => s.lifting).length, within(on).filter((s) => !s.lifting).length],
    })),
    weight = weeks.map((on) => ({ on, parts: [within(on).reduce((n, s) => n + total(s), 0)] })),
    bests = SESSIONS.flatMap((s) => s.exercises.filter((e) => e.best !== null).map((e) => ({ s, e }))).slice(0, 7);
  return (
    <>
      <p className="meta">The last 13 weeks</p>
      <div className="fit-grid">
        <ChartCard
          title="Workouts a week"
          value={`${done.at(-1)!.parts.reduce((a, b) => a + b, 0)} this week`}
          summary="Lifting and cardio each week"
          table={{ head: ['Week of', 'Lifting', 'Cardio'], rows: done.map((d) => [fullDate(d.on), ...d.parts]) }}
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
        <ChartCard
          title="Weight lifted a week"
          value={`${whole(weight.at(-1)!.parts[0]!)} lb this week`}
          summary="Pounds times reps, every set"
          table={{ head: ['Week of', 'lb'], rows: weight.map((d) => [fullDate(d.on), whole(d.parts[0]!)]) }}
        >
          <Bars
            rows={weight}
            tones={['accent']}
            steps={[5000, 10_000, 20_000]}
            axis={(v) => v.toLocaleString()}
            day={week}
            tip={(r) => [`${whole(r.parts[0]!)} lb`]}
          />
        </ChartCard>
      </div>
      <div className="fit-grid">
        <section className="card pad stack">
          <SectionHead title="Sets by muscle" sub="Last 4 weeks, counted by each exercise’s main muscle" />
          <div className="wk-muscles">
            {muscles.map(([m, n]) => (
              <div key={m}>
                <span>{m}</span>
                <span className="bar">
                  <i style={{ width: `${(n / most) * 100}%` }} />
                </span>
                <span className="wk-num">{number(n)}</span>
              </div>
            ))}
          </div>
        </section>
        <section className="card stack">
          <div className="pad-x wk-top">
            <SectionHead title="Personal bests" sub="Newest first" />
          </div>
          <div className="list flush">
            {bests.map(({ s, e }) => (
              <Link
                key={s.id + e.name}
                className="item"
                to={link(`workouts/${EXERCISES.find((x) => x.name === e.name)!.id}`)}
              >
                <Tile icon={Trophy} tint="amber" />
                <span className="grow">
                  <span className="title">{e.name}</span>
                  <span className="meta">{fullDate(s.on)}</span>
                </span>
                <span className="wk-num strong">{setSaid(e.sets[e.best!]!)}</span>
              </Link>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
void valueOf;

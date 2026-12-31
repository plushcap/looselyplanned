import type { ActionInput } from '@lp/server/api';
import { BIOMARKER_CATEGORIES, rangeText, sameUnit, type ResultStatus } from '@lp/shared';
import { FlaskConical, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAct, useAction, useActionPages, useMe } from '../lib/api.ts';
import { fullDate, plural } from '../lib/format.ts';
import { label } from '../lib/health.ts';
import { Empty, FormDialog, Loading, Problem, SearchBox, SectionHead, Segmented, ShowMore, Tile } from '../ui.tsx';
import { MarkerForm, StatusBadge, labText, testFields, valueText } from './health.tsx';

type Row = NonNullable<ReturnType<typeof useAction<'health.list_biomarkers'>>['data']>[number];
type Show = 'all' | 'out' | 'none';
interface Point {
  on: string;
  value: number;
  /** How it reads. For a bound such as "<0.2" that has more than the number, which then isn't compared with another. */
  text: string;
  bound: boolean;
  bad: boolean;
}
/** A marker's results that can be drawn on one scale, in its unit. */
const pointsOf = (m: Row): Point[] =>
  (m.history ?? []).flatMap((h) =>
    h.value === null
      ? []
      : [
          {
            on: h.on,
            value: h.value,
            text: valueText({ value: h.value, valueText: null, comparator: h.comparator, unit: null }),
            bound: h.comparator !== null && h.comparator !== 'eq',
            bad: h.status === 'out_of_range',
          },
        ],
  );
/** Whether the latest result is written in another unit than the marker's, which every chart is in. */
const otherUnit = (m: Row) => !!m.latest && !sameUnit(m.latest.unit || m.latest.canonicalUnit, m.canonicalUnit);
/** For a chart: the lab's range as printed when it is in the marker's unit, else the usual one. */
const labRange = (m: Row) => {
  const r = m.latest,
    printed = r && !otherUnit(m) ? r : null;
  return printed && (printed.refLow !== null || printed.refHigh !== null)
    ? { low: printed.refLow, high: printed.refHigh }
    : { low: m.conventionalLow, high: m.conventionalHigh };
};
/** Beside the latest result: a range in the unit the result is written in, or none. */
const rangeBeside = (m: Row): string => (m.latest && labText(m.latest)) || (otherUnit(m) ? '' : rangeText(labRange(m)));
const isOut = (m: Row) => m.latest?.status === 'out_of_range';

/** Blood, urine and other lab results: what is out of range, every marker with its range and history, and the draws. */
export function BloodWork({ memberId, can, link }: { memberId: string; can: boolean; link: (t: string) => string }) {
  const me = useMe(),
    act = useAct(),
    nav = useNavigate(),
    [show, setShow] = useState<Show>('all'),
    [q, setQ] = useState(''),
    [open, setOpen] = useState<'draw' | 'marker' | null>(null),
    // The whole catalogue once: searching and the choice of markers filter it here, with no request a keystroke.
    markers = useAction('health.list_biomarkers', { memberId, bloodWork: true }),
    draws = useActionPages('health.list_tests', { memberId, bloodWork: true }, (page) => page.length),
    tests = draws.pages?.flat();
  const error = markers.error ?? draws.error;
  if (!markers.data || !tests) return error ? <Problem error={error} /> : <Loading />;
  const measured = markers.data.filter((m) => m.latest),
    out = measured.filter(isOut),
    count = (s: ResultStatus) => measured.filter((m) => m.latest!.status === s).length,
    needle = q.trim().toLowerCase();
  const pool = show === 'all' ? measured : show === 'out' ? out : markers.data.filter((m) => !m.latest),
    shown = pool.filter(
      (m) => !needle || [m.name, m.key, m.shortCode ?? ''].some((v) => v.toLowerCase().includes(needle)),
    ),
    groups = Map.groupBy(shown, (m) => (m.domain === 'urine' ? 'urine' : m.category));
  return (
    <div className="stack lg">
      <div className="row between wrap">
        <div className="blood-sum">
          <Count n={out.length} name="out of range" tone="bad" />
          <Count n={count('in_range')} name="in range" tone="ok" />
          <Count n={count('optimal')} name="optimal" tone="good" />
          {tests[0] && <span className="meta">Latest draw {fullDate(tests[0].collectedOn)}</span>}
        </div>
        {can && (
          <button type="button" className="btn primary" onClick={() => setOpen('draw')}>
            <Plus aria-hidden />
            Add draw
          </button>
        )}
      </div>
      {out.length > 0 && (
        <section className="stack">
          <SectionHead title="Out of range" sub="Every result so far, against the lab’s range" />
          <div className="fit-grid">
            {out.map((m) => (
              <OutCard key={m.id} m={m} to={link(`blood/${m.key}`)} />
            ))}
          </div>
        </section>
      )}
      <section className="stack">
        <SectionHead
          title="All markers"
          sub="The dot is the latest result. The band is the lab’s range, with the optimal part stronger."
        >
          {me.access.health === 'all' && (
            <button type="button" className="btn" onClick={() => setOpen('marker')}>
              <Plus aria-hidden />
              Add marker
            </button>
          )}
        </SectionHead>
        <div className="row wrap blood-find">
          <SearchBox label="Find a marker" value={q} onChange={setQ} />
          <Segmented<Show>
            label="Which markers"
            value={show}
            options={[
              ['all', 'Measured'],
              ['out', 'Out of range'],
              ['none', 'Not measured'],
            ]}
            onChange={setShow}
          />
        </div>
        {!shown.length && (
          <p className="muted">
            {needle
              ? 'No markers match.'
              : show === 'out'
                ? 'Nothing out of range in the latest results.'
                : 'None yet.'}
          </p>
        )}
        <div className="blood-groups">
          {[...groups].map(([cat, list]) => (
            <section key={cat} className="card clip">
              <div className="row between pad-x blood-head">
                <h3 className="card-title">{cat === 'urine' ? 'Urine' : label(BIOMARKER_CATEGORIES, cat)}</h3>
                <span className="meta">{plural(list.length, 'marker')}</span>
              </div>
              <div className="blood-rows">
                {list.map((m) => (
                  <Link key={m.id} to={link(`blood/${m.key}`)}>
                    <span>
                      <span className="title">{m.name}</span>
                      {m.latest && <span className="meta">{fullDate(m.latest.collectedOn)}</span>}
                    </span>
                    <span className="blood-num">
                      {m.latest && (
                        <>
                          {valueText({ ...m.latest, unit: null })} <span className="meta">{m.latest.unit}</span>
                        </>
                      )}
                    </span>
                    <RangeBar m={m} />
                    <Change m={m} />
                    <span className="blood-status">
                      {m.latest && <StatusBadge status={m.latest.status as ResultStatus} />}
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          ))}
        </div>
      </section>
      <section className="stack">
        <SectionHead title="Draws" sub="Each collection, with its results and reports" />
        {tests.length ? (
          <div className="card list">
            {tests.map((t) => (
              <Link key={t.id} className="item" to={link(`draws/${t.id}`)}>
                <Tile icon={FlaskConical} />
                <span className="grow">
                  <span className="title">{t.name ?? 'Lab draw'}</span>
                  <span className="meta">
                    {[
                      fullDate(t.collectedOn),
                      t.performingLab,
                      plural(t.results, 'result'),
                      t.documents && plural(t.documents, 'report'),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        ) : (
          <Empty icon={FlaskConical} title="No draws yet">
            Add one, or bring records over from Coralbase.
          </Empty>
        )}
        <ShowMore more={draws.more} />
      </section>
      {open === 'draw' && (
        <FormDialog
          title="Add a draw"
          submit="Add draw"
          onClose={() => setOpen(null)}
          fields={testFields()}
          onSubmit={async (v) => {
            const r = await act('health.save_test', { memberId, ...v } as ActionInput<'health.save_test'>);
            void nav(link(`draws/${r.id}`), { state: { fresh: true } });
          }}
        />
      )}
      {open === 'marker' && <MarkerForm onClose={() => setOpen(null)} />}
    </div>
  );
}
const Count = ({ n, name, tone }: { n: number; name: string; tone: string }) => (
  <span className={`blood-count is-${tone}`}>
    <i />
    <strong>{n}</strong> {name}
  </span>
);

function OutCard({ m, to }: { m: Row; to: string }) {
  const r = m.latest!,
    lab = rangeBeside(m),
    points = pointsOf(m);
  return (
    <Link className="card pad fit-chart blood-card" to={to}>
      <span className="row between">
        <h3>{m.name}</h3>
        <Change m={m} />
      </span>
      <span className="row blood-value">
        <span className="stat-value">{valueText({ ...r, unit: null })}</span>
        <span className="meta">
          {[r.unit, fullDate(r.collectedOn)].filter(Boolean).join(' · ')}
          <br />
          {lab && `Lab range ${lab}`}
        </span>
      </span>
      {points.length > 1 ? <History m={m} points={points} /> : <RangeBar m={m} ends />}
    </Link>
  );
}

/** What changed since the result before: only a figure, since whether up is good depends on the marker. */
function Change({ m }: { m: Row }) {
  const [before, last] = pointsOf(m).slice(-2),
    all = m.history ?? [];
  let text = '';
  if (all.length === 1) text = 'First result';
  // Only the two latest results, both numbers: an older pair would say something else.
  else if (before && last && !before.bound && !last.bound && all.slice(-2).every((h) => h.value !== null)) {
    const d = last.value - before.value,
      places = Math.max(...[before, last].map((x) => String(x.value).split('.')[1]?.length ?? 0));
    text =
      Math.abs(d) < 1e-9
        ? 'No change'
        : `${d > 0 ? 'Up' : 'Down'} ${Math.abs(d).toFixed(places)}${otherUnit(m) ? ` ${m.canonicalUnit}` : ''}`;
  }
  return <span className="meta blood-change">{text}</span>;
}

/** Where values sit, as a percentage of a scale that shows them and the lab's range with room on each side. */
function scaleOf(m: Row, values: number[]) {
  const r = labRange(m),
    known = [...values, r.low, r.high].filter((v): v is number => v !== null),
    least = Math.min(...known),
    most = Math.max(...known),
    span = (r.low !== null && r.high !== null ? r.high - r.low : most - least) || Math.abs(most) || 1,
    // With no lower limit the band runs to the left edge, and never below zero for what can't be.
    lo = r.low !== null ? least - span * 0.35 : Math.max(least < 0 ? -Infinity : 0, least - span * 0.5),
    hi = most + span * (r.high === null ? 0.6 : 0.35);
  return { r, lo, hi, at: (v: number) => ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * 100 };
}
function RangeBar({ m, ends }: { m: Row; ends?: boolean }) {
  const last = m.history?.at(-1),
    v = last?.value ?? null;
  if (v === null || !rangeText(labRange(m))) return <span className="range-none" />;
  const { r, at, lo, hi } = scaleOf(m, [v]),
    band = (a: number, b: number) => ({ insetInlineStart: `${at(a)}%`, insetInlineEnd: `${100 - at(b)}%` }),
    [low, high] = [r.low ?? lo, r.high ?? hi],
    // The part of the lab's range that is also the person's own.
    best = [Math.max(low, m.optimal.low ?? low), Math.min(high, m.optimal.high ?? high)] as const;
  return (
    <span className={`range${ends ? ' tall' : ''}`} aria-hidden>
      <i className="range-lab" style={band(low, high)} />
      {rangeText(m.optimal) && best[0] < best[1] && <i className="range-best" style={band(...best)} />}
      <b className={`is-${m.latest!.status}`} style={{ insetInlineStart: `${at(v)}%` }} />
      {ends && r.low !== null && <em style={{ insetInlineStart: `${at(r.low)}%` }}>{r.low}</em>}
      {ends && r.high !== null && <em style={{ insetInlineStart: `${at(r.high)}%` }}>{r.high}</em>}
    </span>
  );
}
/** Every result over time, over the same band. The marker's own page has them as a chart to read and a table. */
function History({ m, points }: { m: Row; points: Point[] }) {
  const r = labRange(m),
    values = points.map((p) => p.value),
    [least, most] = [Math.min(...values), Math.max(...values)],
    near = Math.max(most - least, Math.abs(most) * 0.25) * 1.5,
    // A limit far from every result stays off the chart, and the band runs to its edge: a wide range would flatten the line.
    known = [
      ...values,
      ...(r.low !== null && least - r.low <= near ? [r.low] : []),
      ...(r.high !== null && r.high - most <= near ? [r.high] : []),
    ],
    [from, to] = [Math.min(...known), Math.max(...known)],
    room = (to - from || Math.abs(to) || 1) * 0.35,
    [lo, hi] = [from - room, to + room],
    at = (v: number) => ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * 100,
    t = points.map((p) => Date.parse(p.on)),
    length = t.at(-1)! - t[0]!,
    x = (i: number) => 5 + (length ? (t[i]! - t[0]!) / length : i / (points.length - 1)) * 87,
    // Few enough to each have their number, or only the first and the last.
    labelled = (i: number) => points.length <= 5 || i === 0 || i === points.length - 1;
  return (
    <span className="hist" aria-hidden>
      {(r.low !== null || r.high !== null) && (
        <i className="range-lab" style={{ top: `${100 - at(r.high ?? hi)}%`, bottom: `${at(r.low ?? lo)}%` }} />
      )}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
        <polyline points={points.map((p, i) => `${x(i)},${100 - at(p.value)}`).join(' ')} />
      </svg>
      {points.map((p, i) => (
        <b
          key={i}
          className={p.bad ? 'is-out_of_range' : ''}
          title={`${p.text}${otherUnit(m) ? ` ${m.canonicalUnit}` : ''} on ${fullDate(p.on)}`}
          style={{ left: `${x(i)}%`, top: `${100 - at(p.value)}%` }}
        >
          {labelled(i) && <em>{p.text}</em>}
        </b>
      ))}
      <small>{fullDate(points[0]!.on)}</small>
      <small className="end">{fullDate(points.at(-1)!.on)}</small>
    </span>
  );
}

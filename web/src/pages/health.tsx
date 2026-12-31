import type { ActionInput, ActionOutput } from '@lp/server/api';
import {
  BIOMARKER_CATEGORIES,
  BIOMARKER_DOMAINS,
  CONDITION_STATUSES,
  COURSE_STATUSES,
  DIRECTIONS,
  HEALTH_DOCUMENT_TYPES,
  MEDICATION_KINDS,
  NOTE_STATUSES,
  NOTE_TYPES,
  PROVIDER_KINDS,
  RX_TYPES,
  SOURCE_TYPES,
  VISIT_KINDS,
  fromUtc,
  markerTab,
  rangeText,
  sameUnit,
  type ResultStatus,
  resultIn,
} from '@lp/shared';
import { ResponsiveLine } from '@nivo/line';
import {
  Activity,
  Eye,
  FileText,
  FlaskConical,
  Link2,
  MessageCircleQuestion,
  NotebookPen,
  Pencil,
  Pill,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { ChartFigure, useChartColors } from '../charts.tsx';
import { BodyTab } from './health-body.tsx';
import { BloodWork } from './health-blood.tsx';
import { Fitness, FitnessHistory } from './health-fitness.tsx';
import { WorkoutsTab } from './health-workouts.tsx';
import { Journal } from './health-journal.tsx';
import { Vaccines } from './health-vaccines.tsx';
import { Insurance } from './insurance.tsx';
import { CareTeam, Doctors, NextVisits, Reports, Visit, Visits } from './health-visits.tsx';
import { queryClient, send, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { type Choice } from '../lib/choices.ts';
import { fileSize, fullDate, plural } from '../lib/format.ts';
import { VISIBILITY, dayTicks, label, opts, tickLabel } from '../lib/health.ts';
import {
  Back,
  Badge,
  Confirm,
  Empty,
  Folder,
  FormDialog,
  Loading,
  Modal,
  PageHead,
  Problem,
  SectionHead,
  Segmented,
  Tile,
  toast,
  usePeople,
  type FieldSpec,
  type Tint,
  type Values,
} from '../ui.tsx';

export { VISIBILITY, label, opts };
type Result = ActionOutput<'health.get_test'>['results'][number];
type HealthPage = 'fitness' | 'healthcare';
/** The tab that one draw or weigh-in, which has an address of its own, is under. */
const UNDER: Record<string, string> = { draws: 'blood', 'weigh-in': 'body' };
const tabOf = (tab: string) => (Object.hasOwn(UNDER, tab) ? UNDER[tab]! : tab);
const pageOf = (tab: string): HealthPage => (FITNESS_TABS.some(([t]) => t === tabOf(tab)) ? 'fitness' : 'healthcare');
/** Where a tab of either page is: `workouts/<id>` is on Fitness, `visits/<id>` on Healthcare. */
const pagePath = (to: string) => {
  const page = pageOf(to.split('/')[0]!);
  // Each page opens on its first tab.
  return to && to !== FITNESS_TABS[0][0] ? `/${page}/${to}` : `/${page}`;
};
/** A Fitness or Healthcare page for one person. */
export const healthPath = (to: string, memberId: string) => `${pagePath(to)}?p=${memberId}`;
const STATUS: Record<ResultStatus, { name: string; tint: Tint }> = {
  optimal: { name: 'Optimal', tint: 'green' },
  in_range: { name: 'In range', tint: 'quiet' },
  out_of_range: { name: 'Out of range', tint: 'rose' },
  unknown: { name: 'No range', tint: 'quiet' },
};
const FITNESS_TABS = [
  ['activity', 'Activity'],
  ['workouts', 'Workouts'],
  ['body', 'Body'],
  ['journal', 'Journal'],
] as const;
const HEALTHCARE_TABS = [
  ['', 'Overview'],
  ['visits', 'Visits'],
  ['doctors', 'Doctors'],
  ['blood', 'Blood work'],
  ['medications', 'Medications'],
  ['vaccines', 'Vaccines'],
  ['eyes', 'Eyes'],
  ['insurance', 'Insurance'],
  ['documents', 'Documents'],
  ['notes', 'Notes'],
  ['reports', 'Reports'],
] as const;
export const f = (name: string, label: string, more: Partial<FieldSpec> = {}): FieldSpec => ({
  name,
  label,
  max: 200,
  ...more,
});
export const half = (name: string, label: string, more: Partial<FieldSpec> = {}) =>
  f(name, label, { half: true, ...more });
/** A decimal field: typed as text so a minus sign and decimals go in as written. */
export const decimal = (name: string, label: string) => half(name, label, { max: 20 });
/** What a course can be of. Vaccines are recorded on their own page. */
const TAKEN_KINDS = opts(MEDICATION_KINDS).filter(([k]) => k !== 'vaccine');
export const notVaccine = (m: { kind: string }) => m.kind !== 'vaccine';
const toNumber = (v: unknown): number | null => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s.replace(/^\+/, ''));
  if (!Number.isFinite(n)) throw new Error(`Enter a number, such as 1.25 or -0.75.`);
  return n;
};
export const numbers = (v: Values, names: string[]): Values => {
  const out = { ...v };
  for (const n of names) if (n in out) out[n] = toNumber(out[n]);
  return out;
};
/** A value as printed, with its bound: "<0.2 mg/dL". */
export const valueText = (r: {
  value: number | null;
  valueText: string | null;
  comparator: string | null;
  unit: string | null;
}) =>
  r.value === null
    ? (r.valueText ?? '')
    : `${{ lt: '<', lte: '≤', gt: '>', gte: '≥', eq: '' }[r.comparator ?? 'eq'] ?? ''}${r.value}${r.unit ? ` ${r.unit}` : ''}`;
/** The range a lab printed with a result, in the result's own unit. */
export const labText = (r: { refText: string | null; refLow: number | null; refHigh: number | null }) =>
  rangeText({ low: r.refLow, high: r.refHigh }) || (r.refText ?? '');
const healthFile = (id: string) => `/api/health-files/${id}?view`;

function usePerson(): [string, (id: string) => void, ActionOutput<'health.people'>] {
  const me = useMe(),
    [params, setParams] = useSearchParams(),
    people = useAction('health.people', {}).data ?? [];
  const id = params.get('p') ?? me.member.id;
  return [
    id,
    (p) =>
      setParams((x) => {
        x.set('p', p);
        return x;
      }),
    people,
  ];
}

/** Where the tabs that were renamed are now, for links kept from before. */
const MOVED: Record<string, string> = { daily: 'activity', fitness: 'activity', results: 'blood' };

/** Fitness or Healthcare. Without a page, what was one page, Health, whose links lead to the one each tab is on now. */
export default function Health({ page }: { page?: HealthPage }) {
  const { tab = page === 'fitness' ? 'activity' : '', id } = useParams(),
    { search } = useLocation(),
    me = useMe(),
    [memberId, setMember, people] = usePerson(),
    everyone = usePeople(),
    [params] = useSearchParams(),
    // With only their own health, the people listed are themselves and whoever gave them access.
    can =
      me.access.health === 'all' ||
      (me.access.health === 'own' && (memberId === me.member.id || people.some((p) => p.id === memberId)));
  const now = Object.hasOwn(MOVED, tab) ? MOVED[tab]! : tab;
  if (![...FITNESS_TABS, ...HEALTHCARE_TABS].some(([t]) => t === tabOf(now)))
    return <Navigate replace to={`/${page ?? 'healthcare'}${search}`} />;
  if (now !== tab || page !== pageOf(tab))
    return <Navigate replace to={pagePath(id ? `${now}/${encodeURIComponent(id)}` : now) + search} />;
  const fitness = page === 'fitness';
  // Named even when only what they show everyone is seen here, which doesn't put them among the people listed.
  const person = everyone.find((p) => p.id === memberId),
    other = person && memberId !== me.member.id,
    title = fitness ? 'Fitness' : 'Healthcare',
    tabs: readonly (readonly [string, string])[] = fitness ? FITNESS_TABS : HEALTHCARE_TABS;
  const link = (t: string) => `${pagePath(t)}${params.get('p') ? `?p=${params.get('p')}` : ''}`;
  return (
    <div className="stack lg health">
      <PageHead
        title={title}
        sub={other ? `${person.name}’s ${fitness ? 'fitness' : 'records'}` : fitness ? undefined : 'Your records'}
      >
        {people.length > 1 && (
          <Segmented
            label="Whose health"
            value={memberId}
            options={people.map((p) => [p.id, p.name] as const)}
            onChange={setMember}
          />
        )}
      </PageHead>
      <Folder
        label={title}
        className="stack lg"
        value={tabOf(tab)}
        tabs={tabs.map(([t, name]) => ({ id: t, name, to: link(t) }))}
      >
        {tab === '' && <Overview memberId={memberId} link={link} can={can} />}
        {tab === 'journal' && <Journal key={memberId} memberId={memberId} id={id} link={link} />}
        {tab === 'activity' &&
          (id ? (
            <Marker memberId={memberId} id={id} can={can} tab={tab} />
          ) : (
            <Fitness memberId={memberId} link={link} />
          ))}
        {tab === 'body' &&
          (id && id !== 'weigh-ins' ? (
            <Marker memberId={memberId} id={id} can={can} tab={tab} />
          ) : (
            <BodyTab key={memberId} memberId={memberId} id={id} link={link} />
          ))}
        {tab === 'workouts' && <WorkoutsTab key={memberId} memberId={memberId} id={id} link={link} />}
        {tab === 'blood' &&
          (id ? (
            <Marker memberId={memberId} id={id} can={can} tab={tab} />
          ) : (
            <BloodWork memberId={memberId} can={can} link={link} />
          ))}
        {tabOf(tab) !== tab && id && <Draw key={id} id={id} can={can} tab={tab} />}
        {tab === 'medications' && <Medications memberId={memberId} can={can} />}
        {tab === 'vaccines' && <Vaccines memberId={memberId} can={can} link={link} />}
        {tab === 'eyes' && <Eyes memberId={memberId} can={can} />}
        {tab === 'notes' && <Notes memberId={memberId} can={can} />}
        {tab === 'documents' && <Documents memberId={memberId} can={can} />}
        {tab === 'visits' && (id ? <Visit id={id} can={can} /> : <Visits memberId={memberId} can={can} link={link} />)}
        {tab === 'doctors' && <Doctors memberId={memberId} can={can} />}
        {tab === 'insurance' && <Insurance memberId={memberId} can={can} />}
        {tab === 'reports' && <Reports memberId={memberId} report={id} link={link} />}
      </Folder>
    </div>
  );
}

// ── Overview ──────────────────────────────────────────────────────────────────────────

function Overview({ memberId, link, can }: { memberId: string; link: (t: string) => string; can: boolean }) {
  const { data: s, error } = useAction('health.summary', { memberId });
  if (!s) return error ? <Problem error={error} /> : <Loading />;
  return (
    <div className="stack lg">
      <div className="cards health-stats">
        <Stat label="Markers measured" value={s.markers} />
        <Stat label="Optimal" value={s.counts.optimal} tint="green" />
        <Stat label="In range" value={s.counts.inRange} />
        <Stat label="Out of range" value={s.counts.outOfRange} tint="rose" />
      </div>
      <div className="split even">
        <NextVisits memberId={memberId} link={link} />
        <CareTeam memberId={memberId} can={can} link={link} />
        <section className="card stack">
          <div className="pad-x">
            <SectionHead title="Out of range" sub="Each marker’s latest result" />
          </div>
          {s.outOfRange.length ? (
            <div className="list flush">
              {s.outOfRange.map((r) => (
                <Link key={r.id} className="item" to={link(`blood/${r.biomarkerKey}`)}>
                  <Tile icon={Activity} tint="rose" />
                  <span className="grow">
                    <span className="title">{r.biomarkerName}</span>
                    <span className="meta">
                      {valueText(r)} · {fullDate(r.collectedOn)}
                    </span>
                  </span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="muted pad-x">Nothing out of range in the latest results.</p>
          )}
        </section>
        <section className="card stack">
          <div className="pad-x">
            <SectionHead title="Taking now" />
          </div>
          {s.courses.length ? (
            <div className="list flush">
              {s.courses.map((c) => (
                <div key={c.id}>
                  <Tile icon={Pill} tint="plum" />
                  <span className="grow">
                    <span className="title">{c.medication}</span>
                    <span className="meta">
                      {[doseText(c), c.isAsNeeded && 'As needed', `Since ${fullDate(c.startedOn)}`]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted pad-x">Nothing recorded.</p>
          )}
        </section>
        <section className="card stack">
          <div className="pad-x">
            <SectionHead title="Questions for the doctor" sub="Open questions, for the next visit" />
          </div>
          {s.questions.length ? (
            <div className="list flush">
              {s.questions.map((q) => (
                <div key={q.id}>
                  <Tile icon={MessageCircleQuestion} tint="amber" />
                  <span className="grow">
                    <span className="title">{q.title ?? q.body}</span>
                    <span className="meta">{fullDate(q.notedOn)}</span>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted pad-x">No open questions.</p>
          )}
        </section>
        <section className="card stack">
          <div className="pad-x">
            <SectionHead title="Recent draws" />
          </div>
          {s.recentTests.length ? (
            <div className="list flush">
              {s.recentTests.map((t) => (
                <Link key={t.id} className="item" to={link(`draws/${t.id}`)}>
                  <Tile icon={FlaskConical} />
                  <span className="grow">
                    <span className="title">{t.name ?? 'Lab draw'}</span>
                    <span className="meta">{fullDate(t.collectedOn)}</span>
                  </span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="muted pad-x">No draws yet.</p>
          )}
        </section>
      </div>
      {(s.conditions.length > 0 || s.vision) && (
        <section className="card pad stack">
          <SectionHead title="Also on file" />
          <dl className="facts-grid">
            {s.conditions.map((c) => (
              <div key={c.id}>
                <dt>{label(CONDITION_STATUSES, c.status)}</dt>
                <dd>{c.name}</dd>
              </div>
            ))}
            {s.vision && (
              <div>
                <dt>Eye exam</dt>
                <dd>
                  {fullDate(s.vision.examinedOn)}
                  {s.vision.expiresOn && `, prescription good until ${fullDate(s.vision.expiresOn)}`}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}
    </div>
  );
}
const Stat = ({ label, value, tint }: { label: string; value: number; tint?: Tint }) => (
  <div className={`card pad stat ${tint ? `t-${tint}` : ''}`}>
    <span className="meta">{label}</span>
    <span className="stat-value">{value}</span>
  </div>
);
export const doseText = (c: {
  doseAmount: number | null;
  doseUnit: string | null;
  dailyDose: number | null;
  frequency?: string | null;
}) =>
  [
    c.dailyDose !== null
      ? `${c.dailyDose} ${c.doseUnit ?? ''} a day`.trim()
      : c.doseAmount !== null
        ? `${c.doseAmount} ${c.doseUnit ?? ''}`
        : null,
    c.frequency,
  ]
    .filter(Boolean)
    .join(', ');

// ── Results ───────────────────────────────────────────────────────────────────────────

export const StatusBadge = ({ status }: { status: ResultStatus }) => (
  <Badge tint={STATUS[status].tint}>{STATUS[status].name}</Badge>
);

export function useProviders(): Choice[] {
  const p = useAction('health.list_providers', {}).data ?? [];
  return p.map((x) => ({ id: x.id, name: x.name, meta: label(PROVIDER_KINDS, x.kind) }));
}
/** What a prescription can be for. Vaccines are on their own page. */
export const medicationChoices = (all: { id: string; name: string; kind: string }[]): Choice[] =>
  all.filter(notVaccine).map((m) => ({ id: m.id, name: m.name, meta: label(MEDICATION_KINDS, m.kind) }));
export function testFields(): FieldSpec[] {
  return [
    half('collectedOn', 'Collected', { type: 'date', required: true }),
    half('collectedTime', 'Time', { type: 'time' }),
    f('name', 'What it was', { placeholder: 'Annual panel' }),
    half('sourceType', 'Source', { type: 'select', options: opts(SOURCE_TYPES) }),
    half('accessionNumber', 'Accession number', { max: 80 }),
    half('fasting', 'Fasting', { type: 'check' }),
    f('notes', 'Notes', { type: 'textarea', max: 10_000 }),
    f('visibility', 'Who sees it', { type: 'select', options: VISIBILITY }),
  ];
}
export function MarkerForm({ onClose, edit, initial }: { onClose: () => void; edit?: Values; initial?: Values }) {
  const act = useAct();
  return (
    <FormDialog
      title={edit ? `Edit ${String(edit['name'])}` : 'Add a marker'}
      submit="Save"
      onClose={onClose}
      initial={edit ?? initial ?? {}}
      fields={[
        f('name', 'Name', { required: true }),
        half('category', 'Group', { type: 'select', options: opts(BIOMARKER_CATEGORIES) }),
        half('domain', 'Measured in', {
          type: 'select',
          options: opts(BIOMARKER_DOMAINS),
        }),
        half('canonicalUnit', 'Unit', { max: 40 }),
        half('direction', 'Better is', {
          type: 'select',
          options: opts(DIRECTIONS),
        }),
        decimal('defaultOptimalLow', 'Optimal from'),
        decimal('defaultOptimalHigh', 'Optimal to'),
        decimal('conventionalLow', 'Usual lab range from'),
        decimal('conventionalHigh', 'Usual lab range to'),
        f('description', 'What it measures', { type: 'textarea', max: 20_000 }),
      ]}
      onSubmit={(v) =>
        act('health.save_biomarker', {
          ...(edit ? { id: String(edit['id']) } : {}),
          ...numbers(v, ['defaultOptimalLow', 'defaultOptimalHigh', 'conventionalLow', 'conventionalHigh']),
        } as ActionInput<'health.save_biomarker'>)
      }
    />
  );
}

// ── One marker ────────────────────────────────────────────────────────────────────────

function Marker({ memberId, id, can, tab }: { memberId: string; id: string; can: boolean; tab: string }) {
  const me = useMe(),
    act = useAct(),
    run = useDo(),
    { data: g, error } = useAction('health.get_biomarker', { memberId, key: id }),
    [open, setOpen] = useState<'target' | 'edit' | 'note' | null>(null),
    colors = useChartColors();
  if (!g) return error ? <Problem error={error} /> : <Loading />;
  const b = g.biomarker,
    home = markerTab(b.domain),
    fromLab = home === 'blood';
  if (tab !== home) return <Navigate replace to={healthPath(`${home}/${encodeURIComponent(id)}`, memberId)} />;
  const latest = g.results.at(-1),
    // A marker without a unit is in that of its newest result with one.
    unit =
      b.canonicalUnit ||
      g.results.map((r) => (r.valueCanonical !== null && r.canonicalUnit) || r.unit).findLast(Boolean) ||
      '';
  // One axis, one unit: a value that can't be turned into it is listed below.
  const points = g.results
    .map((r) => ({ x: r.collectedOn, y: resultIn(r, unit), r }))
    .filter((p): p is { x: string; y: number; r: (typeof g.results)[number] } => p.y !== null);
  const bound = (r: { comparator: string | null }) => (r.comparator ?? 'eq') !== 'eq';
  // Fitness draws no limits, such as under 5. Here they are points that say so.
  const undrawn = g.results.filter((r) => (!fromLab && bound(r)) || !points.some((p) => p.r === r)).toReversed();
  const printed = latest && sameUnit(latest.unit || latest.canonicalUnit, unit) ? latest : undefined;
  const current = g.targets.find((t) => t.startsOn <= me.today && (!t.endsOn || t.endsOn >= me.today));
  const optimal = current
    ? { low: current.optimalLow, high: current.optimalHigh }
    : { low: b.defaultOptimalLow, high: b.defaultOptimalHigh };
  const lab = { low: printed?.refLow ?? b.conventionalLow, high: printed?.refHigh ?? b.conventionalHigh };
  const marks = [
    ...[lab.low, lab.high]
      .filter((v): v is number => v !== null)
      .map((v) => ({ v, label: `Lab limit ${v}`, color: colors.warning })),
    ...[optimal.low, optimal.high]
      .filter((v): v is number => v !== null)
      .map((v) => ({ v, label: `Optimal ${v}`, color: colors.good })),
  ];
  const ys = [...points.map((p) => p.y), ...marks.map((m) => m.v)];
  const [lo, hi] = [Math.min(...ys), Math.max(...ys)],
    pad = (hi - lo || Math.abs(hi) || 1) * 0.15;
  const rest = undrawn.length > 0 && (
    <section className="card pad stack">
      <SectionHead
        title={undrawn.length < g.results.length ? 'Not on the chart' : 'Results'}
        sub={`Words${!fromLab ? ', limits such as under 5,' : ''} and values in another unit`}
      />
      <ul className="stack sm">
        {undrawn.map((r) => (
          <li key={r.id}>
            <span className="strong">{valueText(r)}</span>{' '}
            <span className="meta">
              {[
                fullDate(r.collectedOn),
                labText(r) && `Lab range ${labText(r)}`,
                r.status === 'out_of_range' && 'Out of range',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
  return (
    <div className="stack lg">
      <div className="page-head">
        <div>
          <Back to={healthPath(home, memberId)}>
            {[...FITNESS_TABS, ...HEALTHCARE_TABS].find(([t]) => t === home)![1]}
          </Back>
          <h2>{b.name}</h2>
          <p className="meta">
            {[label(BIOMARKER_CATEGORIES, b.category), unit, b.loincCode && `LOINC ${b.loincCode}`]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="row wrap">
          {latest && (home === 'blood' || latest.status !== 'unknown') && (
            <StatusBadge status={latest.status as ResultStatus} />
          )}
          {me.access.health === 'all' && (
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit marker
            </button>
          )}
        </div>
      </div>
      {!fromLab ? (
        <FitnessHistory memberId={memberId} id={id} marks={marks} undrawn={rest} />
      ) : points.length > 0 ? (
        <section className="card pad">
          <ChartFigure
            title="Over time"
            summary={`${plural(points.length, 'result')} from ${fullDate(points[0]!.x)} to ${fullDate(points.at(-1)!.x)}. Latest ${valueText(latest!)}.${
              rangeText(optimal) ? ` Optimal ${rangeText(optimal)}.` : ''
            }${rangeText(lab) ? ` Lab range ${rangeText(lab)}.` : ''}`}
            table={{
              head: ['Date', 'Value', 'Lab range', 'Status'],
              rows: g.results.map((r) => [
                fullDate(r.collectedOn),
                valueText(r),
                r.refText ?? rangeText({ low: r.refLow, high: r.refHigh }),
                <StatusBadge key="s" status={r.status as ResultStatus} />,
              ]),
            }}
          >
            <ResponsiveLine
              data={[{ id: b.name, data: points.map(({ x, y }) => ({ x, y })) }]}
              theme={colors.nivo}
              colors={[colors.accent]}
              margin={{ top: 16, right: 24, bottom: 40, left: 56 }}
              xScale={{ type: 'time', format: '%Y-%m-%d', useUTC: true }}
              yScale={{ type: 'linear', min: lo - pad, max: hi + pad }}
              axisBottom={{
                format: (d: Date) => tickLabel(fromUtc(d), true),
                tickValues: dayTicks(points[0]!.x, points.at(-1)!.x, 5).map((on) => new Date(on)),
              }}
              axisLeft={{ tickValues: 5, legend: unit, legendOffset: -44, legendPosition: 'middle' }}
              pointSize={9}
              pointBorderWidth={2}
              pointBorderColor={colors.panel}
              useMesh
              enableGridX={false}
              markers={marks.map((m) => ({
                axis: 'y' as const,
                value: m.v,
                legend: m.label,
                legendPosition: 'top-left' as const,
                lineStyle: { stroke: m.color, strokeWidth: 1, strokeDasharray: '4 4' },
                textStyle: { fill: colors.text, fontSize: 11 },
              }))}
              tooltip={({ point }) => (
                <div className="chart-tip">
                  <strong>
                    {valueText({
                      value: points[point.indexInSeries]!.y,
                      valueText: null,
                      comparator: points[point.indexInSeries]!.r.comparator,
                      unit,
                    })}
                  </strong>
                  <span>{fullDate(fromUtc(new Date(point.data.x)))}</span>
                </div>
              )}
            />
          </ChartFigure>
        </section>
      ) : (
        !rest && <p className="muted">No results for this marker yet.</p>
      )}
      {home === 'blood' && rest}
      {g.courses.length > 0 && (
        <section className="card pad stack">
          <SectionHead title="What was taken that moves it" />
          <ul className="stack sm">
            {g.courses.map((c) => (
              <li key={c.id}>
                <span className="strong">{c.name}</span>{' '}
                <span className="meta">
                  {[
                    doseText({ ...c, doseAmount: null }),
                    c.isAsNeeded && 'as needed',
                    `${fullDate(c.startedOn)} to ${c.endedOn ? fullDate(c.endedOn) : 'now'}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="card pad stack">
        <SectionHead title="Targets" sub="A person’s own optimal range wins over the usual one from its first day">
          {can && (
            <button type="button" className="btn" onClick={() => setOpen('target')}>
              <Plus aria-hidden />
              Set target
            </button>
          )}
        </SectionHead>
        {g.targets.length ? (
          <ul className="stack sm">
            {g.targets
              .toSorted((x, y) => x.startsOn.localeCompare(y.startsOn))
              .map((t) => (
                <li key={t.id} className="row between wrap">
                  <span>
                    <span className="strong">{rangeText({ low: t.optimalLow, high: t.optimalHigh })}</span>{' '}
                    <span className="meta">
                      from {fullDate(t.startsOn)}
                      {t.endsOn && ` to ${fullDate(t.endsOn)}`}
                      {t.source && ` · ${t.source}`}
                    </span>
                  </span>
                  {can && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Delete target"
                      onClick={() => void run('health.delete_target', { id: t.id }, 'Target deleted')}
                    >
                      <Trash2 aria-hidden />
                    </button>
                  )}
                </li>
              ))}
          </ul>
        ) : (
          <p className="muted">
            None.{' '}
            {rangeText({ low: b.defaultOptimalLow, high: b.defaultOptimalHigh }) &&
              `The usual optimal range is ${rangeText({ low: b.defaultOptimalLow, high: b.defaultOptimalHigh })}.`}
          </p>
        )}
      </section>
      {(b.description || b.whyItMatters) && (
        <section className="card pad stack">
          <SectionHead title="About it" />
          {b.description && <p className="pre">{b.description}</p>}
          {b.whyItMatters && <p className="pre muted">{b.whyItMatters}</p>}
        </section>
      )}
      <NotesList notes={g.notes} can={can} onAdd={() => setOpen('note')} />
      {open === 'target' && (
        <FormDialog
          title={`Set a target for ${b.name}`}
          submit="Save"
          onClose={() => setOpen(null)}
          initial={{ startsOn: me.today }}
          fields={[
            decimal('optimalLow', `From (${unit})`),
            decimal('optimalHigh', `To (${unit})`),
            half('startsOn', 'Starts', { type: 'date', required: true }),
            half('endsOn', 'Ends', { type: 'date' }),
            f('source', 'Who set it', { placeholder: 'Dr. Rivera, Aug 2026', max: 300 }),
            f('rationale', 'Why this target', { type: 'textarea', max: 10_000 }),
          ]}
          onSubmit={(v) =>
            act('health.save_target', {
              memberId,
              biomarkerId: b.id,
              ...numbers(v, ['optimalLow', 'optimalHigh']),
            } as ActionInput<'health.save_target'>)
          }
        />
      )}
      {open === 'edit' && <MarkerForm onClose={() => setOpen(null)} edit={b} />}
      {open === 'note' && <NoteForm memberId={memberId} target={{ biomarkerId: b.id }} onClose={() => setOpen(null)} />}
    </div>
  );
}

// ── One draw ──────────────────────────────────────────────────────────────────────────

/** A lab draw, or a weigh-in someone typed in, which is kept the same way and opens from Body. */
function Draw({ id, can, tab }: { id: string; can: boolean; tab: string }) {
  const { data: t, error, isFetching } = useAction('health.get_test', { id }),
    act = useAct(),
    nav = useNavigate(),
    [opened, setOpened] = useState<boolean>(),
    [open, setOpen] = useState<'edit' | 'result' | 'delete' | 'upload' | 'note' | Result | null>(null);
  if (!t) return error ? <Problem error={error} /> : <Loading />;
  // What is on it says which it is, wherever the link to it was. While it is open it stays put, as results go in.
  if (opened === undefined && !isFetching) setOpened(t.weighIn);
  const home = (opened ?? t.weighIn) ? 'weigh-in' : 'draws';
  if (tab !== home) return <Navigate replace to={healthPath(`${home}/${id}`, t.memberId)} />;
  const weighIn = tab === 'weigh-in',
    [name, list, listName] = weighIn ? ['weigh-in', 'body/weigh-ins', 'Weigh-ins'] : ['draw', 'blood', 'Blood work'],
    panels = Map.groupBy(t.results, (r) => r.panel ?? 'Results');
  return (
    <div className="stack lg">
      <div className="page-head">
        <div>
          <Back to={healthPath(list, t.memberId)}>{listName}</Back>
          <h2>{t.name ?? (weighIn ? 'Weigh-in' : 'Lab draw')}</h2>
          <p className="meta">
            {[
              fullDate(t.collectedOn),
              t.performingLab,
              t.orderingProvider && `Ordered by ${t.orderingProvider}`,
              t.fasting && 'Fasting',
              label(SOURCE_TYPES, t.sourceType),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        {can && (
          <div className="row wrap">
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
            <button type="button" className="btn" onClick={() => setOpen('upload')}>
              <Upload aria-hidden />
              Add report
            </button>
            <button type="button" className="btn primary" onClick={() => setOpen('result')}>
              <Plus aria-hidden />
              Add result
            </button>
          </div>
        )}
      </div>
      {t.notes && <p className="pre muted">{t.notes}</p>}
      {t.documents.length > 0 && <DocumentList docs={t.documents} can={can} />}
      {t.results.length === 0 && <p className="muted">No results on this {name} yet.</p>}
      {[...panels].map(([panel, rs]) => (
        <section key={panel} className="card clip">
          <h3 className="pad-x card-title">{panel}</h3>
          <div className="table-wrap">
            <table className="adapt">
              <thead>
                <tr>
                  <th>Marker</th>
                  <th className="num">Result</th>
                  <th>Lab range</th>
                  <th>Status</th>
                  {can && (
                    <th>
                      <span className="sr">Change</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {rs.map((r) => (
                  <tr key={r.id}>
                    <td className="lead">
                      <Link className="title" to={healthPath(`blood/${r.biomarkerKey}`, t.memberId)}>
                        {r.biomarkerName}
                      </Link>
                      {r.notes && <span className="meta">{r.notes}</span>}
                    </td>
                    <td className="num" data-label="Result">
                      {valueText(r)}
                    </td>
                    <td data-label="Lab range">{r.refText ?? rangeText({ low: r.refLow, high: r.refHigh })}</td>
                    <td data-label="Status">
                      <StatusBadge status={r.status as ResultStatus} />
                    </td>
                    {can && (
                      <td>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Edit ${r.biomarkerName}`}
                          onClick={() => setOpen(r)}
                        >
                          <Pencil aria-hidden />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <NotesList notes={t.noteList} can={can} onAdd={() => setOpen('note')} />
      {can && (
        <button type="button" className="btn bad" onClick={() => setOpen('delete')}>
          <Trash2 aria-hidden />
          Delete this {name}
        </button>
      )}
      {open === 'edit' && (
        <FormDialog
          title={`Edit the ${name}`}
          submit="Save"
          onClose={() => setOpen(null)}
          initial={t}
          fields={testFields()}
          onSubmit={(v) => act('health.save_test', { id, ...v } as ActionInput<'health.save_test'>)}
        />
      )}
      {(open === 'result' || (open && typeof open === 'object')) && (
        <ResultForm
          testId={id}
          memberId={t.memberId}
          edit={typeof open === 'object' ? open : undefined}
          onClose={() => setOpen(null)}
        />
      )}
      {open === 'upload' && <UploadForm memberId={t.memberId} testId={id} onClose={() => setOpen(null)} />}
      {open === 'note' && <NoteForm memberId={t.memberId} target={{ testId: id }} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          title={`Delete this ${name}?`}
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await act('health.delete_test', { id });
            void nav(healthPath(list, t.memberId));
          }}
        >
          Its {plural(t.results.length, 'result')} go with it.
        </Confirm>
      )}
    </div>
  );
}
function ResultForm({
  testId,
  memberId,
  edit,
  onClose,
}: {
  testId: string;
  memberId: string;
  edit?: Result | undefined;
  onClose: () => void;
}) {
  const act = useAct(),
    markers = useAction('health.list_biomarkers', { memberId }).data ?? [];
  return (
    <FormDialog
      title={edit ? `Edit ${edit.biomarkerName}` : 'Add a result'}
      submit="Save"
      onClose={onClose}
      initial={edit ?? {}}
      fields={[
        f('biomarkerId', 'Marker', {
          type: 'pick',
          pick: {
            options: markers.map((m) => ({
              id: m.id,
              name: m.name,
              meta: m.shortCode ?? undefined,
              group: label(BIOMARKER_CATEGORIES, m.category),
            })),
            current: edit?.biomarkerName,
          },
          required: true,
        }),
        decimal('value', 'Value'),
        half('unit', 'Unit', { max: 40 }),
        half('valueText', 'Or, as words', { placeholder: 'Negative', max: 500 }),
        half('comparator', 'Bound', {
          type: 'select',
          options: [
            ['', 'Exact'],
            ['lt', 'Below (<)'],
            ['gt', 'Above (>)'],
          ],
        }),
        decimal('refLow', 'Lab range from'),
        decimal('refHigh', 'Lab range to'),
        f('refText', 'Lab range as printed', { max: 300 }),
        f('panel', 'Panel', { placeholder: 'Lipid panel' }),
        f('notes', 'Notes', { type: 'textarea', max: 10_000 }),
      ]}
      onSubmit={async (v) => {
        const values = numbers(v, ['value', 'refLow', 'refHigh']);
        if (!values['comparator']) values['comparator'] = null;
        await act('health.save_result', {
          ...(edit ? { id: edit.id } : { testId }),
          ...values,
        } as ActionInput<'health.save_result'>);
      }}
    />
  );
}

// ── Medications ───────────────────────────────────────────────────────────────────────

type Course = ActionOutput<'health.list_medications'>['courses'][number];
function Medications({ memberId, can }: { memberId: string; can: boolean }) {
  const { data, error } = useAction('health.list_medications', { memberId }),
    me = useMe(),
    act = useAct(),
    [open, setOpen] = useState<'course' | 'medication' | { dose: Course } | { stop: Course } | null>(null);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  // Taken today (a dose that changes later is still taken until then), starting later, or over.
  // Vaccines are on their own page.
  const courses = data.courses.filter(notVaccine),
    covers = (c: Course) => c.startedOn <= data.today && (!c.endedOn || c.endedOn >= data.today),
    now = courses.filter((c) => (c.status === 'active' || c.status === 'superseded') && covers(c)),
    later = courses.filter((c) => (c.status === 'active' || c.status === 'planned') && c.startedOn > data.today),
    past = courses.filter((c) => !now.includes(c) && !later.includes(c)),
    changes = (c: Course) => c.status !== 'superseded' && !past.includes(c);
  const row = (c: Course) => (
    <div key={c.id} className="med">
      <Tile icon={Pill} tint={now.includes(c) ? 'plum' : 'quiet'} />
      <span className="grow">
        <span className="title">{c.medication}</span>
        <span className="meta">
          {[
            label(MEDICATION_KINDS, c.kind),
            doseText(c),
            c.isAsNeeded && 'As needed',
            `${fullDate(c.startedOn)} to ${c.endedOn ? fullDate(c.endedOn) : 'now'}`,
            !now.includes(c) && label(COURSE_STATUSES, c.status),
            c.prescriber && `Prescribed by ${c.prescriber}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      {can && changes(c) && (
        <span className="row">
          <button type="button" className="link" onClick={() => setOpen({ dose: c })}>
            Change dose
          </button>
          <button type="button" className="link" onClick={() => setOpen({ stop: c })}>
            Stop
          </button>
        </span>
      )}
    </div>
  );
  return (
    <div className="stack lg">
      <SectionHead title="Taking now">
        {can && (
          <div className="row wrap">
            {me.access.health === 'all' && (
              <button type="button" className="btn" onClick={() => setOpen('medication')}>
                <Plus aria-hidden />
                New medication
              </button>
            )}
            <button type="button" className="btn primary" onClick={() => setOpen('course')}>
              <Plus aria-hidden />
              Start taking
            </button>
          </div>
        )}
      </SectionHead>
      {now.length ? <div className="card list">{now.map(row)}</div> : <p className="muted">Nothing recorded.</p>}
      {later.length > 0 && (
        <>
          <SectionHead title="Starting later" />
          <div className="card list">{later.map(row)}</div>
        </>
      )}
      {past.length > 0 && (
        <>
          <SectionHead title="Before" sub="Every course, with why it ended" />
          <div className="card list">{past.map(row)}</div>
        </>
      )}
      {open === 'medication' && (
        <FormDialog
          title="Add a medication or supplement"
          submit="Add"
          onClose={() => setOpen(null)}
          fields={[
            f('name', 'Name', { required: true }),
            half('kind', 'Kind', { type: 'select', options: TAKEN_KINDS }),
            half('defaultDoseUnit', 'Usual unit', { placeholder: 'mg', max: 20 }),
            f('drugClass', 'Class', { placeholder: 'Statin' }),
            f('whyTaken', 'Why it is taken', { type: 'textarea', max: 10_000 }),
          ]}
          onSubmit={(v) => act('health.save_medication', v as ActionInput<'health.save_medication'>)}
        />
      )}
      {open === 'course' && (
        <FormDialog
          title="Start taking"
          submit="Save"
          onClose={() => setOpen(null)}
          initial={{ startedOn: data.today }}
          fields={[
            f('medicationId', 'What', {
              type: 'pick',
              required: true,
              pick: { options: medicationChoices(data.medications) },
            }),
            half('startedOn', 'Started', { type: 'date', required: true }),
            decimal('dailyDose', 'Amount a day'),
            half('doseUnit', 'Unit', { placeholder: 'mg', max: 20 }),
            half('frequency', 'How often', { placeholder: 'Once a day with food', max: 120 }),
            half('isAsNeeded', 'Only as needed', { type: 'check' }),
            f('indication', 'For', { max: 500 }),
            f('notes', 'Notes', { type: 'textarea', max: 10_000 }),
          ]}
          onSubmit={(v) =>
            act('health.save_course', { memberId, ...numbers(v, ['dailyDose']) } as ActionInput<'health.save_course'>)
          }
        />
      )}
      {open && typeof open === 'object' && 'dose' in open && (
        <FormDialog
          title={`Change the dose of ${open.dose.medication}`}
          intro="The current course ends the day before, and a new one starts with the new dose."
          submit="Change dose"
          onClose={() => setOpen(null)}
          initial={{ startsOn: data.today, doseUnit: open.dose.doseUnit, frequency: open.dose.frequency }}
          fields={[
            half('startsOn', 'From', { type: 'date', required: true }),
            decimal('dailyDose', 'Amount a day'),
            half('doseUnit', 'Unit', { max: 20 }),
            half('frequency', 'How often', { max: 120 }),
          ]}
          onSubmit={(v) =>
            act('health.change_dose', {
              id: open.dose.id,
              ...numbers(v, ['dailyDose']),
            } as ActionInput<'health.change_dose'>)
          }
        />
      )}
      {open && typeof open === 'object' && 'stop' in open && (
        <FormDialog
          title={`Stop ${open.stop.medication}`}
          submit="Stop"
          onClose={() => setOpen(null)}
          initial={{ endedOn: data.today, status: 'stopped' }}
          fields={[
            half('endedOn', 'Last day', { type: 'date', required: true }),
            half('status', 'Because', {
              type: 'select',
              options: opts(COURSE_STATUSES).filter(([k]) => ['stopped', 'completed', 'paused'].includes(k)),
            }),
            f('stopReason', 'Why', { placeholder: 'Side effect, did not help, the doctor stopped it', max: 500 }),
          ]}
          onSubmit={(v) => act('health.save_course', { id: open.stop.id, ...v } as ActionInput<'health.save_course'>)}
        />
      )}
    </div>
  );
}

// ── Eyes ──────────────────────────────────────────────────────────────────────────────

const signed = (n: number | null) => (n === null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}`);
function Eyes({ memberId, can }: { memberId: string; can: boolean }) {
  const { data, error } = useAction('health.list_vision', { memberId }),
    act = useAct(),
    providers = useProviders(),
    [open, setOpen] = useState(false);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const exams = Map.groupBy(data, (v) => `${v.examinedOn}:${v.rxType}`);
  return (
    <div className="stack lg">
      <SectionHead title="Prescriptions" sub="Each exam, one row per eye">
        {can && (
          <button type="button" className="btn primary" onClick={() => setOpen(true)}>
            <Plus aria-hidden />
            Add prescription
          </button>
        )}
      </SectionHead>
      {data.length === 0 && (
        <Empty icon={Eye} title="No eye prescriptions yet">
          Add one from an exam.
        </Empty>
      )}
      {[...exams].map(([k, rows]) => (
        <section key={k} className="card clip">
          <div className="pad-x card-title row between wrap">
            <h3>
              {fullDate(rows[0]!.examinedOn)} · {label(RX_TYPES, rows[0]!.rxType)}
            </h3>
            <span className="meta">
              {[
                rows[0]!.provider,
                rows[0]!.prescriberName,
                rows[0]!.expiresOn && `Good until ${fullDate(rows[0]!.expiresOn)}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Eye</th>
                  <th className="num">Sphere</th>
                  <th className="num">Cylinder</th>
                  <th className="num">Axis</th>
                  <th className="num">Add</th>
                  <th className="num">PD</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((v) => (
                  <tr key={v.id}>
                    <th scope="row" className="eye">
                      {v.eye === 'right' ? 'Right (OD)' : 'Left (OS)'}
                    </th>
                    <td className="num">{signed(v.sphere)}</td>
                    <td className="num">{signed(v.cylinder)}</td>
                    <td className="num">{v.axis ?? '—'}</td>
                    <td className="num">{signed(v.addPower)}</td>
                    <td className="num">{v.pdDistance ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {open && (
        <FormDialog
          title="Add an eye prescription"
          intro="One eye at a time. Add the other eye the same way."
          submit="Save"
          onClose={() => setOpen(false)}
          fields={[
            half('eye', 'Eye', {
              type: 'select',
              options: [
                ['right', 'Right (OD)'],
                ['left', 'Left (OS)'],
              ],
            }),
            half('rxType', 'For', { type: 'select', options: opts(RX_TYPES) }),
            half('examinedOn', 'Exam', { type: 'date', required: true }),
            half('expiresOn', 'Good until', { type: 'date' }),
            decimal('sphere', 'Sphere'),
            decimal('cylinder', 'Cylinder'),
            decimal('axis', 'Axis'),
            decimal('addPower', 'Add'),
            decimal('pdDistance', 'Pupil distance (mm)'),
            half('providerId', 'Practice', { type: 'pick', pick: { options: providers, none: 'None' } }),
            f('prescriberName', 'Prescriber'),
          ]}
          onSubmit={(v) => {
            const values = numbers(v, ['sphere', 'cylinder', 'axis', 'addPower', 'pdDistance']);
            if (!values['providerId']) delete values['providerId'];
            return act('health.save_vision', { memberId, ...values } as ActionInput<'health.save_vision'>);
          }}
        />
      )}
    </div>
  );
}

// ── Notes ─────────────────────────────────────────────────────────────────────────────

export type Note = {
  id: string;
  notedOn: string;
  noteType: string;
  title: string | null;
  body: string;
  status: string;
};
export function NotesList({ notes, can, onAdd }: { notes: Note[]; can: boolean; onAdd: () => void }) {
  return (
    <section className="stack">
      <SectionHead title="Notes">
        {can && (
          <button type="button" className="btn" onClick={onAdd}>
            <NotebookPen aria-hidden />
            Add note
          </button>
        )}
      </SectionHead>
      {notes.length ? (
        <div className="card list">
          {notes.map((n) => (
            <NoteRow key={n.id} n={n} />
          ))}
        </div>
      ) : (
        <p className="muted">No notes.</p>
      )}
    </section>
  );
}
const NoteRow = ({ n, end }: { n: Note; end?: ReactNode }) => (
  <div>
    <Tile
      icon={n.noteType === 'question_for_doctor' ? MessageCircleQuestion : NotebookPen}
      tint={n.noteType === 'question_for_doctor' ? 'amber' : 'quiet'}
    />
    <span className="grow">
      <span className="title">{n.title ?? label(NOTE_TYPES, n.noteType)}</span>
      <span className="pre">{n.body}</span>
      <span className="meta">
        {fullDate(n.notedOn)} · {label(NOTE_TYPES, n.noteType)}
        {n.status !== 'open' && ` · ${label(NOTE_STATUSES, n.status)}`}
      </span>
    </span>
    {end}
  </div>
);
export function NoteForm({
  memberId,
  target,
  onClose,
  edit,
}: {
  memberId: string;
  target?: Values;
  onClose: () => void;
  edit?: Note | undefined;
}) {
  const act = useAct(),
    me = useMe();
  return (
    <FormDialog
      title={edit ? 'Edit note' : 'Add a note'}
      submit="Save"
      onClose={onClose}
      initial={edit ?? { notedOn: me.today }}
      fields={[
        half('notedOn', 'About the day', { type: 'date', required: true }),
        half('noteType', 'Kind', { type: 'select', options: opts(NOTE_TYPES) }),
        f('title', 'Title'),
        f('body', 'Note', { type: 'textarea', required: true, max: 20_000 }),
        half('status', 'Status', { type: 'select', options: opts(NOTE_STATUSES) }),
        half('followUpOn', 'Look again on', { type: 'date' }),
      ]}
      onSubmit={(v) =>
        act('health.save_note', {
          ...(edit ? { id: edit.id } : { memberId, ...target }),
          ...v,
        } as ActionInput<'health.save_note'>)
      }
    />
  );
}
function Notes({ memberId, can }: { memberId: string; can: boolean }) {
  const [kind, setKind] = useState<'all' | 'question_for_doctor'>('all'),
    run = useDo(),
    { data, error } = useAction('health.list_notes', {
      memberId,
      ...(kind === 'all' ? {} : { noteType: kind, status: 'open' as const }),
    }),
    [open, setOpen] = useState<'new' | Note | null>(null);
  return (
    <div className="stack lg">
      <SectionHead title="Notes" sub="Observations, symptoms, questions for the doctor and their answers">
        {can && (
          <button type="button" className="btn primary" onClick={() => setOpen('new')}>
            <Plus aria-hidden />
            Add note
          </button>
        )}
      </SectionHead>
      <Segmented
        label="Which notes"
        value={kind}
        options={[
          ['all', 'All'],
          ['question_for_doctor', 'Open questions'],
        ]}
        onChange={setKind}
      />
      {error && <Problem error={error} />}
      {data &&
        (data.length ? (
          <div className="card list">
            {data.map((n) => (
              <NoteRow
                key={n.id}
                n={n}
                end={
                  can && (
                    <span className="row">
                      <button type="button" className="icon-btn" aria-label="Edit note" onClick={() => setOpen(n)}>
                        <Pencil aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label="Delete note"
                        onClick={() => void run('health.delete_note', { id: n.id }, 'Note deleted')}
                      >
                        <Trash2 aria-hidden />
                      </button>
                    </span>
                  )
                }
              />
            ))}
          </div>
        ) : (
          <Empty icon={NotebookPen} title="No notes" />
        ))}
      {open && <NoteForm memberId={memberId} edit={open === 'new' ? undefined : open} onClose={() => setOpen(null)} />}
    </div>
  );
}

// ── Documents ─────────────────────────────────────────────────────────────────────────

type Doc = ActionOutput<'health.list_documents'>[number];
type FileRecord = Doc['records'][number];
const RECORD_KIND = { test: 'Draw', visit: 'Visit', course: 'Course', vision: 'Eye exam' } as const;
/** What a record is called beside a file: its kind, its name and its day. */
const recordName = (r: Omit<FileRecord, 'id'>) =>
  [
    r.vaccine ? 'Vaccine' : RECORD_KIND[r.type],
    r.label && (r.type === 'vision' ? `${r.label} eye` : r.type === 'visit' ? label(VISIT_KINDS, r.label) : r.label),
    r.on && fullDate(r.on),
  ]
    .filter(Boolean)
    .join(' · ');
const recordPath = (r: FileRecord, memberId: string) =>
  healthPath(
    r.type === 'test'
      ? `draws/${r.id}`
      : r.type === 'visit'
        ? `visits/${r.id}`
        : r.type === 'course'
          ? r.vaccine
            ? 'vaccines'
            : 'medications'
          : 'eyes',
    memberId,
  );
export function DocumentList({ docs, can }: { docs: Doc[]; can: boolean }) {
  const run = useDo(),
    [linking, setLinking] = useState<Doc | null>(null);
  return (
    <div className="card list">
      {docs.map((d) => (
        <div key={d.id}>
          <Tile icon={FileText} />
          <span className="grow stack sm">
            <span>
              <a className="title" href={healthFile(d.id)} target="_blank" rel="noreferrer">
                {d.title ?? d.name}
              </a>
              <span className="meta">
                {[label(HEALTH_DOCUMENT_TYPES, d.documentType), d.datedOn && fullDate(d.datedOn), fileSize(d.sizeBytes)]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
            {d.records.length > 0 && (
              <span className="chips" aria-label={`What ${d.title ?? d.name} is about`}>
                {d.records.map((r) => (
                  <Link key={r.type + r.id} className="chip" to={recordPath(r, d.memberId)}>
                    {recordName(r)}
                  </Link>
                ))}
              </span>
            )}
          </span>
          {can && (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Choose what ${d.title ?? d.name} is about`}
              onClick={() => setLinking(d)}
            >
              <Link2 aria-hidden />
            </button>
          )}
          {d.folderId && (
            <Link
              className="link"
              to={`/documents/${d.folderId}`}
              aria-label={`Open the folder ${d.title ?? d.name} is in`}
            >
              Folder
            </Link>
          )}
          {can && (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Delete ${d.title ?? d.name}`}
              onClick={() => void run('health.delete_document', { id: d.id }, 'Document deleted')}
            >
              <Trash2 aria-hidden />
            </button>
          )}
        </div>
      ))}
      {linking && <FileRecords doc={linking} onClose={() => setLinking(null)} />}
    </div>
  );
}
/** Choose every record a file is about: any of its person's draws, visits, courses and eye exams. */
function FileRecords({ doc, onClose }: { doc: Doc; onClose: () => void }) {
  const act = useAct(),
    { data, error } = useAction('health.list_file_records', { memberId: doc.memberId }),
    key = (r: { type: string; id: string }) => `${r.type}:${r.id}`,
    [chosen, setChosen] = useState(() => new Set(doc.records.map(key))),
    [problem, setProblem] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await act('health.update_document', {
        id: doc.id,
        // A record past the end of the list it can choose from stays as it is.
        records: [...new Map([...doc.records, ...(data ?? [])].map((r) => [key(r), r])).values()]
          .filter((r) => chosen.has(key(r)))
          .map(({ type, id }) => ({ type, id })),
      });
      toast('Saved');
      onClose();
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal narrow title={`What ${doc.title ?? doc.name} is about`} onClose={onClose}>
      <p className="muted">A file on any private record is private too.</p>
      {error && <Problem error={error} />}
      {!data ? (
        <Loading />
      ) : data.length ? (
        <div className="card list">
          {data.map((r) => (
            <label key={key(r)}>
              <input
                type="checkbox"
                checked={chosen.has(key(r))}
                onChange={(e) =>
                  setChosen((c) => {
                    const next = new Set(c);
                    if (e.target.checked) next.add(key(r));
                    else next.delete(key(r));
                    return next;
                  })
                }
              />
              <span className="grow">{recordName(r)}</span>
            </label>
          ))}
        </div>
      ) : (
        <p className="muted">There are no draws, visits, courses or eye exams to choose yet.</p>
      )}
      {problem !== null && <Problem error={problem} />}
      <div className="dlg-foot">
        <button type="button" className="btn primary" disabled={busy || !data} onClick={() => void save()}>
          {busy ? 'One moment…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
export function UploadForm({
  memberId,
  testId,
  visitId,
  onClose,
}: {
  memberId: string;
  testId?: string;
  visitId?: string;
  onClose: () => void;
}) {
  const me = useMe();
  return (
    <FormDialog
      title="Add a report or scan"
      submit="Upload"
      onClose={onClose}
      initial={{ datedOn: me.today, documentType: testId ? 'lab_report' : visitId ? 'visit_summary' : 'other' }}
      fields={[
        f('file', 'File', { type: 'file', required: true, accept: 'application/pdf,image/*' }),
        half('documentType', 'What it is', { type: 'select', options: opts(HEALTH_DOCUMENT_TYPES) }),
        half('datedOn', 'About the day', { type: 'date' }),
        f('title', 'Title'),
      ]}
      onSubmit={async (v) => {
        const file = v['file'] as File;
        const q = new URLSearchParams({
          memberId,
          name: file.name.slice(0, 200).toWellFormed(),
          documentType: String(v['documentType']),
        });
        if (v['datedOn']) q.set('datedOn', String(v['datedOn']));
        if (v['title']) q.set('title', String(v['title']));
        if (testId) q.set('testId', testId);
        if (visitId) q.set('visitId', visitId);
        await send('POST', `/health-files?${q}`, { raw: file });
        await queryClient.invalidateQueries();
      }}
    />
  );
}
function Documents({ memberId, can }: { memberId: string; can: boolean }) {
  const { data, error } = useAction('health.list_documents', { memberId }),
    [open, setOpen] = useState(false);
  return (
    <div className="stack lg">
      <SectionHead
        title="Documents"
        sub="Lab reports, exam results and labels. Each is filed in Documents, in the person’s Health folder, and shows by Healthcare’s rules"
      >
        {can && (
          <button type="button" className="btn primary" onClick={() => setOpen(true)}>
            <Upload aria-hidden />
            Add document
          </button>
        )}
      </SectionHead>
      {error && <Problem error={error} />}
      {data &&
        (data.length ? <DocumentList docs={data} can={can} /> : <Empty icon={FileText} title="No documents yet" />)}
      {open && <UploadForm memberId={memberId} onClose={() => setOpen(false)} />}
    </div>
  );
}

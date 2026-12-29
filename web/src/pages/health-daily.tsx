import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ResponsiveLine } from '@nivo/line';
import type { SyncSchedule } from '@lp/shared';
import { Activity, Watch } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ChartFigure, useChartColors } from '../charts.tsx';
import { errorText, send, useAct, useAction, useMe } from '../lib/api.ts';
import { fullDate, plural } from '../lib/format.ts';
import { Choose } from '../picker.tsx';
import { Confirm, Empty, Loading, Problem, SectionHead, Segmented, Tile, toast } from '../ui.tsx';
import { VISIBILITY } from './health.tsx';
import { ScheduleDialog, scheduleText } from './whoop-schedule.tsx';

/** What GET /api/whoop answers: the signed-in person's own connection. */
interface WhoopStatus {
  configured: boolean;
  connected: boolean;
  status: 'active' | 'needs_reconnect' | null;
  visibility: string;
  lastSyncedAt: string | null;
  backfilled: boolean;
  lastErrorCode: string | null;
  connectedAt: string | null;
  syncing: boolean;
  schedule: SyncSchedule | null;
  /** The household's, which the schedule's times are in. */
  timeZone: string;
}
const OUTCOME: Record<string, [string, boolean]> = {
  connected: ['Whoop is connected. Your history is being read now, which can take a few minutes.', false],
  declined: ['Whoop was not connected: the request was declined.', true],
  taken: ['That Whoop account is already connected for someone else here.', true],
  failed: ['Whoop could not be connected. Try again, and allow every permission it asks for.', true],
};
/** The markers shown first, in this order: the rest follow by name. */
const FIRST = [
  'recovery-score',
  'heart-rate-variability',
  'resting-heart-rate',
  'sleep-duration',
  'day-strain',
  'steps',
] as const;
const RANGES = [
  ['30', '30 days'],
  ['90', '90 days'],
  ['365', 'A year'],
] as const;
const number = (v: number) => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : String(Math.round(v * 10) / 10));
/** Minutes as hours and minutes: 412 is "6 h 52 min". */
const valueOf = (v: number, unit: string | null) =>
  unit === 'min' && v >= 60
    ? `${Math.floor(v / 60)} h ${Math.round(v % 60)} min`
    : `${number(v)}${unit && unit !== 'score' ? ` ${unit}` : ''}`;
const duration = (from: string, to: string) => {
  const m = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

/** Daily readings and workouts from a tracker, with the person's own Whoop connection when it is their page. */
export function Daily({ memberId }: { memberId: string }) {
  const me = useMe(),
    own = memberId === me.member.id,
    [range, setRange] = useState<'30' | '90' | '365'>('90'),
    { data, error } = useAction('health.daily', { memberId, days: Number(range) }),
    [chosen, setChosen] = useState<string>('recovery-score');
  return (
    <div className="stack lg">
      {own && <WhoopCard />}
      {!data ? (
        error ? (
          <Problem error={error} />
        ) : (
          <Loading />
        )
      ) : !data.markers.length ? (
        <Empty icon={Watch} title="No daily readings yet">
          {own ? 'Connect Whoop above, and each day’s recovery, sleep and strain show here.' : 'Nothing shared here.'}
        </Empty>
      ) : (
        <>
          <section className="stack">
            <SectionHead
              title="Latest"
              sub="Each marker’s latest day, next to your usual value over the month before it"
            />
            <div className="cards health-stats">
              {FIRST.map((k) => data.markers.find((m) => m.key === k))
                .filter((m) => m !== undefined)
                .map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`card pad stat daily-stat${m.key === chosen ? ' chosen' : ''}`}
                    aria-pressed={m.key === chosen}
                    onClick={() => setChosen(m.key ?? m.id)}
                  >
                    <span className="meta">{m.name}</span>
                    <span className="stat-value">{valueOf(m.latest.value, m.unit)}</span>
                    <span className="meta">
                      {fullDate(m.latest.on)}
                      {m.usual !== null && ` · usually ${valueOf(m.usual, m.unit)}`}
                    </span>
                  </button>
                ))}
            </div>
          </section>
          <Trend markers={data.markers} chosen={chosen} setChosen={setChosen} range={range} setRange={setRange} />
        </>
      )}
      <Workouts memberId={memberId} />
    </div>
  );
}

type Marker = NonNullable<ReturnType<typeof useAction<'health.daily'>>['data']>['markers'][number];
function Trend({
  markers,
  chosen,
  setChosen,
  range,
  setRange,
}: {
  markers: Marker[];
  chosen: string;
  setChosen: (k: string) => void;
  range: '30' | '90' | '365';
  setRange: (r: '30' | '90' | '365') => void;
}) {
  const colors = useChartColors(),
    m = markers.find((x) => (x.key ?? x.id) === chosen) ?? markers[0]!;
  const ordered = [
    ...FIRST.map((k) => markers.find((x) => x.key === k)).filter((x) => x !== undefined),
    ...markers.filter((x) => !FIRST.includes(x.key as (typeof FIRST)[number])),
  ];
  const ys = [...m.days.map((d) => d.value), ...(m.usual === null ? [] : [m.usual])],
    [lo, hi] = [Math.min(...ys), Math.max(...ys)],
    pad = (hi - lo || Math.abs(hi) || 1) * 0.15;
  return (
    <section className="card pad stack">
      <div className="row between wrap">
        <div className="row wrap">
          <span className="title">Marker</span>
          <Choose
            className="slim"
            label="Marker"
            value={m.key ?? m.id}
            onChange={setChosen}
            options={ordered.map((x) => [x.key ?? x.id, x.name] as const)}
          />
        </div>
        <Segmented label="How far back" value={range} options={RANGES} onChange={setRange} />
      </div>
      <ChartFigure
        title={m.name}
        summary={`${plural(m.days.length, 'day')} from ${fullDate(m.days[0]!.on)} to ${fullDate(m.days.at(-1)!.on)}. Latest ${valueOf(m.latest.value, m.unit)}${
          m.usual !== null ? `, usually ${valueOf(m.usual, m.unit)}` : ''
        }.`}
        table={{
          head: ['Day', 'Value'],
          rows: [...m.days].reverse().map((d) => [fullDate(d.on), valueOf(d.value, m.unit)]),
        }}
      >
        <ResponsiveLine
          data={[{ id: m.name, data: m.days.map((d) => ({ x: d.on, y: d.value })) }]}
          theme={colors.nivo}
          colors={[colors.accent]}
          margin={{ top: 16, right: 24, bottom: 40, left: 56 }}
          xScale={{ type: 'time', format: '%Y-%m-%d', precision: 'day', useUTC: true }}
          xFormat="time:%b %d, %Y"
          yScale={{ type: 'linear', min: lo - pad, max: hi + pad }}
          axisBottom={{ format: range === '365' ? '%b %Y' : '%b %d', tickValues: 5 }}
          axisLeft={{ tickValues: 5, legend: m.unit ?? '', legendOffset: -44, legendPosition: 'middle' }}
          pointSize={m.days.length > 120 ? 0 : 5}
          pointBorderWidth={1}
          pointBorderColor={colors.panel}
          useMesh
          enableGridX={false}
          markers={
            m.usual === null
              ? []
              : [
                  {
                    axis: 'y' as const,
                    value: m.usual,
                    legend: `Usual ${valueOf(m.usual, m.unit)}`,
                    legendPosition: 'top-left' as const,
                    lineStyle: { stroke: colors.good, strokeWidth: 1, strokeDasharray: '4 4' },
                    textStyle: { fill: colors.text, fontSize: 11 },
                  },
                ]
          }
          tooltip={({ point }) => (
            <div className="chart-tip">
              <strong>{valueOf(Number(point.data.y), m.unit)}</strong>
              <span>{String(point.data.xFormatted)}</span>
            </div>
          )}
        />
      </ChartFigure>
    </section>
  );
}

function Workouts({ memberId }: { memberId: string }) {
  const [limit, setLimit] = useState(10),
    { data, error } = useAction('health.list_workouts', { memberId, limit: limit + 1 });
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  if (!data.length) return null;
  return (
    <section className="card stack">
      <div className="pad-x">
        <SectionHead title="Workouts" sub="Newest first" />
      </div>
      <div className="list flush">
        {data.slice(0, limit).map((w) => (
          <div key={w.id}>
            <Tile icon={Activity} tint="coral" />
            <span className="grow">
              <span className="title">{w.sport.charAt(0).toUpperCase() + w.sport.slice(1)}</span>
              <span className="meta">
                {[
                  fullDate(w.measuredOn),
                  duration(w.startedAt, w.endedAt),
                  w.strain !== null && `strain ${w.strain}`,
                  w.averageHeartRate !== null && `${w.averageHeartRate} bpm average`,
                  w.energyKcal !== null && `${number(w.energyKcal)} kcal`,
                  w.distanceM !== null && `${number(w.distanceM / 1000)} km`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          </div>
        ))}
      </div>
      {data.length > limit && (
        <div className="pad-x">
          <button type="button" className="btn quiet" onClick={() => setLimit((n) => n + 20)}>
            Show more
          </button>
        </div>
      )}
    </section>
  );
}

const ERRORS: Record<string, string> = {
  WHOOP_RECONNECT: 'Whoop stopped accepting this server’s access. Connect again to keep readings coming.',
  WHOOP_UNAVAILABLE: 'Whoop didn’t answer the last time. The next read tries again.',
  WHOOP_REFUSED: 'Whoop refused the last read. The next read tries again.',
};
/** The person's own Whoop: connect, who sees it, read now, disconnect. */
function WhoopCard() {
  const client = useQueryClient(),
    act = useAct(),
    me = useMe(),
    { data: w, error } = useQuery({
      queryKey: ['whoop'],
      queryFn: () => send<WhoopStatus>('GET', '/whoop'),
      // While the history comes in, the page follows it.
      refetchInterval: (q) => (q.state.data?.syncing ? 5000 : false),
    }),
    [params, setParams] = useSearchParams(),
    [busy, setBusy] = useState(''),
    [off, setOff] = useState<'connection' | 'readings' | null>(null),
    [scheduling, setScheduling] = useState(false),
    outcome = params.get('whoop');
  useEffect(() => {
    const o = outcome && OUTCOME[outcome];
    if (o) {
      toast(o[0], { bad: o[1] });
      setParams(
        (x) => {
          x.delete('whoop');
          return x;
        },
        { replace: true },
      );
    }
  }, [outcome, setParams]);
  const wasSyncing = w?.syncing;
  useEffect(() => {
    // Once a read ends, the readings it brought show.
    if (wasSyncing === false) void client.invalidateQueries({ queryKey: ['health.daily'] });
    if (wasSyncing === false) void client.invalidateQueries({ queryKey: ['health.list_workouts'] });
  }, [wasSyncing, client]);
  if (me.access.health !== 'all' && me.access.health !== 'own') return null;
  if (!w) return error ? <Problem error={error} /> : null;
  const refresh = () => client.invalidateQueries({ queryKey: ['whoop'] });
  const run = (label: string, fn: () => Promise<string | undefined>) => {
    setBusy(label);
    fn()
      .then(
        (m) => m && toast(m),
        (e: unknown) => toast(errorText(e), { bad: true }),
      )
      .finally(() => {
        setBusy('');
        void refresh();
      });
  };
  const connectButton = (text: string, primary: boolean) => (
    <button
      type="button"
      className={`btn ${primary ? 'primary' : ''}`}
      disabled={!!busy}
      onClick={() =>
        run('connect', async () => {
          location.assign((await send<{ url: string }>('POST', '/whoop/connect', { body: {} })).url);
          return undefined;
        })
      }
    >
      {text}
    </button>
  );
  if (!w.connected && !w.configured)
    return (
      <section className="card pad row" style={{ gap: 12 }}>
        <Tile icon={Watch} />
        <p className="meta">
          {me.access.settings === 'all' ? (
            <>
              To bring in Whoop readings, add a Whoop app in <Link to="/settings/whoop">Settings › Whoop</Link> first.
            </>
          ) : (
            'Whoop readings can come in here once the Owner sets up Whoop in Settings.'
          )}
        </p>
      </section>
    );
  return (
    <section className="card pad stack">
      <div className="row between wrap">
        <div className="row" style={{ gap: 12 }}>
          <Tile icon={Watch} tint={w.status === 'needs_reconnect' ? 'rose' : w.connected ? 'green' : 'quiet'} />
          <div>
            <p className="strong">
              {!w.connected
                ? 'Whoop'
                : w.status === 'needs_reconnect'
                  ? 'Whoop needs connecting again'
                  : 'Whoop connected'}
            </p>
            <p className="meta" role="status">
              {!w.connected
                ? 'Reads your recovery, sleep, strain and workouts, every hour unless you change it.'
                : w.syncing
                  ? w.backfilled
                    ? 'Reading the last few days…'
                    : 'Reading your whole history. This can take a few minutes…'
                  : w.lastSyncedAt
                    ? `Last read ${new Date(w.lastSyncedAt).toLocaleString()}.${w.status === 'active' && w.schedule ? ` Reads ${scheduleText(w.schedule)}.` : ''}`
                    : 'Not read yet.'}
            </p>
          </div>
        </div>
        <div className="row wrap">
          {!w.connected && connectButton('Connect Whoop', true)}
          {w.status === 'needs_reconnect' && connectButton('Connect again', true)}
          {w.status === 'active' && (
            <button type="button" className="btn" onClick={() => setScheduling(true)}>
              Change schedule
            </button>
          )}
          {w.status === 'active' && (
            <button
              type="button"
              className="btn"
              disabled={!!busy || w.syncing}
              onClick={() =>
                run('sync', async () => {
                  await send('POST', '/whoop/sync', { body: {} });
                  return undefined;
                })
              }
            >
              Sync now
            </button>
          )}
        </div>
      </div>
      {w.connected && w.lastErrorCode && w.status === 'active' && (
        <p className="meta">{ERRORS[w.lastErrorCode] ?? 'The last read didn’t finish. The next read tries again.'}</p>
      )}
      {w.connected && (
        <>
          <hr className="hr" />
          <div className="row between wrap">
            <label className="row wrap">
              <span className="title">Who sees your Whoop readings</span>
              <select
                className="input"
                value={w.visibility}
                disabled={!!busy}
                onChange={(e) => {
                  const visibility = e.target.value;
                  run('visibility', async () => {
                    await send('PUT', '/whoop/visibility', { body: { visibility } });
                    await client.invalidateQueries({ queryKey: ['health.daily'] });
                    return 'Saved';
                  });
                }}
              >
                {VISIBILITY.filter(([v]) => v !== 'adults' || ['owner', 'adult'].includes(me.member.role)).map(
                  ([v, name]) => (
                    <option key={v} value={v}>
                      {name}
                    </option>
                  ),
                )}
              </select>
            </label>
            <div className="row wrap">
              <button type="button" className="link danger" onClick={() => setOff('readings')}>
                Delete Whoop readings
              </button>
              <button type="button" className="link danger" onClick={() => setOff('connection')}>
                Disconnect
              </button>
            </div>
          </div>
        </>
      )}
      {scheduling && w.schedule && (
        <ScheduleDialog
          schedule={w.schedule}
          timeZone={w.timeZone}
          onClose={() => setScheduling(false)}
          onSave={async (schedule) => {
            await send('PUT', '/whoop/schedule', { body: schedule });
            await refresh();
            toast('Saved');
          }}
        />
      )}
      {off === 'readings' && (
        <Confirm
          title="Delete Whoop readings"
          action="Delete"
          onClose={() => setOff(null)}
          onConfirm={async () => {
            await act('health.delete_device_data', { source: 'whoop' });
            await client.invalidateQueries({ queryKey: ['health.daily'] });
            await client.invalidateQueries({ queryKey: ['health.list_workouts'] });
          }}
        >
          Every daily reading and workout Whoop brought in is deleted. While Whoop stays connected, new days keep coming
          in; disconnect first to stop them.
        </Confirm>
      )}
      {off === 'connection' && (
        <Confirm
          title="Disconnect Whoop"
          action="Disconnect"
          onClose={() => setOff(null)}
          onConfirm={async () => {
            await send('DELETE', '/whoop');
            await refresh();
          }}
        >
          New readings stop coming in. What was already read stays here until you delete it.
        </Confirm>
      )}
    </section>
  );
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SyncSchedule } from '@lp/shared';
import { Activity, Watch } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { errorText, send, useAct, useAction, useMe } from '../lib/api.ts';
import { fullDate } from '../lib/format.ts';
import { VISIBILITY, number } from '../lib/health.ts';
import { Confirm, GearButton, Loading, Modal, Problem, SectionHead, Tile, toast } from '../ui.tsx';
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
const duration = (from: string, to: string) => {
  const m = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

/** Workouts a tracker brought in. */
export function Workouts({ memberId }: { memberId: string }) {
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
const HISTORY = 'Reading your whole history. This can take a few minutes…';
const useWhoop = () =>
  useQuery({
    queryKey: ['whoop'],
    queryFn: () => send<WhoopStatus>('GET', '/whoop'),
    // While the history comes in, the page follows it.
    refetchInterval: (q) => (q.state.data?.syncing ? 5000 : false),
  });
/** What the page does as Whoop's state changes: says how connecting went, and shows the readings a read brought. */
function useWhoopEvents(syncing: boolean | undefined) {
  const client = useQueryClient(),
    [params, setParams] = useSearchParams(),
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
  useEffect(() => {
    if (syncing === false) void client.invalidateQueries({ queryKey: ['health.daily'] });
    if (syncing === false) void client.invalidateQueries({ queryKey: ['health.list_workouts'] });
  }, [syncing, client]);
}
/** Runs one change at a time, says how it went, and reads the connection again. */
function useRun() {
  const client = useQueryClient(),
    [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<string | undefined>) => {
    setBusy(true);
    fn()
      .then(
        (m) => m && toast(m),
        (e: unknown) => toast(errorText(e), { bad: true }),
      )
      .finally(() => {
        setBusy(false);
        void client.invalidateQueries({ queryKey: ['whoop'] });
      });
  };
  return { busy, run };
}
function ConnectButton({ text }: { text: string }) {
  const { busy, run } = useRun();
  return (
    <button
      type="button"
      className="btn primary"
      disabled={busy}
      onClick={() =>
        run(async () => {
          location.assign((await send<{ url: string }>('POST', '/whoop/connect', { body: {} })).url);
          return undefined;
        })
      }
    >
      {text}
    </button>
  );
}

/** Above the readings, and only when there is something to do or wait for: the rest is behind the gear. */
export function WhoopNotice() {
  const { data: w } = useWhoop();
  useWhoopEvents(w?.syncing);
  if (!w?.connected) return null;
  const reconnect = w.status === 'needs_reconnect',
    // A failed read is tried again by itself: worth a word only once that has gone on.
    stuck = w.lastErrorCode && w.lastSyncedAt && Date.now() - Date.parse(w.lastSyncedAt) > 2 * 86_400_000;
  if (!reconnect && !stuck && !(w.syncing && !w.backfilled)) return null;
  return (
    <div className="note row between wrap" style={{ alignItems: 'center' }} role="status">
      <span>
        {reconnect
          ? ERRORS['WHOOP_RECONNECT']
          : stuck
            ? `Whoop hasn’t been read since ${new Date(w.lastSyncedAt!).toLocaleString()}. It is still being tried.`
            : HISTORY}
      </span>
      {reconnect && <ConnectButton text="Connect again" />}
    </div>
  );
}
/** The Fitness tab's gear: the person's own Whoop connection. */
export function WhoopGear() {
  const me = useMe(),
    { data: w } = useWhoop(),
    [open, setOpen] = useState(false);
  // With no app to connect through, only the Owner can do anything about it.
  if (w && !w.connected && !w.configured && me.access.settings !== 'all') return null;
  return (
    <>
      <GearButton label="Whoop settings" onClick={() => setOpen(true)} />
      {open && (
        <Modal title="Whoop" onClose={() => setOpen(false)}>
          <WhoopConnection />
        </Modal>
      )}
    </>
  );
}
/** On a page with nothing to show yet, connecting is what there is to do: the connection has the page. */
export function WhoopCard() {
  const { data: w, isPending } = useWhoop();
  useWhoopEvents(w?.syncing);
  return isPending ? null : (
    <section className="card pad">
      <WhoopConnection />
    </section>
  );
}

/** The person's own Whoop: connect, read now, when it is read, who sees it, disconnect. */
function WhoopConnection() {
  const client = useQueryClient(),
    act = useAct(),
    me = useMe(),
    { data: w, error } = useWhoop(),
    { busy, run } = useRun(),
    [off, setOff] = useState<'connection' | 'readings' | null>(null),
    [scheduling, setScheduling] = useState(false);
  if (!w) return error ? <Problem error={error} /> : <Loading />;
  const refresh = () => client.invalidateQueries({ queryKey: ['whoop'] });
  if (!w.connected && !w.configured)
    return (
      <div className="row" style={{ gap: 12 }}>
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
      </div>
    );
  return (
    <div className="stack">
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
                    : HISTORY
                  : w.lastSyncedAt
                    ? `Last read ${new Date(w.lastSyncedAt).toLocaleString()}`
                    : 'Not read yet'}
            </p>
          </div>
        </div>
        {!w.connected && <ConnectButton text="Connect Whoop" />}
        {w.status === 'needs_reconnect' && <ConnectButton text="Connect again" />}
        {w.status === 'active' && (
          <button
            type="button"
            className="btn"
            disabled={busy || w.syncing}
            onClick={() =>
              run(async () => {
                await send('POST', '/whoop/sync', { body: {} });
                return undefined;
              })
            }
          >
            Sync now
          </button>
        )}
      </div>
      {w.lastErrorCode && w.status === 'active' && (
        <p className="meta">{ERRORS[w.lastErrorCode] ?? 'The last read didn’t finish. The next read tries again.'}</p>
      )}
      {w.status === 'active' && w.schedule && (
        <>
          <hr className="hr" />
          <div className="row between wrap">
            <div>
              <p className="title">When it is read</p>
              <p className="meta">Reads {scheduleText(w.schedule)}.</p>
            </div>
            <button type="button" className="btn" onClick={() => setScheduling(true)}>
              Change schedule
            </button>
          </div>
        </>
      )}
      {w.connected && (
        <>
          <hr className="hr" />
          <label className="stack sm">
            <span className="title">Who sees your Whoop readings</span>
            <select
              className="input"
              value={w.visibility}
              disabled={busy}
              onChange={(e) => {
                const visibility = e.target.value;
                run(async () => {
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
          <hr className="hr" />
          <div className="row between wrap">
            <button type="button" className="link danger" onClick={() => setOff('readings')}>
              Delete Whoop readings
            </button>
            <button type="button" className="link danger" onClick={() => setOff('connection')}>
              Disconnect
            </button>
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
    </div>
  );
}

import { useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
import type { SyncSchedule } from '@lp/shared';
import { RefreshCw, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { errorText, send, useAct, useMe } from '../lib/api.ts';
import { VISIBILITY } from '../lib/health.ts';
import { Confirm, GearButton, Loading, Modal, Problem, Tile, toast } from '../ui.tsx';
import { ScheduleDialog, scheduleText } from './tracker-schedule.tsx';

// A person's own connection to a service that brings in health data, the same for each: connect, read now, when it is
// read, who sees it, delete what it brought in, disconnect. What differs is said by a `Tracker`.

/** What GET /api/<path> answers: the signed-in person's own connection. */
interface TrackerStatus {
  /** False where the household has yet to set the service up. Left out by one that needs no setting up. */
  configured?: boolean;
  connected: boolean;
  /** Whether it isn't connected any more, and what it brought in is still here. */
  leftBehind?: boolean;
  status: 'active' | 'needs_reconnect' | null;
  visibility: string;
  lastSyncedAt: string | null;
  /** When anything about the connection last changed, such as a read that ended. */
  changedAt: string | null;
  backfilled: boolean;
  lastErrorCode: string | null;
  connectedAt: string | null;
  syncing: boolean;
  schedule: SyncSchedule | null;
  /** The household's, which the schedule's times are in. */
  timeZone: string;
}
export interface Tracker {
  path: 'whoop' | 'hevy' | 'withings';
  name: string;
  icon: LucideIcon;
  /** What it brings in, to follow "Reads". */
  reads: string;
  /** What deleting its data does. */
  deletes: string;
  history: string;
  errors: Record<string, string>;
  /** Helps to choose when it is read. */
  hint?: string;
  /** Said under who sees it. */
  seenBy?: string;
  /** What disconnecting here leaves to do there. */
  leaves?: string;
  /** The button that connects it, or connects it again. */
  Connect: ComponentType<{ text: string }>;
  /** Shown in place of the connection where the household has yet to set the service up. */
  unready?: ReactNode;
}

/** Whether the page is the person's own, and they may connect a tracker to it. */
export function useConnects(memberId: string): boolean {
  const me = useMe();
  return memberId === me.member.id && (me.access.health === 'all' || me.access.health === 'own');
}
export const useTracker = (t: Pick<Tracker, 'path'>, enabled = true) =>
  useQuery({
    enabled,
    queryKey: [t.path],
    queryFn: () => send<TrackerStatus>('GET', `/${t.path}`),
    // While a read runs, the page follows it.
    refetchInterval: (q) => (q.state.data?.syncing ? (q.state.data.backfilled ? 1500 : 5000) : false),
  });
/** Shows what a read brought in. */
async function seeNew(client: QueryClient) {
  const health = (q: Query) => String(q.queryKey[0]).startsWith('health.');
  // One still waiting for its first answer isn't asked again by itself, and that answer may be from before the read.
  await client.cancelQueries({ predicate: (q) => health(q) && q.isActive() && q.state.data === undefined });
  await client.invalidateQueries({ predicate: health });
}
/**
 * The person's connection, for a page that shows what it brings in, which is kept up to date with each read that ends.
 * Called as the page opens, before it waits for its data: what ends after that is new.
 */
export function useTrackerNews(t: Pick<Tracker, 'path'>, enabled: boolean) {
  const client = useQueryClient(),
    { data: w } = useTracker(t, enabled),
    read = w && !w.syncing ? w.lastSyncedAt : undefined,
    seen = useRef<string | null>(undefined),
    [opened] = useState(() => Date.now());
  useEffect(() => {
    if (!w) return;
    if (seen.current === undefined) {
      seen.current = w.syncing ? null : w.lastSyncedAt;
      // The data was asked for as the page opened, and a read may have ended before this first answer. A minute, for a
      // clock that isn't quite the server's.
      if (read && w.changedAt && Date.parse(w.changedAt) > opened - 60_000) void seeNew(client);
    } else if (read && read !== seen.current) {
      seen.current = read;
      void seeNew(client);
    }
  }, [w, read, client, opened]);
  return w;
}
/** Runs one change at a time, says how it went, and reads the connection again. */
export function useRun(path: string) {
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
        void client.invalidateQueries({ queryKey: [path] });
      });
  };
  return { busy, run };
}

/** Reads the tracker now. Nothing while it isn't connected. */
export function SyncNow({ t }: { t: Tracker }) {
  const { data: w } = useTracker(t),
    { busy, run } = useRun(t.path);
  if (w?.status !== 'active') return null;
  return (
    <button
      type="button"
      className="btn"
      title={w.lastSyncedAt ? `${t.name} was last read ${new Date(w.lastSyncedAt).toLocaleString()}` : undefined}
      disabled={busy || w.syncing}
      onClick={() =>
        run(async () => {
          await send('POST', `/${t.path}/sync`, { body: {} });
          return undefined;
        })
      }
    >
      <RefreshCw aria-hidden />
      {w.syncing ? 'Syncing…' : 'Sync now'}
    </button>
  );
}
/** Above the data, and only when there is something to do or wait for: the rest is behind the gear. */
export function TrackerNotice({ t }: { t: Tracker }) {
  const { data: w } = useTracker(t);
  if (!w?.connected) return null;
  const reconnect = w.status === 'needs_reconnect',
    // A failed read is tried again by itself: worth a word only once that has gone on.
    since = w.lastSyncedAt ?? w.connectedAt,
    stuck = w.lastErrorCode && since && Date.now() - Date.parse(since) > 2 * 86_400_000;
  if (!reconnect && !stuck && !(w.syncing && !w.backfilled)) return null;
  return (
    <div className="note row between wrap" style={{ alignItems: 'center' }} role="status">
      <span>
        {reconnect
          ? (t.errors[w.lastErrorCode ?? ''] ?? `${t.name} needs connecting again.`)
          : stuck
            ? `${t.name} hasn’t been read since ${new Date(since).toLocaleString()}. It is still being tried.`
            : t.history}
      </span>
      {reconnect && <t.Connect text="Connect again" />}
    </div>
  );
}
/** A tab's gear: the person's own connection. */
export function TrackerGear({ t }: { t: Tracker }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <GearButton label={`${t.name} settings`} onClick={() => setOpen(true)} />
      {open && (
        <Modal title={t.name} onClose={() => setOpen(false)}>
          <Connection t={t} />
        </Modal>
      )}
    </>
  );
}
/** On a page with nothing to show yet, connecting is what there is to do: the connection has the page. */
export function TrackerCard({ t }: { t: Tracker }) {
  return (
    <section className="card pad">
      <Connection t={t} />
    </section>
  );
}

function Connection({ t }: { t: Tracker }) {
  const client = useQueryClient(),
    act = useAct(),
    me = useMe(),
    { data: w, error } = useTracker(t),
    { busy, run } = useRun(t.path),
    [off, setOff] = useState<'connection' | 'readings' | null>(null),
    [scheduling, setScheduling] = useState(false);
  if (!w) return error ? <Problem error={error} /> : <Loading />;
  const refresh = () => client.invalidateQueries({ queryKey: [t.path] });
  if (!w.connected && w.configured === false) return <>{t.unready}</>;
  return (
    <div className="stack">
      <div className="row between wrap">
        <div className="row" style={{ gap: 12 }}>
          <Tile icon={t.icon} tint={w.status === 'needs_reconnect' ? 'rose' : w.connected ? 'green' : 'quiet'} />
          <div>
            <p className="strong">
              {!w.connected
                ? t.name
                : w.status === 'needs_reconnect'
                  ? `${t.name} needs connecting again`
                  : `${t.name} connected`}
            </p>
            <p className="meta" role="status">
              {!w.connected
                ? `Reads ${t.reads}, every hour unless you change it.`
                : w.syncing
                  ? w.backfilled
                    ? 'Reading what is new…'
                    : t.history
                  : w.lastSyncedAt
                    ? `Last read ${new Date(w.lastSyncedAt).toLocaleString()}`
                    : 'Not read yet'}
            </p>
          </div>
        </div>
        {!w.connected && <t.Connect text={`Connect ${t.name}`} />}
        {w.status === 'needs_reconnect' && <t.Connect text="Connect again" />}
        <SyncNow t={t} />
      </div>
      {w.lastErrorCode && w.status === 'active' && (
        <p className="meta">{t.errors[w.lastErrorCode] ?? 'The last read didn’t finish. The next read tries again.'}</p>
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
            <span className="title">Who sees what {t.name} brings in</span>
            <select
              className="input"
              value={w.visibility}
              disabled={busy}
              onChange={(e) => {
                const visibility = e.target.value;
                run(async () => {
                  await send('PUT', `/${t.path}/visibility`, { body: { visibility } });
                  await seeNew(client);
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
            {t.seenBy && <span className="meta">{t.seenBy}</span>}
          </label>
          <hr className="hr" />
          <div className="row between wrap">
            <button type="button" className="link danger" onClick={() => setOff('readings')}>
              Delete what {t.name} brought in
            </button>
            <button type="button" className="link danger" onClick={() => setOff('connection')}>
              Disconnect
            </button>
          </div>
        </>
      )}
      {w.leftBehind && (
        <button type="button" className="link danger" onClick={() => setOff('readings')}>
          Delete what {t.name} brought in
        </button>
      )}
      {scheduling && w.schedule && (
        <ScheduleDialog
          name={t.name}
          hint={t.hint}
          schedule={w.schedule}
          timeZone={w.timeZone}
          onClose={() => setScheduling(false)}
          onSave={async (schedule) => {
            await send('PUT', `/${t.path}/schedule`, { body: schedule });
            await refresh();
            toast('Saved');
          }}
        />
      )}
      {off === 'readings' && (
        <Confirm
          title={`Delete what ${t.name} brought in`}
          action="Delete"
          onClose={() => setOff(null)}
          onConfirm={async () => {
            await act('health.delete_device_data', { source: t.path });
            await refresh();
          }}
        >
          {t.deletes}
          {w.connected && ` While ${t.name} stays connected, new ones keep coming in; disconnect first to stop them.`}
        </Confirm>
      )}
      {off === 'connection' && (
        <Confirm
          title={`Disconnect ${t.name}`}
          action="Disconnect"
          onClose={() => setOff(null)}
          onConfirm={async () => {
            await send('DELETE', `/${t.path}`);
            await refresh();
          }}
        >
          Nothing new comes in. What was already read stays here until you delete it. {t.leaves}
        </Confirm>
      )}
    </div>
  );
}

import { Watch } from 'lucide-react';
import { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router';
import { send, useMe } from '../lib/api.ts';
import { Tile, toast } from '../ui.tsx';
import { TrackerCard, TrackerGear, TrackerNotice, useRun, useTracker, type Tracker } from './tracker.tsx';

const OUTCOME: Record<string, [string, boolean]> = {
  connected: ['Whoop is connected. Your history is being read now, which can take a few minutes.', false],
  declined: ['Whoop was not connected: the request was declined.', true],
  taken: ['That Whoop account is already connected for someone else here.', true],
  failed: ['Whoop could not be connected. Try again, and allow every permission it asks for.', true],
};
/** Says how connecting went, once, when Whoop sends the person back. */
function useOutcome() {
  const [params, setParams] = useSearchParams(),
    outcome = params.get('whoop');
  useEffect(() => {
    const o = outcome && OUTCOME[outcome];
    if (!o) return;
    toast(o[0], { bad: o[1] });
    setParams(
      (x) => {
        x.delete('whoop');
        return x;
      },
      { replace: true },
    );
  }, [outcome, setParams]);
}
function Connect({ text }: { text: string }) {
  const { busy, run } = useRun('whoop');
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
function Unready() {
  const me = useMe();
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
}
const WHOOP: Tracker = {
  path: 'whoop',
  name: 'Whoop',
  icon: Watch,
  reads: 'your recovery, sleep, strain and workouts',
  deletes: 'Every daily reading and workout Whoop brought in is deleted.',
  history: 'Reading your whole history. This can take a few minutes…',
  errors: {
    WHOOP_RECONNECT: 'Whoop stopped accepting this server’s access. Connect again to keep readings coming.',
    WHOOP_UNAVAILABLE: 'Whoop didn’t answer the last time. The next read tries again.',
    WHOOP_REFUSED: 'Whoop refused the last read. The next read tries again.',
  },
  hint: 'Whoop scores a night some time after you wake, so a morning time works best a little later than that.',
  Connect,
  unready: <Unready />,
};

export function WhoopNotice() {
  useOutcome();
  return <TrackerNotice t={WHOOP} />;
}
/** The Fitness tab's gear: the person's own Whoop connection. */
export function WhoopGear() {
  const me = useMe(),
    { data: w } = useTracker(WHOOP);
  // With no app to connect through, only the Owner can do anything about it.
  if (w && !w.connected && !w.configured && me.access.settings !== 'all') return null;
  return <TrackerGear t={WHOOP} />;
}
export function WhoopCard() {
  useOutcome();
  return <TrackerCard t={WHOOP} />;
}

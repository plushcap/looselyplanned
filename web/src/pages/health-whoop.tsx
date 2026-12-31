import { Watch } from 'lucide-react';
import { SignIn, SignInGear, Unready, useOutcome } from './tracker-oauth.tsx';
import { TrackerCard, TrackerNotice, type Tracker } from './tracker.tsx';

const named = { path: 'whoop', name: 'Whoop', icon: Watch } as const;
const WHOOP: Tracker = {
  ...named,
  reads: 'your recovery, sleep, strain and workouts',
  deletes: 'Every daily reading and workout Whoop brought in is deleted.',
  history: 'Reading your whole history. This can take a few minutes…',
  errors: {
    WHOOP_RECONNECT: 'Whoop stopped accepting this server’s access. Connect again to keep readings coming.',
    WHOOP_UNAVAILABLE: 'Whoop didn’t answer the last time. The next read tries again.',
    WHOOP_REFUSED: 'Whoop refused the last read. The next read tries again.',
  },
  hint: 'Whoop scores a night some time after you wake, so a morning time works best a little later than that.',
  Connect: ({ text }) => <SignIn path="whoop" text={text} />,
  unready: <Unready {...named} brings="Whoop readings" />,
};

export function WhoopNotice() {
  useOutcome(named);
  return <TrackerNotice t={WHOOP} />;
}
/** The Activity tab's gear: the person's own Whoop connection. */
export const WhoopGear = () => <SignInGear t={WHOOP} />;
export function WhoopCard() {
  useOutcome(named);
  return <TrackerCard t={WHOOP} />;
}

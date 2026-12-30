import { Weight } from 'lucide-react';
import { SignIn, Unready } from './tracker-oauth.tsx';
import type { Tracker } from './tracker.tsx';

const named = { path: 'withings', name: 'Withings', icon: Weight } as const;
export const WITHINGS: Tracker = {
  ...named,
  reads: 'your weight and body composition',
  deletes:
    'Every weigh-in Withings brought in is deleted here, and nothing in Withings itself. The last 30 days come back with the next read, unless you disconnect first.',
  history: 'Reading every weigh-in you have made. This can take a few minutes…',
  errors: {
    WITHINGS_RECONNECT: 'Withings stopped accepting this server’s access. Connect again to keep weigh-ins coming.',
    WITHINGS_UNAVAILABLE: 'Withings didn’t answer the last time. The next read tries again.',
  },
  seenBy: 'Assistants never see it, whatever you choose here.',
  leaves: 'To take this app off your Withings account too, remove it in the Withings app.',
  Connect: ({ text }) => <SignIn path="withings" text={text} />,
  unready: <Unready {...named} brings="weigh-ins" />,
};

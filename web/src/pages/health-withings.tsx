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
    WITHINGS_APP_REFUSED:
      'Withings didn’t accept this server’s app. The Owner can check its client ID and secret in Settings.',
    WITHINGS_UNAVAILABLE: 'Withings didn’t answer the last time. The next read tries again.',
  },
  hint: 'A weigh-in from the last 30 days that you delete in Withings goes here too. For older ones, disconnect and connect again. If you delete all of them there, delete them here too.',
  seenBy: 'Everyone in the household sees it. Assistants never do.',
  leaves: 'To take this app off your Withings account too, remove it in the Withings app.',
  Connect: ({ text }) => <SignIn path="withings" text={text} />,
  unready: <Unready {...named} brings="weigh-ins" />,
};

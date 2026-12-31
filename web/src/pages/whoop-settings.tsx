import { Watch } from 'lucide-react';
import { AppSettings } from './tracker-oauth.tsx';

/** Settings › Whoop. */
export default function WhoopSettings() {
  return (
    <AppSettings
      path="whoop"
      name="Whoop"
      icon={Watch}
      sub="Brings each wearer’s recovery, sleep, strain and workouts into Fitness. Each person connects their own account with the gear on its Activity tab, and chooses when it is read."
      intro="In the Whoop developer dashboard, create an app with every read scope, add this as its redirect URL, then copy its client ID and secret here."
    />
  );
}

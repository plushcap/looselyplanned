import { Weight } from 'lucide-react';
import { AppSettings } from './tracker-oauth.tsx';

/** Settings › Withings. */
export default function WithingsSettings() {
  return (
    <AppSettings
      path="withings"
      name="Withings"
      icon={Weight}
      sub="Brings each person’s weight and body composition into Health. Each person connects their own account in Health, Body, and chooses when it is read."
      intro="In the Withings developer dashboard, create an app of the type Public API integration, add this as its callback URL, then copy its client ID and secret here."
    />
  );
}

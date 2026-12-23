import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Send } from 'lucide-react';
import { useState } from 'react';
import { errorText } from '../lib/api.ts';
import { install, pushState, testPush, turnOffPush, turnOnPush, useInstall, type PushState } from '../lib/device.ts';
import { SectionHead, toast } from '../ui.tsx';

const STEPS = {
  apple: [
    'Open this page in Safari.',
    'Tap Share. In newer versions it is behind the ••• button.',
    'Tap Add to Home Screen. If you don’t see it, tap More or scroll down.',
    'Tap Add, then open Planned from your Home Screen, and sign in if it asks.',
  ],
  android: [
    'Open this page in Chrome.',
    'Tap the ⋮ menu, then Install app or Add to Home screen.',
    'Open Planned from your Home screen.',
  ],
};
const PUSH_TEXT: Record<PushState, string> = {
  on: 'Reminders and agents’ requests come to this device.',
  off: 'Get reminders and agents’ requests here, even when the app is closed.',
  blocked: 'Blocked for this app. Allow notifications for it in your device’s or browser’s settings, then come back.',
  'install-first': 'On an iPhone or iPad, add the app to your Home Screen first. Then turn them on there.',
  unsupported: 'This browser can’t get notifications.',
};

/** Installing the app here, and whether this device gets notifications. */
export function ThisDevice() {
  const how = useInstall(),
    client = useQueryClient(),
    { data: push, error } = useQuery({ queryKey: ['push-state'], queryFn: pushState, staleTime: 0, retry: false }),
    [busy, setBusy] = useState(false);
  const work = async (fn: () => Promise<void>, done: string): Promise<void> => {
    setBusy(true);
    try {
      await fn();
      toast(done);
    } catch (e) {
      toast(errorText(e), { bad: true });
    }
    await client.invalidateQueries({ queryKey: ['push-state'] });
    setBusy(false);
  };
  const steps = how === 'apple' || how === 'android' ? STEPS[how] : null;
  return (
    <section className="stack">
      <SectionHead title="This device" />
      <div className="card list flush">
        {(how === 'offer' || steps) && (
          <div className="wrap">
            <div className="grow">
              <span className="title">Install the app</span>
              <span className="meta">It opens from its own icon, full screen, like any other app.</span>
              {steps && (
                <ol className="steps">
                  {steps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
              )}
            </div>
            {how === 'offer' && (
              <button type="button" className="btn primary" onClick={() => void install()}>
                <Download aria-hidden />
                Install
              </button>
            )}
          </div>
        )}
        <div>
          <label className="grow" htmlFor="push-here">
            <span className="title">Notifications</span>
            <span className="meta">{push ? PUSH_TEXT[push] : error ? errorText(error) : 'Checking this device.'}</span>
          </label>
          {(push === 'on' || push === 'off') && (
            <input
              id="push-here"
              type="checkbox"
              role="switch"
              className="switch"
              disabled={busy}
              checked={push === 'on'}
              onChange={(e) =>
                void (e.target.checked
                  ? work(turnOnPush, 'This device gets notifications now')
                  : work(turnOffPush, 'Notifications are off on this device'))
              }
            />
          )}
        </div>
        {push === 'on' && (
          <div>
            <span className="grow meta">Check that they arrive.</span>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void work(testPush, 'Sent. It should show in a few seconds.')}
            >
              <Send aria-hidden />
              Send a test
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

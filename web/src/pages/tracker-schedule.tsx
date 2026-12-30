import { SYNC_EVERY, SYNC_TIMES_MAX, type SyncSchedule } from '@lp/shared';
import { Plus, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { clock } from '../lib/format.ts';
import { Choose } from '../picker.tsx';
import { Modal, Problem } from '../ui.tsx';

const every = (minutes: number): string =>
  minutes < 60 ? `every ${minutes} minutes` : minutes === 60 ? 'every hour' : `every ${minutes / 60} hours`;
const capital = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
/** A schedule in words, to follow "Reads": "every 6 hours, and at 7:00 am and 9:30 pm". */
export function scheduleText({ everyMinutes, times }: SyncSchedule): string {
  const at = times.length ? `at ${new Intl.ListFormat('en-US').format(times.map(clock))}` : '';
  if (everyMinutes === null) return `${at} each day`;
  return at ? `${every(everyMinutes)}, and ${at}` : every(everyMinutes);
}

/** When a person's tracker is read by itself: every so often, at set times, or both. */
export function ScheduleDialog({
  name,
  hint,
  schedule,
  timeZone,
  onSave,
  onClose,
}: {
  name: string;
  /** What helps to choose a time, after the time zone. */
  hint?: string | undefined;
  schedule: SyncSchedule;
  timeZone: string;
  onSave: (s: SyncSchedule) => Promise<unknown>;
  onClose: () => void;
}) {
  const id = useId(),
    nextKey = useRef(schedule.times.length),
    [everyMinutes, setEvery] = useState(String(schedule.everyMinutes ?? '')),
    // Each keeps its key while others are removed, so what is typed stays in its own box.
    [times, setTimes] = useState(schedule.times.map((value, key) => ({ key, value }))),
    [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  return (
    <Modal title={`When ${name} is read`} narrow onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          setBusy(true);
          onSave({ everyMinutes: everyMinutes ? Number(everyMinutes) : null, times: times.map((t) => t.value) })
            .then(onClose, setError)
            .finally(() => setBusy(false));
        }}
      >
        <div className="fields">
          <div className="field">
            <label htmlFor={id}>How often</label>
            <Choose
              id={id}
              label="How often"
              options={[...SYNC_EVERY.map((m) => [String(m), capital(every(m))] as const), ['', 'Only at set times']]}
              value={everyMinutes}
              onChange={setEvery}
            />
          </div>
          <fieldset className="field" aria-describedby={`${id}-h`}>
            <legend>{everyMinutes ? 'Also at these times' : 'At these times'}</legend>
            <div className="stack sm">
              {times.map((t, i) => (
                <div key={t.key} className="row">
                  <input
                    className="input"
                    type="time"
                    required
                    aria-label={`Time ${i + 1}`}
                    value={t.value}
                    onChange={(e) =>
                      setTimes(times.map((x) => (x.key === t.key ? { ...x, value: e.target.value } : x)))
                    }
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove time ${i + 1}`}
                    onClick={() => setTimes(times.filter((x) => x.key !== t.key))}
                  >
                    <X aria-hidden />
                  </button>
                </div>
              ))}
              {times.length < SYNC_TIMES_MAX && (
                <div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setTimes([...times, { key: nextKey.current++, value: '' }])}
                  >
                    <Plus aria-hidden />
                    Add a time
                  </button>
                </div>
              )}
            </div>
            <p className="help" id={`${id}-h`}>
              In the household’s time zone, {timeZone.replaceAll('_', ' ')}.{hint && ` ${hint}`}
            </p>
          </fieldset>
        </div>
        {error !== null && <Problem error={error} />}
        <div className="dlg-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy}>
            {busy ? 'One moment…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

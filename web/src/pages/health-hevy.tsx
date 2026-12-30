import { useQueryClient } from '@tanstack/react-query';
import { Dumbbell } from 'lucide-react';
import { useState } from 'react';
import { send } from '../lib/api.ts';
import { FormDialog, toast } from '../ui.tsx';
import type { Tracker } from './tracker.tsx';

/** Asks for the key Hevy gives a person for their own account. */
function Connect({ text }: { text: string }) {
  const client = useQueryClient(),
    [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn primary" onClick={() => setOpen(true)}>
        {text}
      </button>
      {open && (
        <FormDialog
          title="Connect Hevy"
          narrow
          submit="Connect"
          onClose={() => setOpen(false)}
          intro={
            <>
              Hevy gives each person with Hevy Pro a key of their own. Copy yours from{' '}
              <a href="https://hevy.com/settings?developer" target="_blank" rel="noreferrer">
                Hevy’s developer settings
              </a>{' '}
              and paste it here. Workouts are only ever read: nothing in Hevy is changed.
            </>
          }
          fields={[
            {
              name: 'key',
              label: 'Hevy API key',
              type: 'password',
              autoComplete: 'off',
              required: true,
              max: 200,
              help: 'It is kept encrypted, and not shown again.',
            },
          ]}
          onSubmit={async (v) => {
            await send('POST', '/hevy/connect', { body: { key: String(v['key']).trim() } });
            await client.invalidateQueries({ queryKey: ['hevy'] });
            toast('Hevy is connected. Your workouts are being read now.');
          }}
        />
      )}
    </>
  );
}
export const HEVY: Tracker = {
  path: 'hevy',
  name: 'Hevy',
  icon: Dumbbell,
  reads: 'your workouts, with every exercise and set',
  deletes: 'Every workout, exercise and set Hevy brought in is deleted here, and nothing in Hevy itself.',
  history: 'Reading all your workouts from Hevy. This can take a few minutes…',
  errors: {
    HEVY_RECONNECT: 'Hevy stopped accepting your key. Connect again with a new one to keep workouts coming.',
    HEVY_UNAVAILABLE: 'Hevy didn’t answer the last time. The next read tries again.',
    HEVY_REFUSED: 'Hevy refused the last read. The next read tries again.',
  },
  Connect,
};

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Watch } from 'lucide-react';
import { useState } from 'react';
import { send } from '../lib/api.ts';
import { FormDialog, Loading, Problem, SectionHead } from '../ui.tsx';

interface WhoopApp {
  configured: boolean;
  clientId: string | null;
  redirectUri: string;
  people: { name: string; status: string; lastSyncedAt: string | null }[];
}

/** Settings › Whoop: the household's Whoop app, which each person connects their own account through. The Owner's alone. */
export default function WhoopSettings() {
  const client = useQueryClient(),
    { data: s, error } = useQuery({ queryKey: ['whoop-app'], queryFn: () => send<WhoopApp>('GET', '/whoop/app') }),
    [open, setOpen] = useState(false);
  if (!s) return error ? <Problem error={error} /> : <Loading />;
  return (
    <section className="stack">
      <SectionHead
        title="Whoop"
        sub="Brings each wearer’s recovery, sleep, strain and workouts into Health. Each person connects their own account with the gear in Health, Fitness, and chooses when it is read."
      />
      <div className="card pad stack">
        <div className="row between wrap">
          <div className="row" style={{ gap: 12 }}>
            <Watch aria-hidden />
            <div>
              <p className="strong">{s.configured ? 'Whoop app saved' : 'Not set up'}</p>
              <p className="meta">
                {s.configured ? `Client ID ${s.clientId}` : 'Needs an app of your own in the Whoop developer dashboard'}
              </p>
            </div>
          </div>
          <button type="button" className={`btn ${s.configured ? '' : 'primary'}`} onClick={() => setOpen(true)}>
            {s.configured ? 'Change app' : 'Set up'}
          </button>
        </div>
        {s.people.length > 0 && (
          <>
            <hr className="hr" />
            <ul className="stack sm">
              {s.people.map((p) => (
                <li key={p.name} className="row between wrap">
                  <span className="strong">{p.name}</span>
                  <span className="meta">
                    {p.status === 'needs_reconnect'
                      ? 'Needs connecting again'
                      : p.lastSyncedAt
                        ? `Last read ${new Date(p.lastSyncedAt).toLocaleString()}`
                        : 'Connected, not read yet'}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {open && (
        <FormDialog
          title="Whoop app"
          submit="Save"
          onClose={() => setOpen(false)}
          initial={{ clientId: s.clientId }}
          intro={
            <>
              In the Whoop developer dashboard, create an app with every read scope, add this as its redirect URL, then
              copy its client ID and secret here.
              <span className="note mono" style={{ marginTop: 12 }}>
                {s.redirectUri}
              </span>
            </>
          }
          fields={[
            { name: 'clientId', label: 'Client ID', required: true },
            {
              name: 'clientSecret',
              label: 'Client secret',
              type: 'password',
              required: !s.configured,
              help: s.configured ? 'Leave empty to keep the saved one.' : undefined,
            },
          ]}
          onSubmit={async (v) => {
            await send('PUT', '/whoop/app', {
              body: {
                clientId: String(v['clientId']).trim(),
                ...(v['clientSecret'] ? { clientSecret: v['clientSecret'] } : {}),
              },
            });
            await client.invalidateQueries({ queryKey: ['whoop-app'] });
            await client.invalidateQueries({ queryKey: ['whoop'] });
          }}
        />
      )}
    </section>
  );
}

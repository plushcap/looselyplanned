import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HousePlug } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { refresh, send } from '../lib/api.ts';
import { carPath } from '../lib/autos.ts';
import { ago, plural } from '../lib/format.ts';
import { Confirm, FormDialog, Loading, Problem, SectionHead, toast } from '../ui.tsx';

interface Status {
  url: string | null;
  cars: { id: string; name: string; haEntity: string | null; haCheckedAt: string | null; haProblem: string | null }[];
}
/** Settings › Home Assistant: where cars' mileage is read from. The Owner's alone. */
export default function HomeAssistantSettings() {
  const client = useQueryClient(),
    { data: s, error } = useQuery({
      queryKey: ['home-assistant'],
      queryFn: () => send<Status>('GET', '/home-assistant', { read: true }),
    }),
    [open, setOpen] = useState<'edit' | 'remove' | null>(null),
    close = () => setOpen(null),
    again = () => Promise.all([client.invalidateQueries({ queryKey: ['home-assistant'] }), refresh()]);
  if (!s) return error ? <Problem error={error} /> : <Loading />;
  return (
    <section className="stack">
      <SectionHead
        title="Home Assistant"
        sub="Reads your cars’ mileage from Home Assistant every few hours. It is only ever read: nothing there is changed."
      />
      <div className="card pad stack">
        <div className="row between wrap">
          <div className="row" style={{ gap: 12 }}>
            <HousePlug aria-hidden />
            <div>
              <p className="strong">{s.url ?? 'Not set up'}</p>
              <p className="meta">
                {s.url
                  ? s.cars.length
                    ? `Gives the mileage of ${plural(s.cars.length, 'car')}`
                    : 'No car uses it yet. Choose it with the gear on a car’s Maintenance tab.'
                  : 'Until it is, mileage is typed in by hand.'}
              </p>
            </div>
          </div>
          <div className="row wrap">
            <button type="button" className={`btn ${s.url ? '' : 'primary'}`} onClick={() => setOpen('edit')}>
              {s.url ? 'Change' : 'Set up'}
            </button>
            {s.url && (
              <button type="button" className="btn" onClick={() => setOpen('remove')}>
                Remove
              </button>
            )}
          </div>
        </div>
        {s.cars.length > 0 && (
          <>
            <hr className="hr" />
            <ul className="stack sm">
              {s.cars.map((c) => (
                <li key={c.id}>
                  <span className="row between wrap">
                    <Link className="strong" to={carPath(c.id)}>
                      {c.name}
                    </Link>
                    <span className="meta">
                      {c.haCheckedAt ? `Asked ${ago(c.haCheckedAt).toLowerCase()}` : 'Not asked yet'}
                    </span>
                  </span>
                  <span className={`meta ${c.haProblem ? 'warning' : ''}`}>{c.haProblem ?? c.haEntity}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {open === 'edit' && (
        <FormDialog
          title="Home Assistant"
          submit="Check and save"
          onClose={close}
          initial={{ url: s.url ?? '' }}
          intro="In Home Assistant, open your profile, then Security, and create a long-lived access token. One from a user who isn’t an administrator is enough, and can do less if it ever gets out."
          fields={[
            {
              name: 'url',
              label: 'Address',
              required: true,
              max: 500,
              placeholder: 'http://homeassistant.local:8123',
              help: 'As this server reaches it. If a name doesn’t work, use its IP address.',
            },
            {
              name: 'token',
              label: 'Access token',
              type: 'password',
              max: 2000,
              autoComplete: 'off',
              required: !s.url,
              ...(s.url ? { help: 'Leave empty to keep the saved one, unless you change the address.' } : {}),
            },
          ]}
          onSubmit={async (v) => {
            const { found } = await send<{ found: number }>('PUT', '/home-assistant', {
              body: { url: String(v['url']).trim(), ...(v['token'] ? { token: String(v['token']).trim() } : {}) },
            });
            await again();
            toast(
              found
                ? `Connected. It has ${plural(found, 'odometer')}: choose each car’s with the gear on its Maintenance tab.`
                : 'Connected, but nothing there looks like an odometer yet.',
            );
          }}
        />
      )}
      {open === 'remove' && (
        <Confirm
          title="Remove Home Assistant"
          action="Remove"
          onClose={close}
          onConfirm={async () => {
            await send('DELETE', '/home-assistant');
            await again();
          }}
        >
          The saved token is deleted. Cars keep the mileage they have, and are typed in by hand from then on.
        </Confirm>
      )}
    </section>
  );
}

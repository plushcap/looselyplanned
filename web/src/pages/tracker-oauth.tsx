import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { send, useMe } from '../lib/api.ts';
import { FormDialog, Loading, Problem, SectionHead, Tile, toast } from '../ui.tsx';
import { TrackerGear, useRun, useTracker, type Tracker } from './tracker.tsx';

// What a tracker a person signs in to has besides the rest (`tracker.tsx`): the household's app registration, which the
// Owner saves in Settings, the way to the service and back, and what is shown until there is an app.

type Named = Pick<Tracker, 'path' | 'name' | 'icon'>;

/** Says how connecting went, once, when the service sends the person back. */
export function useOutcome({ path, name }: Named) {
  const [params, setParams] = useSearchParams(),
    outcome = params.get(path);
  useEffect(() => {
    const said: Record<string, [string, boolean]> = {
      connected: [`${name} is connected. Your history is being read now, which can take a few minutes.`, false],
      declined: [`${name} was not connected: the request was declined.`, true],
      taken: [`That ${name} account is already connected for someone else here.`, true],
      failed: [`${name} could not be connected. Try again, and allow every permission it asks for.`, true],
    };
    const o = outcome && Object.hasOwn(said, outcome) && said[outcome];
    if (!o) return;
    toast(o[0], { bad: o[1] });
    setParams(
      (x) => {
        x.delete(path);
        return x;
      },
      { replace: true },
    );
  }, [outcome, setParams, path, name]);
}
/** Off to the service, to sign in there and come back. */
export function SignIn({ path, text }: { path: Tracker['path']; text: string }) {
  const { busy, run } = useRun(path);
  return (
    <button
      type="button"
      className="btn primary"
      disabled={busy}
      onClick={() =>
        run(async () => {
          location.assign((await send<{ url: string }>('POST', `/${path}/connect`, { body: {} })).url);
          return undefined;
        })
      }
    >
      {text}
    </button>
  );
}
/** `brings` is what comes in from it: "Whoop readings". */
export function Unready({ path, name, icon, brings }: Named & { brings: string }) {
  const me = useMe();
  return (
    <div className="row" style={{ gap: 12 }}>
      <Tile icon={icon} />
      <p className="meta">
        {me.access.settings === 'all' ? (
          <>
            To bring in {brings}, add a {name} app in <Link to={`/settings/${path}`}>Settings › {name}</Link> first.
          </>
        ) : (
          `${brings.charAt(0).toUpperCase()}${brings.slice(1)} can come in here once the Owner sets up ${name} in Settings.`
        )}
      </p>
    </div>
  );
}
/** The gear of a tab it feeds: nothing where there is no app to connect through, and only the Owner can do something about it. */
export function SignInGear({ t }: { t: Tracker }) {
  const me = useMe(),
    { data: w } = useTracker(t);
  if (w && !w.connected && !w.configured && me.access.settings !== 'all') return null;
  return <TrackerGear t={t} />;
}

interface AppStatus {
  configured: boolean;
  clientId: string | null;
  redirectUri: string;
  people: { name: string; status: string; lastSyncedAt: string | null }[];
}
/** The service's page in Settings: the household's app, which each person connects their own account through. The Owner's alone. */
export function AppSettings({
  path,
  name,
  icon: Icon,
  sub,
  intro,
}: Named & {
  sub: string;
  /** How to make the app there, above the address to give it. */
  intro: string;
}) {
  const client = useQueryClient(),
    { data: s, error } = useQuery({
      queryKey: [`${path}-app`],
      queryFn: () => send<AppStatus>('GET', `/${path}/app`),
    }),
    [open, setOpen] = useState(false);
  if (!s) return error ? <Problem error={error} /> : <Loading />;
  return (
    <section className="stack">
      <SectionHead title={name} sub={sub} />
      <div className="card pad stack">
        <div className="row between wrap">
          <div className="row" style={{ gap: 12 }}>
            <Icon aria-hidden />
            <div>
              <p className="strong">{s.configured ? `${name} app saved` : 'Not set up'}</p>
              <p className="meta">
                {s.configured
                  ? `Client ID ${s.clientId}`
                  : `Needs an app of your own in the ${name} developer dashboard`}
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
          title={`${name} app`}
          submit="Save"
          onClose={() => setOpen(false)}
          initial={{ clientId: s.clientId }}
          intro={
            <>
              {intro}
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
            await send('PUT', `/${path}/app`, {
              body: {
                clientId: String(v['clientId']).trim(),
                ...(v['clientSecret'] ? { clientSecret: v['clientSecret'] } : {}),
              },
            });
            await client.invalidateQueries({ queryKey: [`${path}-app`] });
            await client.invalidateQueries({ queryKey: [path] });
          }}
        />
      )}
    </section>
  );
}

import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fingerprint, KeyRound, ShieldCheck } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { encode } from 'uqr';
import { Brand } from '../app.tsx';
import { ApiError, reauth, send, tellOtherTabs, useMe, type SignedOut, errorText } from '../lib/api.ts';
import { saveText } from '../lib/age.ts';
import { ago } from '../lib/format.ts';
import { Avatar, Confirm, Form, FormDialog, Loading, Modal, Problem, toast, type FieldSpec } from '../ui.tsx';

const cancelled = (e: unknown): unknown =>
  e instanceof Error && e.name === 'NotAllowedError'
    ? new Error('The passkey wasn’t used. Try again, or sign in another way.')
    : e;
async function provePasskey(path: '/sign-in/passkey' | '/reauth/passkey'): Promise<void> {
  const { challengeId, options } = await send<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>(
    'POST',
    `${path}/options`,
    { body: {} },
  );
  const response = await startAuthentication({ optionsJSON: options }).catch((e: unknown) => {
    throw cancelled(e);
  });
  await send('POST', path, { body: { challengeId, response } });
}
export async function addPasskey(label: string): Promise<void> {
  const { challengeId, options } = await send<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>(
    'POST',
    '/security/passkeys/options',
    { body: {} },
  );
  const response = await startRegistration({ optionsJSON: options }).catch((e: unknown) => {
    throw cancelled(e);
  });
  await send('POST', '/security/passkeys', { body: { challengeId, response, label } });
}
const Page = ({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) => {
  useEffect(() => {
    document.title = `${title} · Loosely Planned`;
  }, [title]);
  return (
    <main className="gate">
      <div>
        <Brand />
        <div className="band sunset" aria-hidden />
        <div>
          <h1>{title}</h1>
          {sub && <p className="muted">{sub}</p>}
        </div>
        {children}
      </div>
    </main>
  );
};
const newPassword: FieldSpec = {
  name: 'password',
  label: 'Password',
  type: 'password',
  required: true,
  autoComplete: 'new-password',
  help: 'At least 12 characters. A few unrelated words work well.',
};
const username: FieldSpec = {
  name: 'username',
  label: 'Username',
  required: true,
  autoComplete: 'username',
  max: 64,
  help: 'Letters, numbers, dots, dashes and underscores.',
};

/** A button that shows what went wrong under it. */
function Go({
  children,
  run,
  className = 'btn full',
}: {
  children: ReactNode;
  run: () => Promise<unknown>;
  className?: string;
}) {
  const [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          run()
            .catch(setError)
            .finally(() => setBusy(false));
        }}
      >
        {children}
      </button>
      {error !== null && <Problem error={error} />}
    </>
  );
}
export function Gate({ session }: { session: SignedOut }) {
  const client = useQueryClient(),
    { pathname, hash } = useLocation(),
    go = useNavigate();
  const [needsCode, setNeedsCode] = useState(false),
    [kid, setKid] = useState<SignedOut['kids'][number] | null>(null);
  // The invitation is in the fragment, which browsers never send to a server.
  const [invitation] = useState(() => (pathname === '/join' ? hash.slice(1) : ''));
  const enter = async () => {
    client.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
    await client.invalidateQueries({ queryKey: ['session'] });
    tellOtherTabs();
    if (pathname === '/join') await go('/', { replace: true });
  };
  if (session.needsSetup)
    return (
      <Page title="Set up your household" sub="Run scripts/setup-code.sh on the server for the setup code.">
        <div className="card">
          <Form
            full
            submit="Set it up"
            initial={{ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }}
            onSubmit={async (v) => {
              await send('POST', '/setup', { body: v });
              await enter();
            }}
            fields={[
              { name: 'code', label: 'Setup code', required: true },
              { name: 'household', label: 'Household name', required: true, placeholder: 'The Parkers', max: 100 },
              { name: 'name', label: 'Your first name', required: true, autoComplete: 'given-name', max: 60 },
              { name: 'timeZone', label: 'Time zone', required: true },
              username,
              newPassword,
            ]}
          />
        </div>
      </Page>
    );
  if (invitation)
    return (
      <Page title="Join your household" sub="Choose how you will sign in.">
        <div className="card">
          <Form
            full
            submit="Join"
            fields={[username, newPassword]}
            onSubmit={async (v) => {
              await send('POST', '/join', { body: { ...v, token: invitation } });
              await enter();
            }}
          />
        </div>
      </Page>
    );
  if (kid)
    return (
      <Page title={`Hi, ${kid.name}`} sub="Enter your PIN.">
        <div className="card">
          <Form
            full
            submit="Sign in"
            fields={[{ name: 'pin', label: 'PIN', type: 'password', required: true, autoComplete: 'off' }]}
            onSubmit={async (v) => {
              await send('POST', '/sign-in/pin', { body: { memberId: kid.id, pin: v['pin'] } });
              await enter();
            }}
          />
          <button type="button" className="link" onClick={() => setKid(null)}>
            Someone else
          </button>
        </div>
      </Page>
    );
  return (
    <Page title="Sign in" sub="Your household, loosely planned.">
      {session.kids.length > 0 && (
        <div className="row wrap">
          {session.kids.map((k) => (
            <button type="button" key={k.id} className="btn" onClick={() => setKid(k)}>
              <Avatar {...k} />
              {k.name}
            </button>
          ))}
        </div>
      )}
      <div className="card">
        <Go
          className="btn primary full"
          run={async () => {
            await provePasskey('/sign-in/passkey');
            await enter();
          }}
        >
          <Fingerprint aria-hidden />
          Sign in with a passkey
        </Go>
        <p className="or">or</p>
        <Form
          full
          submit="Sign in"
          fields={[
            { name: 'username', label: 'Username', required: true, autoComplete: 'username' },
            { name: 'password', label: 'Password', type: 'password', required: true, autoComplete: 'current-password' },
            {
              name: 'code',
              label: 'Code from your authenticator app',
              autoComplete: 'one-time-code',
              when: () => needsCode,
              required: true,
              help: 'Or one of your recovery codes.',
            },
          ]}
          onSubmit={async (v) => {
            try {
              await send('POST', '/sign-in/password', { body: v });
              await enter();
            } catch (e) {
              if (e instanceof ApiError && e.code === 'CODE_REQUIRED' && !needsCode) {
                setNeedsCode(true);
                return;
              }
              throw e;
            }
          }}
        />
      </div>
    </Page>
  );
}

// ── Confirming it is you ─────────────────────────────────────────────────────────────
export function ReauthHost() {
  const [waiting, setWaiting] = useState<{ ok: () => void; no: (e: Error) => void } | null>(null),
    [needsCode, setNeedsCode] = useState(false);
  useEffect(() => {
    reauth.ask = () =>
      new Promise<void>((ok, no) => {
        setNeedsCode(false);
        setWaiting({ ok, no });
      });
  }, []);
  if (!waiting) return null;
  const done = () => {
    waiting.ok();
    setWaiting(null);
  };
  return (
    <Modal
      narrow
      title="Confirm it is you"
      onClose={() => {
        waiting.no(new Error('Nothing was changed: you didn’t confirm it was you.'));
        setWaiting(null);
      }}
    >
      <p className="muted">This is a sensitive step. You won’t be asked again for five minutes.</p>
      <Go
        run={async () => {
          await provePasskey('/reauth/passkey');
          done();
        }}
      >
        <Fingerprint aria-hidden />
        Use a passkey
      </Go>
      <p className="or">or</p>
      <Form
        full
        submit="Confirm"
        fields={[
          { name: 'password', label: 'Password', type: 'password', required: true, autoComplete: 'current-password' },
          {
            name: 'code',
            label: 'Code from your authenticator app',
            type: 'code',
            required: true,
            when: () => needsCode,
          },
        ]}
        onSubmit={async (v) => {
          try {
            await send('POST', '/reauth/password', { body: v });
            done();
          } catch (e) {
            if (e instanceof ApiError && e.code === 'CODE_REQUIRED' && !needsCode) {
              setNeedsCode(true);
              return;
            }
            throw e;
          }
        }}
      />
    </Modal>
  );
}

// ── Second factors ───────────────────────────────────────────────────────────────────
export interface Security {
  username: string | null;
  totp: boolean;
  passkeys: { id: string; label: string; createdAt: string; lastUsedAt: string | null }[];
  sessions: {
    id: string;
    userAgent: string | null;
    method: string;
    createdAt: string;
    lastUsedAt: string;
    current: boolean;
  }[];
  devices: { id: string; label: string; createdAt: string; lastUsedAt: string | null }[];
}
export const useSecurity = () =>
  useQuery({ queryKey: ['security'], queryFn: () => send<Security>('GET', '/security') });
function Qr({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 0 });
  return (
    <div className="qr">
      <svg
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label="QR code for your authenticator app"
        shapeRendering="crispEdges"
      >
        <path fill="#000" d={data.flatMap((r, y) => r.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ''))).join('')} />
      </svg>
    </div>
  );
}
function TotpDialog({ onClose }: { onClose: () => void }) {
  const [start, setStart] = useState<{ secret: string; uri: string } | null>(null),
    [codes, setCodes] = useState<string[] | null>(null),
    [error, setError] = useState<unknown>(null);
  useEffect(() => {
    send<{ secret: string; uri: string }>('POST', '/security/totp', { body: {} }).then(setStart, setError);
  }, []);
  if (codes)
    return (
      <Modal narrow title="Save your recovery codes" onClose={onClose}>
        <p>Each one signs you in once, if you lose your authenticator app. They won’t be shown again.</p>
        <div className="note">
          <div className="codes">
            {codes.map((c) => (
              <div key={c}>{c}</div>
            ))}
          </div>
        </div>
        <div className="dlg-foot">
          <button
            type="button"
            className="btn"
            onClick={() =>
              saveText('looselyplanned-recovery-codes.txt', `Loosely Planned recovery codes\n\n${codes.join('\n')}\n`)
            }
          >
            Save as a file
          </button>
          <button type="button" className="btn primary" onClick={onClose}>
            I saved them
          </button>
        </div>
      </Modal>
    );
  return (
    <Modal narrow title="Set up an authenticator app" onClose={onClose}>
      {error !== null && <Problem error={error} />}
      {!start && error === null && <Loading />}
      {start && (
        <>
          <p>Scan this with your authenticator app, or type in the key.</p>
          <Qr text={start.uri} />
          <p className="mono" style={{ textAlign: 'center' }}>
            {start.secret.match(/.{1,4}/g)!.join(' ')}
          </p>
          <Form
            full
            submit="Turn it on"
            fields={[{ name: 'code', label: 'The six-digit code it shows', type: 'code', required: true }]}
            onSubmit={async (v) =>
              setCodes(
                (await send<{ recoveryCodes: string[] }>('POST', '/security/totp/confirm', { body: v })).recoveryCodes,
              )
            }
          />
        </>
      )}
    </Modal>
  );
}
export function Factors() {
  const { data, error, refetch } = useSecurity(),
    client = useQueryClient(),
    [open, setOpen] = useState<'totp' | 'passkey' | 'off' | { id: string; label: string } | null>(null);
  const changed = async () => {
    await refetch();
    await client.invalidateQueries({ queryKey: ['session'] });
  };
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  return (
    <div className="card list flush">
      <div>
        <KeyRound aria-hidden />
        <span className="grow">
          <span className="title">Passkeys</span>
          <span className="meta">Sign in with your device’s fingerprint, face or PIN</span>
        </span>
        <button type="button" className="btn" onClick={() => setOpen('passkey')}>
          Add
        </button>
      </div>
      {data.passkeys.map((p) => (
        <div key={p.id}>
          <span className="grow">
            <span className="title">{p.label}</span>
            <span className="meta">Last used {ago(p.lastUsedAt).toLowerCase()}</span>
          </span>
          <button type="button" className="link danger" onClick={() => setOpen(p)}>
            Remove
          </button>
        </div>
      ))}
      <div>
        <ShieldCheck aria-hidden />
        <span className="grow">
          <span className="title">Authenticator app</span>
          <span className="meta">{data.totp ? 'On. Asked for after your password' : 'Off'}</span>
        </span>
        {data.totp ? (
          <button type="button" className="link danger" onClick={() => setOpen('off')}>
            Turn off
          </button>
        ) : (
          <button type="button" className="btn" onClick={() => setOpen('totp')}>
            Set up
          </button>
        )}
      </div>
      {open === 'totp' && (
        <TotpDialog
          onClose={() => {
            setOpen(null);
            void changed();
          }}
        />
      )}
      {open === 'passkey' && (
        <FormDialog
          narrow
          title="Add a passkey"
          submit="Continue"
          onClose={() => setOpen(null)}
          fields={[{ name: 'label', label: 'Name it', required: true, max: 60, placeholder: 'My phone' }]}
          onSubmit={async (v) => {
            await addPasskey(v['label']);
            toast('Passkey added');
            await changed();
          }}
        />
      )}
      {open === 'off' && (
        <Confirm
          title="Turn off the authenticator app"
          action="Turn it off"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await send('DELETE', '/security/totp');
            await changed();
          }}
        >
          Your recovery codes stop working too.
        </Confirm>
      )}
      {open && typeof open === 'object' && (
        <Confirm
          title={`Remove ${open.label}`}
          action="Remove"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await send('DELETE', `/security/passkeys/${open.id}`);
            await changed();
          }}
        >
          You won’t be able to sign in with it any more.
        </Confirm>
      )}
    </div>
  );
}
export function SecuritySetup() {
  const me = useMe(),
    client = useQueryClient();
  return (
    <Page
      title="One more step"
      sub={`${me.member.name}, your account can open the whole household’s papers. Add a passkey, or an authenticator app, to protect it.`}
    >
      <Factors />
      <button
        type="button"
        className="link"
        onClick={() =>
          void send('POST', '/sign-out', { body: {} }).then(
            () => client.invalidateQueries({ queryKey: ['session'] }),
            (e: unknown) => toast(errorText(e), { bad: true }),
          )
        }
      >
        Sign out
      </button>
    </Page>
  );
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail, MailX } from 'lucide-react';
import { useState } from 'react';
import { send, useAction, useMe } from '../lib/api.ts';
import { Confirm, FormDialog, Loading, Problem, SectionHead, toast } from '../ui.tsx';

export type EmailStatus =
  | { configured: false }
  | {
      configured: true;
      host: string;
      port: number;
      username: string;
      hasPassword: boolean;
      fromAddress: string;
      fromName: string;
    };
export const useEmailStatus = () =>
  useQuery({ queryKey: ['email'], queryFn: () => send<EmailStatus>('GET', '/email', { read: true }) });

/** Settings › Email: the SMTP server the app sends invitations through. The Owner's alone. */
export default function EmailSettings() {
  const me = useMe(),
    { data: s, error } = useEmailStatus(),
    { data: profile, isPending: profilePending } = useAction('family.get', { id: me.member.id }),
    queryClient = useQueryClient(),
    [open, setOpen] = useState<'edit' | 'test' | 'remove' | null>(null),
    close = () => setOpen(null),
    refresh = () => queryClient.invalidateQueries({ queryKey: ['email'] });
  if (!s) return error ? <Problem error={error} /> : <Loading />;
  return (
    <section className="stack">
      <SectionHead
        title="Email"
        sub="The mail server Loosely Planned sends invitations through. Any provider that offers SMTP works."
      />
      <div className="card pad stack">
        <div className="row between wrap">
          <div className="row" style={{ gap: 12 }}>
            {s.configured ? <Mail aria-hidden /> : <MailX aria-hidden />}
            <div>
              <p className="strong">{s.configured ? `${s.fromName} <${s.fromAddress}>` : 'Not set up'}</p>
              <p className="meta">
                {s.configured
                  ? `Through ${s.host}, port ${s.port}${s.username ? `, as ${s.username}` : ', without signing in'}`
                  : 'Until it is, copy invitation links and send them yourself.'}
              </p>
            </div>
          </div>
          <div className="row wrap">
            {s.configured && (
              <button type="button" className="btn" disabled={profilePending} onClick={() => setOpen('test')}>
                Send a test email
              </button>
            )}
            <button type="button" className={`btn ${s.configured ? '' : 'primary'}`} onClick={() => setOpen('edit')}>
              {s.configured ? 'Change' : 'Set up'}
            </button>
            {s.configured && (
              <button type="button" className="btn" onClick={() => setOpen('remove')}>
                Remove
              </button>
            )}
          </div>
        </div>
      </div>
      {open === 'edit' && (
        <FormDialog
          title="Email settings"
          submit="Save"
          onClose={close}
          intro="Port 465 uses TLS from the start. Any other port, usually 587, must offer STARTTLS: nothing is sent unencrypted."
          initial={s.configured ? { ...s, port: String(s.port) } : { port: '587', fromName: 'Loosely Planned' }}
          fields={[
            { name: 'host', label: 'SMTP host', required: true, half: true, max: 253, placeholder: 'smtp.example.com' },
            { name: 'port', label: 'Port', type: 'number', required: true, half: true },
            { name: 'username', label: 'Username', half: true, max: 320, autoComplete: 'off' },
            {
              name: 'password',
              label: 'Password',
              type: 'password',
              half: true,
              max: 1024,
              autoComplete: 'new-password',
              help:
                s.configured && s.hasPassword
                  ? 'Leave empty to keep the saved one, unless you change the host, port or username.'
                  : 'Leave both empty for a server that takes mail without signing in.',
            },
            { name: 'fromAddress', label: 'From address', type: 'email', required: true, half: true, max: 320 },
            { name: 'fromName', label: 'From name', required: true, half: true, max: 100 },
          ]}
          onSubmit={async (v) => {
            await send('PUT', '/email', {
              body: {
                host: String(v['host']).trim(),
                port: Number(v['port']),
                username: String(v['username'] ?? '').trim(),
                ...(v['password'] ? { password: String(v['password']) } : {}),
                fromAddress: String(v['fromAddress']).trim(),
                fromName: String(v['fromName']).trim(),
              },
            });
            await refresh();
            toast('Saved. Send a test email to check it.');
          }}
        />
      )}
      {open === 'test' && (
        <FormDialog
          narrow
          title="Send a test email"
          submit="Send"
          onClose={close}
          initial={{ email: profile?.email ?? '' }}
          fields={[{ name: 'email', label: 'Send it to', type: 'email', required: true, max: 320 }]}
          onSubmit={async (v) => {
            await send('POST', '/email/test', { body: { email: String(v['email']).trim() } });
            toast('Sent. Check that inbox, and its spam folder.');
          }}
        />
      )}
      {open === 'remove' && (
        <Confirm
          title="Remove the email settings"
          action="Remove"
          onClose={close}
          onConfirm={async () => {
            await send('DELETE', '/email');
            await refresh();
          }}
        >
          The app stops sending email, and the saved password is deleted. Invitation links can still be copied.
        </Confirm>
      )}
    </section>
  );
}

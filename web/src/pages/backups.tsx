import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Cloud,
  CloudOff,
  DatabaseBackup,
  Download,
  KeyRound,
  Plus,
  ShieldCheck,
  Terminal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { fileKeyFrom, identitiesIn, makeKeyPair, saveText } from '../lib/age.ts';
import { errorText, send } from '../lib/api.ts';
import { ago, fileSize, moment, plural } from '../lib/format.ts';
import { Badge, Confirm, Empty, FormDialog, Loading, Modal, Problem, SectionHead, toast } from '../ui.tsx';
import { S3Badge, S3Section, S3Unchecked, useS3 } from './s3.tsx';

interface Backup {
  fileName: string;
  createdAt: string;
  size: number;
  offServerAt: string | null;
  offServerError: string | null;
  verifiedAt: string | null;
  verifyError: string | null;
}
interface Key {
  id: string;
  label: string;
  fingerprint: string;
  kind: string;
  createdAt: string;
}
interface Overview {
  backups: Backup[];
  keys: Key[];
  keepDays: number;
  oneDrive: {
    configured: boolean;
    clientId: string | null;
    redirectUri: string;
    folder: string;
    connected: boolean;
    accountEmail: string | null;
    autoSync: boolean;
    connectedAt: string | null;
  };
}
const OUTCOME: Record<string, [string, boolean]> = {
  connected: ['OneDrive is connected. Earlier backups are being copied now.', false],
  declined: ['OneDrive was not connected: the request was declined.', true],
  failed: ['OneDrive could not be connected. Check the app registration and try again.', true],
};

/** Make a key here, and keep its private half only once it is saved. */
function NewKey({ onClose, saved }: { onClose: () => void; saved: () => Promise<unknown> }) {
  const [pair, setPair] = useState<{ recipient: string; fileText: string } | null>(null),
    [kept, setKept] = useState(false),
    [error, setError] = useState<unknown>(null);
  useEffect(() => {
    makeKeyPair().then(setPair, setError);
  }, []);
  return (
    <FormDialog
      title="Make a backup key"
      submit={kept ? 'Add this key' : 'Save the private key first'}
      onClose={onClose}
      intro={
        <>
          A key has two halves. The server keeps the public half and locks every backup with it.{' '}
          <strong>Only the private half opens them</strong>, and it is never sent to the server. Keep it in a password
          manager or on paper: without it, your backups can’t be read by anyone.
          {error !== null && <Problem error={error} />}
          <button
            type="button"
            className="btn soft full"
            style={{ marginTop: 16 }}
            disabled={!pair}
            onClick={() => {
              saveText('looselyplanned-backup-key.txt', pair!.fileText);
              setKept(true);
            }}
          >
            <Download aria-hidden />
            {kept ? 'Save it again' : 'Save the private key'}
          </button>
        </>
      }
      fields={[{ name: 'label', label: 'Name this key', required: true, max: 60, placeholder: 'In the safe' }]}
      onSubmit={async (v) => {
        if (!pair || !kept) throw new Error('Save the private key first: it can’t be shown again.');
        await send('POST', '/backups/keys', { body: { recipient: pair.recipient, label: v['label'] } });
        await saved();
        toast('Backup key added');
      }}
    />
  );
}
function CheckWithKey({
  backup,
  onClose,
  done,
}: {
  backup: Backup;
  onClose: () => void;
  done: () => Promise<unknown>;
}) {
  return (
    <FormDialog
      title="Check this backup"
      submit="Check it"
      onClose={onClose}
      intro="This opens the backup, checks its signature and every file, and changes nothing."
      fields={[
        { name: 'file', label: 'Private key file', type: 'file' },
        {
          name: 'text',
          label: 'Or paste the private key',
          type: 'password',
          help: 'It stays in this browser: only this one backup’s own key is sent.',
        },
      ]}
      onSubmit={async (v) => {
        const ids = identitiesIn(v['file'] instanceof File ? await v['file'].text() : String(v['text'] ?? ''));
        const { header } = await send<{ header: string }>('GET', `/backups/${backup.fileName}/header`);
        const fileKey = await fileKeyFrom(
          Uint8Array.from(atob(header), (c) => c.charCodeAt(0)),
          ids,
        );
        const r = await send<{ files: number; rows: number }>('POST', `/backups/${backup.fileName}/verify`, {
          body: { fileKey },
        }).finally(done);
        toast(`This backup is good: ${plural(r.rows, 'record')} and ${plural(r.files, 'file')}`);
      }}
    />
  );
}
export default function Backups() {
  const client = useQueryClient(),
    { data, error } = useQuery({ queryKey: ['backups'], queryFn: () => send<Overview>('GET', '/backups') }),
    s3 = useS3(),
    [params, setParams] = useSearchParams(),
    [busy, setBusy] = useState('');
  const [open, setOpen] = useState<
      'key' | 'app' | 'off' | { key: Key } | { backup: Backup; what: 'check' | 'delete' } | null
    >(null),
    refresh = () => client.invalidateQueries({ queryKey: ['backups'] }),
    outcome = params.get('onedrive');
  useEffect(() => {
    const o = outcome && OUTCOME[outcome];
    if (o) {
      toast(o[0], { bad: o[1] });
      setParams({}, { replace: true });
    }
  }, [outcome, setParams]);
  const run = (label: string, fn: () => Promise<string | undefined>) => {
    setBusy(label);
    fn()
      .then(
        (m) => m && toast(m),
        (e: unknown) => toast(errorText(e), { bad: true }),
      )
      .finally(() => {
        setBusy('');
        void refresh();
        void s3.refresh();
      });
  };
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const od = data.oneDrive,
    close = () => setOpen(null);
  return (
    <>
      <section className="stack">
        <SectionHead
          title="Backups"
          sub={`Made every night at about 2 am, encrypted and signed. Kept for ${plural(data.keepDays, 'day')}.`}
        >
          <button
            type="button"
            className="btn primary"
            disabled={!!busy || !data.keys.length}
            onClick={() =>
              run('backup', async () => {
                await send('POST', '/backups', { body: {} });
                return 'Backup made';
              })
            }
          >
            <DatabaseBackup aria-hidden />
            {busy === 'backup' ? 'Backing up…' : 'Back up now'}
          </button>
        </SectionHead>
        {!data.keys.length && (
          <div className="note t-amber">
            <TriangleAlert aria-hidden />
            <div>
              <p className="strong">No backups are being made</p>
              <p>Make a backup key first, so that only you can open them.</p>
            </div>
          </div>
        )}
        <div className="note">
          <KeyRound aria-hidden />
          <div>
            Also keep a copy of the server’s <span className="mono">data_encryption_key</span> secret somewhere else.
            Files and ID numbers in a backup can’t be read without it, and no backup contains it.
          </div>
        </div>
      </section>
      <section className="stack">
        <SectionHead title="Backup keys" sub="Every backup opens with any one of these.">
          <button type="button" className="btn" onClick={() => setOpen('key')}>
            <Plus aria-hidden />
            Make a key
          </button>
        </SectionHead>
        {data.keys.length > 0 && (
          <div className="card list flush">
            {data.keys.map((k) => (
              <div key={k.id}>
                <KeyRound aria-hidden />
                <span className="grow">
                  <span className="title">{k.label}</span>
                  <span className="meta">
                    {k.kind === 'post-quantum' ? 'Post-quantum' : 'Classic'} ·{' '}
                    <span className="mono">{k.fingerprint}</span>
                  </span>
                </span>
                <button
                  type="button"
                  className="link danger"
                  aria-label={`Remove ${k.label}`}
                  onClick={() => setOpen({ key: k })}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="stack">
        <SectionHead title="Copies on OneDrive" sub="Each backup is already encrypted before it leaves this server." />
        <div className="card pad stack">
          <div className="row between wrap">
            <div className="row" style={{ gap: 12 }}>
              {od.connected ? <Cloud aria-hidden /> : <CloudOff aria-hidden />}
              <div>
                <p className="strong">
                  {od.connected ? (od.accountEmail ?? 'Connected') : od.configured ? 'Ready to connect' : 'Not set up'}
                </p>
                <p className="meta">
                  {od.connected ? `Copies go to ${od.folder}` : 'Needs a Microsoft app registration of your own'}
                </p>
              </div>
            </div>
            <div className="row wrap">
              {od.configured && (
                <button
                  type="button"
                  className={`btn ${od.connected ? '' : 'primary'}`}
                  disabled={!!busy}
                  onClick={() =>
                    run('connect', async () => {
                      location.assign(
                        (await send<{ url: string }>('POST', '/backups/onedrive/connect', { body: {} })).url,
                      );
                      return undefined;
                    })
                  }
                >
                  {od.connected ? 'Connect again' : 'Connect OneDrive'}
                </button>
              )}
              <button type="button" className="btn" onClick={() => setOpen('app')}>
                {od.configured ? 'Change registration' : 'Set up'}
              </button>
            </div>
          </div>
          {od.connected && (
            <>
              <hr className="hr" />
              <div className="row between">
                <label htmlFor="auto" className="title">
                  Copy every backup automatically
                </label>
                <input
                  id="auto"
                  type="checkbox"
                  role="switch"
                  className="switch"
                  checked={od.autoSync}
                  onChange={(e) => {
                    const autoSync = e.target.checked;
                    run('auto', async () => {
                      await send('PUT', '/backups/onedrive', { body: { autoSync } });
                      return 'Saved';
                    });
                  }}
                />
              </div>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn quiet"
                  disabled={!!busy}
                  onClick={() =>
                    run('copy', async () => {
                      const r = await send<{ copied: number; failed: number }>('POST', '/backups/onedrive/copy', {
                        body: {},
                      });
                      if (r.failed)
                        throw new Error(`${plural(r.failed, 'backup')} couldn’t be copied. The list shows why.`);
                      return r.copied ? `${plural(r.copied, 'backup')} copied` : 'Everything is already there';
                    })
                  }
                >
                  {busy === 'copy' ? 'Copying…' : 'Copy missing ones now'}
                </button>
                <button type="button" className="link danger" onClick={() => setOpen('off')}>
                  Disconnect
                </button>
              </div>
            </>
          )}
        </div>
      </section>
      <S3Section s3={s3} />
      <section className="stack">
        <h2>Saved backups</h2>
        <S3Unchecked s3={s3} />
        <div className="note">
          <Terminal aria-hidden />
          <div>
            To restore one, run the restore command on the server, as the backups guide says. The app can’t replace its
            own database.
          </div>
        </div>
        <div className="card">
          {data.backups.length ? (
            <div className="list flush">
              {data.backups.map((b) => (
                <div key={b.fileName} className="wrap">
                  <span className="grow" style={{ flexBasis: 220 }}>
                    <span className="title">{moment(b.createdAt)}</span>
                    <span className="meta">{fileSize(b.size)}</span>
                    <span className="chips" style={{ marginTop: 4 }}>
                      {b.verifyError ? (
                        <Badge tint="rose" icon={TriangleAlert}>
                          Check failed: {b.verifyError}
                        </Badge>
                      ) : (
                        b.verifiedAt && (
                          <Badge tint="green" icon={Check}>
                            Checked {ago(b.verifiedAt).toLowerCase()}
                          </Badge>
                        )
                      )}
                      {b.offServerError ? (
                        <Badge tint="amber" icon={TriangleAlert}>
                          Not on OneDrive
                        </Badge>
                      ) : (
                        b.offServerAt && (
                          <Badge tint="green" icon={Cloud}>
                            On OneDrive
                          </Badge>
                        )
                      )}
                      <S3Badge s3={s3} name={b.fileName} size={b.size} />
                    </span>
                    {b.offServerError && <span className="meta">{b.offServerError}</span>}
                  </span>
                  <span className="row wrap">
                    <button type="button" className="btn" onClick={() => setOpen({ backup: b, what: 'check' })}>
                      <ShieldCheck aria-hidden />
                      Check
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Download the backup of ${moment(b.createdAt)}`}
                      onClick={() =>
                        run('download', async () => {
                          await send('POST', '/reauth/check', { body: {} });
                          location.assign(`/api/backups/${b.fileName}/download`);
                          return undefined;
                        })
                      }
                    >
                      <Download aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Delete the backup of ${moment(b.createdAt)}`}
                      onClick={() => setOpen({ backup: b, what: 'delete' })}
                    >
                      <Trash2 aria-hidden />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <Empty icon={DatabaseBackup} title="No backups yet" />
          )}
        </div>
      </section>
      {busy === 'backup' && (
        <Modal narrow title="Backing up" onClose={() => undefined}>
          <p role="status">Copying the database and every file. This can take a few minutes.</p>
        </Modal>
      )}
      {open === 'key' && <NewKey onClose={close} saved={refresh} />}
      {open === 'off' && (
        <Confirm
          title="Disconnect OneDrive"
          action="Disconnect"
          onClose={close}
          onConfirm={async () => {
            await send('DELETE', '/backups/onedrive');
            await refresh();
          }}
        >
          Copies already there stay. New backups stay on this server only.
        </Confirm>
      )}
      {open === 'app' && (
        <FormDialog
          title="Microsoft app registration"
          submit="Save"
          onClose={close}
          initial={{ clientId: od.clientId }}
          intro={
            <>
              In the Microsoft Entra admin center, register an app for personal and work accounts, add this as a{' '}
              <strong>Web</strong> redirect address, then make a client secret.
              <span className="note mono" style={{ marginTop: 12 }}>
                {od.redirectUri}
              </span>
            </>
          }
          fields={[
            { name: 'clientId', label: 'Application (client) ID', required: true },
            {
              name: 'clientSecret',
              label: 'Client secret',
              type: 'password',
              required: !od.configured,
              help: od.configured ? 'Leave empty to keep the saved one.' : 'The secret’s value, not its ID.',
            },
          ]}
          onSubmit={async (v) => {
            await send('PUT', '/backups/onedrive/app', {
              body: {
                clientId: String(v['clientId']).trim(),
                ...(v['clientSecret'] ? { clientSecret: v['clientSecret'] } : {}),
              },
            });
            await refresh();
          }}
        />
      )}
      {open && typeof open === 'object' && 'key' in open && (
        <Confirm
          title={`Remove ${open.key.label}`}
          action="Remove"
          onClose={close}
          onConfirm={async () => {
            await send('DELETE', `/backups/keys/${open.key.id}`);
            await refresh();
          }}
        >
          New backups won’t open with it. Earlier ones still do, so keep its private key while they exist.
        </Confirm>
      )}
      {open &&
        typeof open === 'object' &&
        'backup' in open &&
        (open.what === 'delete' ? (
          <Confirm
            title="Delete this backup"
            action="Delete"
            onClose={close}
            onConfirm={async () => {
              await send('DELETE', `/backups/${open.backup.fileName}`);
              await refresh();
            }}
          >
            The copy on this server is deleted. A copy on OneDrive or in S3 stays.
          </Confirm>
        ) : (
          <CheckWithKey backup={open.backup} onClose={close} done={refresh} />
        ))}
    </>
  );
}

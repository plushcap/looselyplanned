import type { S3Files, S3Status } from '@lp/server/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Cloud, CloudOff, Download, FileText, ShieldAlert, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { saveText } from '../lib/age.ts';
import { errorText, send } from '../lib/api.ts';
import { fullDate, moment, plural } from '../lib/format.ts';
import { Back, Badge, Confirm, Form, Loading, Problem, SectionHead, toast } from '../ui.tsx';

/** AWS's console: each page opens in the region last used there. */
const AWS = {
  cloudFormation: 'https://console.aws.amazon.com/cloudformation/home',
  rolesAnywhere: 'https://console.aws.amazon.com/rolesanywhere/home',
  s3: 'https://console.aws.amazon.com/s3/home',
};
export const S3_GUIDE = '/settings/s3-guide';
/** How long before the certificate ends the page says so. The server tells the Owner then too (server/src/backup/s3.ts). */
const ENDS_SOON_MS = 90 * 86_400_000;

const Outside = ({ to, children }: { to: string; children: ReactNode }) => (
  <a className="inline-link" href={to} target="_blank" rel="noreferrer">
    {children}
  </a>
);
const Guide = () => (
  <Link className="inline-link" to={S3_GUIDE}>
    step-by-step guide
  </Link>
);

/** How copying is going, and what is in the bucket. */
export function useS3() {
  const client = useQueryClient(),
    status = useQuery({
      queryKey: ['s3', 'status'],
      queryFn: () => send<S3Status>('GET', '/backups/s3/status'),
      refetchInterval: (q) => (q.state.data?.copying ? 2000 : 15_000),
    }),
    connection = status.data?.connection,
    // Asked again after each copy, and when another bucket is connected.
    files = useQuery({
      queryKey: ['s3', 'files', connection?.bucket, status.data?.lastCopy?.finishedAt],
      queryFn: () => send<S3Files>('GET', '/backups/s3/files'),
      enabled: !!connection,
      retry: false,
    });
  return { status, files, refresh: () => client.invalidateQueries({ queryKey: ['s3'] }) };
}
type S3 = ReturnType<typeof useS3>;

/** Whether one backup is in the bucket. That it couldn't be checked is said once, by S3Unchecked. */
export function S3Badge({ s3: { status, files }, name, size }: { s3: S3; name: string; size: number }) {
  if (!status.data?.connection || !files.data || files.error || status.error) return null;
  const there = files.data.find((f) => f.fileName === name);
  if (!there) return <Badge icon={CloudOff}>{status.data.copying ? 'Not in S3 yet' : 'Not in S3'}</Badge>;
  return there.size === size ? (
    <Badge tint="green" icon={Cloud}>
      Copied to S3
    </Badge>
  ) : (
    <Badge tint="amber" icon={TriangleAlert}>
      The copy in S3 has another size
    </Badge>
  );
}
export const S3Unchecked = ({ s3: { status, files } }: { s3: S3 }) =>
  status.data?.connection && (status.error ?? files.error) ? (
    <div className="note t-amber">
      <TriangleAlert aria-hidden />
      <div>
        <p className="strong">Couldn’t check S3</p>
        <p>The list below doesn’t show which backups are there. {errorText(status.error ?? files.error)}</p>
      </div>
    </div>
  ) : null;

/** The stack's outputs, by the names CloudFormation shows. */
const OUTPUTS = [
  { name: 'bucket', label: 'BucketName', placeholder: 'looselyplanned-backups-backupbucket-1a2b3c4d5e6f' },
  {
    name: 'trustAnchorArn',
    label: 'TrustAnchorArn',
    placeholder: 'arn:aws:rolesanywhere:us-east-1:123456789012:trust-anchor/…',
  },
  {
    name: 'profileArn',
    label: 'ProfileArn',
    placeholder: 'arn:aws:rolesanywhere:us-east-1:123456789012:profile/…',
  },
  { name: 'roleArn', label: 'RoleArn', placeholder: 'arn:aws:iam::123456789012:role/…' },
];

const lastCopyText = (last: S3Status['lastCopy']): string => {
  if (!last) return 'None yet';
  if (last.problem) return `${moment(last.finishedAt)}, failed`;
  return `${moment(last.finishedAt)}, ${last.copied ? `${plural(last.copied, 'backup')} copied` : 'nothing new to copy'}`;
};

export function S3Section({ s3 }: { s3: S3 }) {
  const { status, files, refresh } = s3,
    [busy, setBusy] = useState(false),
    [open, setOpen] = useState<'certificate' | 'off' | null>(null),
    close = () => setOpen(null);
  const run = (fn: () => Promise<string | undefined>) => {
    setBusy(true);
    fn()
      .then(
        (m) => m && toast(m),
        (e: unknown) => toast(errorText(e), { bad: true }),
      )
      .finally(() => {
        setBusy(false);
        void refresh();
      });
  };
  const saveTemplate = async () => {
    const t = await send<{ fileName: string; template: string }>('GET', '/backups/s3/template');
    saveText(t.fileName, t.template);
  };
  const download = () =>
    run(async () => {
      // Makes a certificate only if there is none to use, which another tab may have changed: the stack trusts that one.
      await send('POST', '/backups/s3/certificate', { body: { replace: false } });
      await saveTemplate();
      return undefined;
    });
  const head = (
    <SectionHead
      title="Copies in Amazon S3"
      sub="In a bucket of your own AWS account. This server signs in as a role, so no AWS key is stored."
    />
  );
  const s = status.data;
  if (!s)
    return (
      <section className="stack">
        {head}
        {status.error ? <Problem error={status.error} /> : <Loading />}
      </section>
    );
  const { connection, certificateEndsAt: ends, lastCopy, copying } = s;
  if (!connection)
    return (
      <section className="stack">
        {head}
        <div className="card pad stack">
          <div>
            <h3>1. Set up AWS</h3>
            <p className="meta">
              A template makes a private bucket, and a role that can add backups to it and list them, but never read,
              replace or delete them. New to AWS? The <Guide /> shows every click.
            </p>
            <ol className="steps">
              <li>Download the template. It holds this server’s public certificate and no secret.</li>
              <li>
                In <Outside to={AWS.cloudFormation}>AWS CloudFormation</Outside>, choose the region you want the bucket
                in. Then choose Create stack, Choose an existing template and Upload a template file.
              </li>
              <li>
                Name the stack, for example looselyplanned-backups. Keep the rest as it is, tick the box that lets it
                create IAM resources, and choose Submit.
              </li>
            </ol>
          </div>
          <div className="row wrap">
            <button type="button" className={`btn ${ends ? '' : 'primary'}`} disabled={busy} onClick={download}>
              <Download aria-hidden />
              {ends ? 'Download the template again' : 'Download the template'}
            </button>
          </div>
          {ends && (
            <>
              <hr className="hr" />
              <div>
                <h3>2. Connect</h3>
                <p className="meta">
                  When the stack says CREATE_COMPLETE, open its Outputs tab, and copy each value into the field of the
                  same name.
                </p>
              </div>
              <div className="note">
                <Cloud aria-hidden />
                <div>
                  When you connect, this server checks that AWS lets it in, and saves nothing if it doesn’t. Then it
                  copies every backup it has. Each new one is copied after it is made.
                </div>
              </div>
              <Form
                submit="Connect to S3"
                fields={OUTPUTS.map((o) => ({ ...o, required: true, autoComplete: 'off' }))}
                onSubmit={async (v) => {
                  await send('PUT', '/backups/s3/config', {
                    body: Object.fromEntries(OUTPUTS.map(({ name }) => [name, String(v[name] ?? '').trim()])),
                  });
                  toast('Connected to S3. Your backups are being copied.');
                  await refresh();
                }}
              />
            </>
          )}
        </div>
      </section>
    );
  const left = ends ? Date.parse(ends) - status.dataUpdatedAt : 0,
    ended = left <= 0;
  return (
    <section className="stack">
      {head}
      {status.error && <Problem error={status.error} />}
      {lastCopy?.problem && !copying && (
        <div className="note t-rose">
          <TriangleAlert aria-hidden />
          <div>
            <p className="strong">
              {lastCopy.failed ? `${plural(lastCopy.failed, 'backup')} not copied` : 'Backups were not copied'}
            </p>
            <p>{lastCopy.problem} The next copy tries again.</p>
          </div>
        </div>
      )}
      {left < ENDS_SOON_MS && (
        <div className={`note ${ended ? 't-rose' : 't-amber'}`}>
          <TriangleAlert aria-hidden />
          <div>
            <p className="strong">{ended ? 'The certificate has ended' : 'The certificate ends soon'}</p>
            <p>
              Make a new one and update the stack with its template
              {ended ? '. Until then, nothing is copied.' : `, or copies stop on ${fullDate(ends!.slice(0, 10))}.`}
            </p>
          </div>
        </div>
      )}
      <div className="card pad stack">
        <div className="row" style={{ gap: 12 }}>
          {ended ? <CloudOff aria-hidden /> : <Cloud aria-hidden />}
          <div>
            <p className="strong">{copying ? 'Copying…' : ended ? 'Certificate ended' : 'Connected'}</p>
            <p className="meta">
              Copies go to {connection.folder} in {connection.bucket}
            </p>
          </div>
        </div>
        <dl className="kv">
          <div>
            <dt>Last copy</dt>
            <dd>{lastCopyText(lastCopy)}</dd>
          </div>
          <div>
            <dt>Certificate ends</dt>
            <dd>{fullDate(ends?.slice(0, 10))}</dd>
          </div>
        </dl>
        <div className="row between">
          <label htmlFor="s3-auto" className="title">
            Copy every backup automatically
          </label>
          <input
            id="s3-auto"
            type="checkbox"
            role="switch"
            className="switch"
            disabled={busy}
            checked={connection.autoCopy}
            onChange={(e) => {
              const autoCopy = e.target.checked;
              run(async () => {
                await send('POST', '/backups/s3/settings', { body: { autoCopy } });
                return 'Saved';
              });
            }}
          />
        </div>
        <div className="row wrap">
          <button
            type="button"
            className="btn"
            disabled={busy || copying}
            onClick={() =>
              run(async () => {
                await send('POST', '/backups/s3/copy', { body: {} });
                return undefined;
              })
            }
          >
            {copying ? 'Copying…' : 'Copy now'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const r = await files.refetch({ throwOnError: true });
                return `S3 answers: ${plural(r.data?.length ?? 0, 'backup')} in the bucket`;
              })
            }
          >
            Test connection
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setOpen('certificate')}>
            New certificate
          </button>
          <button type="button" className="link danger" disabled={busy} onClick={() => setOpen('off')}>
            Disconnect
          </button>
        </div>
        <button type="button" className="link" style={{ justifySelf: 'start' }} disabled={busy} onClick={download}>
          Download the current template again
        </button>
      </div>
      <div className="note">
        <ShieldAlert aria-hidden />
        <div>
          <p className="strong">If this server is stolen</p>
          <p>
            In <Outside to={AWS.rolesAnywhere}>IAM Roles Anywhere</Outside>, in the bucket’s region, turn off the trust
            anchor named looselyplanned-backups. This server can’t sign in to AWS after that, and a sign-in it already
            has ends within an hour. It could never read, replace or delete the copies.
          </p>
        </div>
      </div>
      <div className="note">
        <FileText aria-hidden />
        <div>
          To restore a copy, download it from the bucket in the AWS console first. The <Guide /> has the details.
        </div>
      </div>
      {open === 'certificate' && (
        <Confirm
          title="Make a new certificate"
          action="Make a new certificate"
          onClose={close}
          onConfirm={async () => {
            await send('POST', '/backups/s3/certificate', { body: { replace: true } });
            await refresh();
            await saveTemplate().then(
              () => toast('New template downloaded. Update the stack with it, then choose Copy now.'),
              () =>
                toast('The certificate was made, but its template didn’t download. Download it again.', { bad: true }),
            );
          }}
        >
          This server gets a new certificate, and its template downloads. Copies fail until you update the stack in
          CloudFormation with it: choose Replace existing template. The bucket and its backups stay.
        </Confirm>
      )}
      {open === 'off' && (
        <Confirm
          title="Disconnect S3"
          action="Disconnect"
          onClose={close}
          onConfirm={async () => {
            await send('DELETE', '/backups/s3/config');
            await refresh();
          }}
        >
          This server stops copying backups to S3 and forgets its certificate. The bucket and the backups in it stay. To
          connect again, you update the stack with a new template.
        </Confirm>
      )}
    </section>
  );
}

const Topic = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="stack sm">
    <h3>{title}</h3>
    {children}
  </section>
);
/** Every step, in AWS's own words for its buttons. */
export const S3GuidePage = () => (
  <>
    <Back to="/settings/backups">Backups</Back>
    <SectionHead
      title="Copying backups to Amazon S3"
      sub="Set up once, by the Owner, with an AWS account where they may make IAM roles."
    />
    <div className="card pad stack lg">
      <Topic title="How it works">
        <p>
          This server signs in to AWS as a role, so you never make or paste an AWS key. It proves who it is with a
          certificate it makes itself, which AWS calls IAM Roles Anywhere. The role can add backups to one bucket, and
          see each one’s name and size. It can’t read, replace or delete them.
        </p>
        <p>
          Only encrypted backups are copied, so make a backup key first. AWS charges for the storage the copies use. IAM
          Roles Anywhere itself is free. If you have another app that does this, give each its own stack.
        </p>
      </Topic>
      <Topic title="1. Get the template">
        <ol className="steps">
          <li>
            In{' '}
            <Link className="inline-link" to="/settings/backups">
              Settings, Backups
            </Link>
            , find Copies in Amazon S3.
          </li>
          <li>
            Choose <strong>Download the template</strong>. The file, looselyplanned-backups-s3.yaml, tells AWS what to
            make. It holds this server’s public certificate and no secret.
          </li>
        </ol>
      </Topic>
      <Topic title="2. Make the stack in AWS">
        <ol className="steps">
          <li>
            Sign in to AWS and open <Outside to={AWS.cloudFormation}>CloudFormation</Outside>. At the top right, choose
            the region you want your backups kept in.
          </li>
          <li>
            Choose <strong>Create stack</strong> (with new resources, if it asks), then{' '}
            <strong>Choose an existing template</strong> and <strong>Upload a template file</strong>. Choose the file
            you downloaded, then <strong>Next</strong>.
          </li>
          <li>
            Name the stack, for example looselyplanned-backups. <strong>KeepDays</strong> is how long AWS keeps each
            copy, and 0 keeps them all. Keep it longer than this server keeps its own, or a copy AWS deleted is sent
            again. AWS keeps a deleted copy as an old version for 90 more days, and charges for it. Choose{' '}
            <strong>Next</strong>.
          </li>
          <li>
            Keep the rest as it is. Tick the box that says CloudFormation might create IAM resources, which is the role.
            Then choose <strong>Next</strong> and <strong>Submit</strong>.
          </li>
          <li>Wait a minute or two, until the stack says CREATE_COMPLETE.</li>
        </ol>
      </Topic>
      <Topic title="3. Connect this server">
        <ol className="steps">
          <li>
            Open the stack’s <strong>Outputs</strong> tab. It has four values: BucketName, TrustAnchorArn, ProfileArn
            and RoleArn.
          </li>
          <li>Copy each one into the field of the same name in Settings, Backups.</li>
          <li>
            Choose <strong>Connect to S3</strong>. This server signs in and looks in the bucket before it saves
            anything, then copies the backups it has. Each new one is copied after it is made.
          </li>
        </ol>
      </Topic>
      <Topic title="Restoring a copy">
        <p>
          This server can’t read the bucket, so you fetch the copy yourself. In <Outside to={AWS.s3}>Amazon S3</Outside>
          , open the bucket and its looselyplanned folder, and download the backup. Then restore that file as you would
          any other: the{' '}
          <Outside to="https://github.com/plushcap/looselyplanned/blob/main/docs/backups.md">backups page</Outside> of
          the documentation has the commands for this server and for a new one.
        </p>
        <p>
          You need the private half of your backup key, and on a new server the data_encryption_key secret too. Keep a
          copy of both away from the server.
        </p>
      </Topic>
      <Topic title="Renewing the certificate">
        <p>It lasts five years. Settings, Backups warns you in the last 90 days, and you get a notification.</p>
        <ol className="steps">
          <li>
            Choose <strong>New certificate</strong>. A new template downloads.
          </li>
          <li>
            In CloudFormation, choose the stack you have, then <strong>Update</strong> and{' '}
            <strong>Make a direct update</strong>. Don’t make a second stack.
          </li>
          <li>
            Choose <strong>Replace existing template</strong>, upload the new file, keep everything else and choose{' '}
            <strong>Submit</strong>. The bucket and its backups stay.
          </li>
          <li>
            Back here, choose <strong>Copy now</strong>, which copies any backup the bucket missed.
          </li>
        </ol>
      </Topic>
      <Topic title="If the server is stolen">
        <p>
          In <Outside to={AWS.rolesAnywhere}>IAM Roles Anywhere</Outside>, in the region of the stack, turn off the
          trust anchor named looselyplanned-backups. The server can’t sign in to AWS again. A sign-in it already has
          ends within an hour, and could only add backups and list them.
        </p>
      </Topic>
      <Topic title="If it doesn’t connect">
        <ul className="steps bullets">
          <li>
            <strong>AWS didn’t accept this server’s certificate.</strong> The stack was made with an older template.
            Download the template again and update the stack with it, as under Renewing the certificate. Check too that
            the server’s clock is right.
          </li>
          <li>
            <strong>There is no trust anchor, profile, role or bucket with that name.</strong> Copy the four outputs
            again, each into its own field.
          </li>
          <li>
            <strong>AWS couldn’t be reached.</strong> The server needs to reach amazonaws.com on the internet.
          </li>
        </ul>
      </Topic>
    </div>
  </>
);

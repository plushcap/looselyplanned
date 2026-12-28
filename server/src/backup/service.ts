import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { config, secret } from '../core/config.ts';
import { AppError, conflict, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, withScope } from '../db/db.ts';
import { migrate, ownerClient } from '../db/migrate.ts';
import { audit } from '../services/audit.ts';
import type { Ctx } from '../core/context.ts';
import {
  SIGNED_TAIL_BYTES,
  BackupBundleError,
  BackupWrongKeyError,
  RecipientProblem,
  UploadChangedError,
  assertRecipientsCompatible,
  bundleChunks,
  checkRecipient,
  checkSignedTail,
  copyAndHashBundle,
  countStanzas,
  decryptBundle,
  detectBackupFormat,
  encryptToRecipients,
  extractBundle,
  hashFile,
  isBackupFileName,
  publishFile,
  readAgeHeader,
  recipientFingerprint,
  recipientKind,
  serverSigner,
  signerId,
  sweepPartialBackups,
  type BundleKey,
  type BundleManifest,
} from './format.ts';
import { copyOffServer } from './onedrive.ts';
import { copyAutomatically } from './s3.ts';

const LOCK = 0x4c50424b; // 'LPBK'
const RESTORE_ROLE = 'lp_restore';
const { escapeIdentifier: ident, escapeLiteral: literal } = pg;

// ── One operation at a time, across processes ────────────────────────────────────────
async function withLock<T>(work: () => Promise<T>): Promise<T> {
  // On the maintenance database: a restore renames the app's.
  const client = ownerClient('postgres');
  client.on('error', (err) => logger.error({ err }, 'Lost the backup lock connection'));
  await client.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCK]);
    if (!rows[0]?.ok)
      throw conflict('A backup or restore is already running. Try again when it has finished.', 'BACKUP_RUNNING');
    return await work();
  } finally {
    await client.end().catch(() => undefined);
  }
}
async function withOwner<T>(database: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = ownerClient(database);
  client.on('error', (err) => logger.warn({ err }, 'A backup database connection ended'));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}
async function withWorkDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const base = join(config().BACKUPS_PATH, '.work');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(base, 'op-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** pg_dump to a file, or pg_restore from one, over stdio. The password goes in the environment, never an argument. */
async function pgTool(
  tool: 'pg_dump' | 'pg_restore',
  args: string[],
  user: string,
  password: string,
  file: string,
): Promise<void> {
  const child = spawn(
    config().PG_BIN ? resolve(config().PG_BIN, tool) : tool,
    ['-h', config().DB_HOST, '-p', String(config().DB_PORT), '-U', user, '--no-password', '--no-owner', ...args],
    {
      env: { PATH: process.env['PATH'], HOME: process.env['HOME'], PGPASSWORD: password },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const ended = new Promise<number | null>((done, fail) => child.on('error', fail).on('close', done));
  const streamed =
    tool === 'pg_dump'
      ? (child.stdin.end(), pipeline(child.stdout, createWriteStream(file, { mode: 0o600, flags: 'wx' })))
      : (child.stdout.resume(), pipeline(createReadStream(file), child.stdin));
  // A tool that fails closes its pipes: its own exit and message say why.
  const [code] = await Promise.all([ended, streamed.catch(() => undefined)]);
  if (code !== 0) throw new Error(`${tool} failed (${code}): ${stderr.slice(0, 2000)}`);
}
async function countTables(client: pg.Client): Promise<Record<string, number>> {
  const { rows } = await client.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public' order by 1`,
  );
  const counts: Record<string, number> = {};
  for (const { tablename } of rows)
    counts[tablename] = Number(
      (await client.query<{ n: string }>(`select count(*) as n from public.${ident(tablename)}`)).rows[0]!.n,
    );
  return counts;
}

// ── Keys ─────────────────────────────────────────────────────────────────────────────
const system = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);
export const listRecipients = (householdId: string) =>
  system(householdId, async () =>
    (await db().selectFrom('backupRecipients').selectAll().orderBy('createdAt').execute()).map((r) => ({
      ...r,
      fingerprint: recipientFingerprint(r.recipient),
      kind: recipientKind(r.recipient),
    })),
  );
const friendly = (error: unknown): never => {
  throw error instanceof RecipientProblem ? invalid(error.message, 'BACKUP_KEY_INVALID') : error;
};
export async function addRecipient(ctx: Ctx, input: { recipient: string; label: string }): Promise<void> {
  const recipient = input.recipient.trim();
  try {
    checkRecipient(recipient);
  } catch (error) {
    friendly(error);
  }
  await system(ctx.householdId, async () => {
    const others = (await db().selectFrom('backupRecipients').select('recipient').execute()).map((r) => r.recipient);
    if (others.includes(recipient)) throw conflict('That backup key is already here.');
    try {
      assertRecipientsCompatible([...others, recipient]);
    } catch (error) {
      friendly(error);
    }
    await db()
      .insertInto('backupRecipients')
      .values({ recipient, label: input.label, createdBy: ctx.memberId })
      .execute();
    await audit('backup_key.added', ctx, { fingerprint: recipientFingerprint(recipient) });
  });
}
export const removeRecipient = (ctx: Ctx, id: string): Promise<void> =>
  system(ctx.householdId, async () => {
    const { n } = await db()
      .selectFrom('backupRecipients')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    if (Number(n) <= 1)
      throw conflict('Keep at least one backup key, or no backup can be made. Add the new one first.');
    await db().deleteFrom('backupRecipients').where('id', '=', id).execute();
    await audit('backup_key.removed', ctx, { id });
  });

// ── Creating ─────────────────────────────────────────────────────────────────────────
const stamp = (d: Date): string =>
  d.toISOString().replace(/[-:]/g, '').replace('T', '_').replace('.', '_').replace('Z', '');
const timeOf = (fileName: string): Date => {
  const m = /_(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)_(\d{3})\./.exec(fileName)!;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`);
};
export async function createBackup(
  householdId: string,
  trigger: 'schedule' | 'manual',
): Promise<{ fileName: string; size: number }> {
  const recipients = (await listRecipients(householdId)).map((r) => r.recipient);
  if (!recipients.length)
    throw conflict('Set up a backup key first. Without one, nobody could open the backup.', 'BACKUP_KEY_MISSING');
  try {
    assertRecipientsCompatible(recipients);
  } catch (error) {
    friendly(error);
  }
  return withLock(async () => {
    const run = await system(householdId, () =>
      db().insertInto('backupRuns').values({ trigger, status: 'running' }).returning('id').executeTakeFirstOrThrow(),
    );
    const finish = (set: Record<string, unknown>) =>
      system(householdId, () =>
        db()
          .updateTable('backupRuns')
          .set({ ...set, finishedAt: new Date() })
          .where('id', '=', run.id)
          .execute(),
      );
    try {
      let made: Awaited<ReturnType<typeof writeBackup>> | undefined;
      for (let attempt = 1; !made; attempt++) {
        made = await writeBackup(recipients).catch((error: unknown) => {
          // A file uploaded or deleted meanwhile: read them all again.
          if (error instanceof UploadChangedError && attempt < 3) return undefined;
          throw error;
        });
      }
      await finish({
        status: 'done',
        fileName: made.fileName,
        sizeBytes: made.size,
        sha256: made.sha256,
        rowCounts: JSON.stringify(made.rowCounts),
      });
      logger.info({ fileName: made.fileName, size: made.size }, 'Backup made');
      void copyOffServer(householdId, made.fileName).catch((err: unknown) =>
        logger.error({ err }, 'Copying the backup to OneDrive failed'),
      );
      void copyAutomatically(householdId);
      return made;
    } catch (error) {
      await finish({
        status: 'failed',
        error: error instanceof AppError ? error.message : 'The backup failed. The server log says why.',
      });
      throw error;
    }
  });
}
async function writeBackup(recipients: string[]) {
  const createdAt = new Date(),
    backupId = `looselyplanned_backup_${stamp(createdAt)}`,
    fileName = `${backupId}.tar.age`;
  const final = join(config().BACKUPS_PATH, fileName),
    partial = `${final}.partial`;
  return withWorkDir(async (dir) => {
    const dumpFile = join(dir, 'database.dump');
    // Rows are counted in the very snapshot pg_dump dumps.
    const { rowCounts, schemaVersion } = await withOwner(config().DB_NAME, async (client) => {
      await client.query('begin isolation level repeatable read read only');
      await client.query(
        'set local row_security = off; set local idle_in_transaction_session_timeout = 0; set local transaction_timeout = 0',
      );
      const snapshot = (await client.query<{ s: string }>('select pg_export_snapshot() as s')).rows[0]!.s;
      const counts = await countTables(client);
      const version = (await client.query<{ v: string }>('select max(version) as v from schema_migrations')).rows[0]!.v;
      await pgTool(
        'pg_dump',
        [
          '-d',
          config().DB_NAME,
          `--snapshot=${snapshot}`,
          '--lock-wait-timeout=30s',
          '--format=custom',
          '--compress=9',
        ],
        config().DB_OWNER,
        secret('db_owner_password'),
        dumpFile,
      );
      await client.query('commit');
      return { rowCounts: counts, schemaVersion: version };
    });
    try {
      const written = await encryptToRecipients(
        bundleChunks({
          dumpFile,
          uploadsDir: config().FILES_PATH,
          signer: serverSigner(),
          manifest: {
            backupId,
            createdAt: createdAt.toISOString(),
            appVersion: '0.1.0',
            schemaVersion,
            recipients: recipients.map(recipientFingerprint),
            rowCounts,
          },
        }),
        recipients,
        partial,
      );
      // What the server can check of a file it can't open.
      if (countStanzas(await readAgeHeader(partial)) !== recipients.length)
        throw new Error("The backup's header doesn't have a stanza for each key");
      const onDisk = await hashFile(partial);
      if (onDisk.sha256 !== written.sha256 || onDisk.size !== written.size)
        throw new Error('The backup file on disk is not what was written');
      await publishFile(partial, final);
      return { fileName, ...written, rowCounts };
    } finally {
      await rm(partial, { force: true });
    }
  });
}

export async function listBackups(householdId: string) {
  const names = (await readdir(config().BACKUPS_PATH).catch(() => [] as string[]))
    .filter(isBackupFileName)
    .sort()
    .reverse();
  const runs = await system(householdId, () =>
    db()
      .selectFrom('backupRuns')
      .select(['fileName', 'offServerAt', 'offServerError', 'verifiedAt', 'verifyError'])
      .where('fileName', 'in', names.length ? names : [''])
      .execute(),
  );
  return Promise.all(
    names.map(async (fileName) => ({
      fileName,
      createdAt: timeOf(fileName),
      size: (await stat(join(config().BACKUPS_PATH, fileName))).size,
      ...(runs.find((r) => r.fileName === fileName) ?? {
        offServerAt: null,
        offServerError: null,
        verifiedAt: null,
        verifyError: null,
      }),
    })),
  );
}
export function backupPath(fileName: string): string {
  if (!isBackupFileName(fileName)) throw invalid("That isn't a backup file.");
  return join(config().BACKUPS_PATH, fileName);
}
export async function deleteBackup(ctx: Ctx, fileName: string): Promise<void> {
  await rm(backupPath(fileName));
  await system(ctx.householdId, () => audit('backup.deleted', ctx, { fileName }));
}
/** Delete backups older than `days`, but never the newest three, whatever the clock says. */
export async function pruneBackups(days: number): Promise<string[]> {
  await sweepPartialBackups(config().BACKUPS_PATH);
  const names = (await readdir(config().BACKUPS_PATH).catch(() => [] as string[]))
    .filter(isBackupFileName)
    .sort()
    .reverse();
  const old = names.slice(3).filter((n) => timeOf(n).getTime() < Date.now() - days * 86_400_000);
  for (const n of old) await rm(join(config().BACKUPS_PATH, n), { force: true });
  return old;
}

// ── Opening, verifying, restoring ────────────────────────────────────────────────────
export interface RestoreOptions {
  key?: BundleKey;
  /** The file is a tar the owner decrypted themselves with `age -d`. */
  decrypted?: boolean;
  /** Other servers' signer ids to accept (a move to a new server). */
  signers?: readonly string[];
  verifyOnly?: boolean;
  onPhase?: (phase: string) => void;
}
export interface RestoreResult {
  manifest: BundleManifest;
  signer: string;
  files: number;
  previousDatabase: string | null;
}

async function openBackup(
  file: string,
  dir: string,
  options: RestoreOptions,
): Promise<{ manifest: BundleManifest; signer: string; root: string }> {
  const tar = join(dir, 'bundle.tar'),
    root = join(dir, 'bundle');
  const format = await detectBackupFormat(file);
  if (options.decrypted ? format !== 'tar' : format !== 'age')
    throw invalid("That isn't a Loosely Planned backup.", 'NOT_A_BACKUP');
  if (!options.decrypted && !options.key)
    throw invalid('Choose your backup key file to open this backup.', 'BACKUP_KEY_REQUIRED');
  try {
    const bundle = options.decrypted
      ? await copyAndHashBundle(file, tar)
      : await decryptBundle(file, options.key!, tar);
    const { signature, signer } = checkSignedTail(bundle, [
      signerId(serverSigner().publicKey),
      ...(options.signers ?? []),
    ]);
    if (signature !== 'valid')
      throw invalid(
        `This backup wasn't signed by this server. If you trust the server that made it, restore it from the command line with --signer ${signer}.`,
        'BACKUP_FOREIGN',
      );
    const manifest = await extractBundle(tar, bundle.size - SIGNED_TAIL_BYTES, root);
    await rm(tar, { force: true });
    const name = file.split('/').at(-1)!;
    if (isBackupFileName(name) && name !== `${manifest.backupId}.tar.age`)
      throw invalid(`This file was renamed: it is really ${manifest.backupId}.`, 'BACKUP_RENAMED');
    return { manifest, signer, root };
  } catch (error) {
    if (error instanceof BackupWrongKeyError) throw invalid(error.message, 'BACKUP_WRONG_KEY');
    if (error instanceof BackupBundleError) throw invalid(error.message, 'BACKUP_DAMAGED');
    throw error;
  }
}

/** What row-level security depends on. A restored database must match the one its migrations make. */
const securityCatalog = (database: string): Promise<string[]> =>
  withOwner(database, async (client) => {
    const queries = [
      `select 'rls '||relname||' '||relrowsecurity||' '||relforcerowsecurity as item from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p')`,
      `select 'policy '||tablename||'.'||policyname||' '||permissive||' '||roles::text||' '||cmd||' '||coalesce(qual,'-')||' '||coalesce(with_check,'-') from pg_policies`,
      `select 'function '||p.oid::regprocedure::text||' '||prosecdef||' '||md5(pg_get_functiondef(p.oid)) from pg_proc p where pronamespace = 'public'::regnamespace and prokind = 'f'`,
      `select 'trigger '||tgrelid::regclass||' '||pg_get_triggerdef(oid) from pg_trigger where not tgisinternal`,
      `select 'rule '||tablename||'.'||rulename from pg_rules where schemaname = 'public'`,
      `select 'view '||relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('v','m')`,
      `select 'event trigger '||evtname from pg_event_trigger`,
      `select 'schema '||nspname from pg_namespace where nspname not like 'pg\\_%' and nspname <> 'information_schema'`,
      `select 'extension '||extname from pg_extension`,
    ];
    const items: string[] = [];
    for (const q of queries)
      items.push(...(await client.query<Record<string, string>>(q)).rows.map((r) => Object.values(r)[0]!));
    return items.sort();
  });

/**
 * Restore into a scratch database as a role with no rights anywhere else, check it, and only
 * then swap it in. The data it replaces is kept as <name>_before_restore, and its files beside
 * the backups, until the next restore.
 */
export async function restoreBackup(file: string, options: RestoreOptions): Promise<RestoreResult> {
  const phase = (p: string): void => {
    logger.info({ phase: p }, 'Restore');
    options.onPhase?.(p);
  };
  const live = config().DB_NAME,
    scratch = `${live}_restore_${Date.now()}`,
    reference = `${scratch}_ref`;
  return withLock(() =>
    withWorkDir(async (dir) => {
      phase('Opening the backup');
      const { manifest, signer, root } = await openBackup(file, dir, options);
      const drop = (name: string) =>
        withOwner('postgres', (c) => c.query(`drop database if exists ${ident(name)} with (force)`));
      try {
        phase('Restoring into a scratch database');
        const password = randomBytes(32).toString('base64url');
        await withOwner('postgres', async (c) => {
          if (!(await c.query('select 1 from pg_roles where rolname = $1', [RESTORE_ROLE])).rowCount)
            await c.query(`create role ${RESTORE_ROLE}`);
          await c.query(
            `alter role ${RESTORE_ROLE} nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit login password ${literal(password)} valid until ${literal(new Date(Date.now() + 86_400_000).toISOString())}`,
          );
          if ((await c.query('select 1 from pg_auth_members where member = $1::regrole', [RESTORE_ROLE])).rowCount)
            throw new Error(`${RESTORE_ROLE} must not be a member of any role`);
          await c.query(`create database ${ident(scratch)} owner ${RESTORE_ROLE} template template0`);
          await c.query(`revoke connect on database ${ident(scratch)} from public`);
        });
        try {
          await pgTool(
            'pg_restore',
            ['-d', scratch, '--no-privileges', '--exit-on-error'],
            RESTORE_ROLE,
            password,
            join(root, 'database.dump'),
          );
        } finally {
          await withOwner('postgres', async (c) => {
            await c.query(`alter role ${RESTORE_ROLE} nologin password null`);
            await c.query('select pg_terminate_backend(pid) from pg_stat_activity where usename = $1', [RESTORE_ROLE]);
          });
        }
        phase('Checking what was restored');
        const restored = await withOwner(scratch, async (c) => {
          await c.query(`reassign owned by ${RESTORE_ROLE} to ${ident(config().DB_OWNER)}`);
          return countTables(c);
        });
        const tables = new Set([...Object.keys(restored), ...Object.keys(manifest.rowCounts)]);
        for (const t of tables)
          if (restored[t] !== manifest.rowCounts[t])
            throw invalid(
              `The backup is incomplete: ${t} has ${restored[t] ?? 'no'} rows, and should have ${manifest.rowCounts[t] ?? 'none'}.`,
              'BACKUP_DAMAGED',
            );
        await migrate(scratch);
        // Compared with a database made fresh from this version's migrations, never with the one being replaced.
        await withOwner('postgres', (c) => c.query(`create database ${ident(reference)} template template0`));
        await migrate(reference);
        const [expected, actual] = await Promise.all([securityCatalog(reference), securityCatalog(scratch)]);
        const difference = actual.find((i) => !expected.includes(i)) ?? expected.find((i) => !actual.includes(i));
        if (difference)
          throw invalid(
            `The backup's security rules differ from this version's (${difference.slice(0, 120)}). It was not restored.`,
            'BACKUP_SECURITY_MISMATCH',
          );
        const files = manifest.members.filter((m) => m.path.startsWith('uploads/')).length;
        if (options.verifyOnly) return { manifest, signer, files, previousDatabase: null };

        phase('Carrying over sign-ins');
        await carryOver(live, scratch);
        phase('Swapping the data in');
        const previous = `${live}_before_restore`;
        await swap(live, scratch, previous);
        try {
          await replaceFiles(join(root, 'uploads'));
        } catch (error) {
          await swap(live, previous, scratch);
          throw error;
        }
        logger.info({ backupId: manifest.backupId, files }, 'Restore finished');
        return { manifest, signer, files, previousDatabase: previous };
      } finally {
        await drop(reference).catch(() => undefined);
        await drop(scratch).catch(() => undefined);
      }
    }),
  );
}
/** Every sign-in ends. Ways in, backup keys, OneDrive and S3 come from the running server, so a restore never brings back a password or passkey someone has since replaced. So do removals, roles and the access matrix: it never gives back access someone has since lost. */
async function carryOver(live: string, scratch: string): Promise<void> {
  const take = ['credentials', 'passkeys', 'recovery_codes'],
    whole = ['role_access', 'backup_recipients', 'backup_runs', 'onedrive_connection'];
  const now = await withOwner(live, async (c) => {
    if (!(await c.query(`select to_regclass('public.households') as t`)).rows[0].t) return null;
    const household = (await c.query<{ id: string }>('select id from households')).rows[0];
    if (!household) return null;
    const rows: Record<string, unknown> = {};
    for (const t of ['members', ...take, ...whole])
      rows[t] = (await c.query(`select coalesce(json_agg(x), '[]') as r from ${t} x`)).rows[0].r;
    const s3 = (
      await c.query(`select coalesce(json_agg(x), '[]') as r from system_settings x where starts_with(key, 's3_')`)
    ).rows[0].r;
    return { household: household.id, rows, s3 };
  });
  await withOwner(scratch, async (c) => {
    await c.query('begin');
    await c.query(
      'delete from sessions; delete from oauth_tokens; delete from oauth_codes; delete from auth_challenges; delete from invitations; delete from approved_devices; update mcp_clients set revoked_at = coalesce(revoked_at, now())',
    );
    // Whatever runs here now: an older certificate is one AWS may no longer trust, a bucket since disconnected stays so,
    // and a new server never signs in to AWS as the old one.
    await c.query(`delete from system_settings where starts_with(key, 's3_')`);
    if (now && (await c.query('select 1 from households where id = $1', [now.household])).rowCount) {
      await c.query(
        'update members m set deleted_at = coalesce(r.deleted_at, m.deleted_at), role = r.role from json_populate_recordset(null::members, $1) r where r.id = m.id',
        [JSON.stringify(now.rows['members'])],
      );
      for (const t of take) {
        await c.query(`delete from ${t}`);
        await c.query(
          `insert into ${t} select * from json_populate_recordset(null::${t}, $1) r where exists (select 1 from members m where m.id = r.member_id)`,
          [JSON.stringify(now.rows[t])],
        );
      }
      for (const t of whole) {
        await c.query(`delete from ${t}`);
        await c.query(
          `insert into ${t} select * from json_populate_recordset(null::${t}, $1) r ${t === 'onedrive_connection' ? 'where exists (select 1 from members m where m.id = r.connected_by)' : ''}`,
          [JSON.stringify(now.rows[t])],
        );
      }
      await c.query('insert into system_settings select * from json_populate_recordset(null::system_settings, $1)', [
        JSON.stringify(now.s3),
      ]);
    }
    if (
      !(
        await c.query(
          `select 1 from members m join credentials c on c.member_id = m.id where m.role = 'owner' and m.deleted_at is null`,
        )
      ).rowCount
    )
      throw invalid(
        'Nobody could manage the household after this restore, so nothing was changed.',
        'RESTORE_NO_OWNER',
      );
    await c.query('commit');
  });
}
async function swap(live: string, replacement: string, keepAs: string): Promise<void> {
  await withOwner('postgres', async (c) => {
    await c.query(`drop database if exists ${ident(keepAs)} with (force)`);
    await c.query(`alter database ${ident(live)} allow_connections false`);
    try {
      for (let i = 0; ; i++) {
        const { rowCount } = await c.query(
          'select pg_terminate_backend(pid) from pg_stat_activity where datname = any($1) and pid <> pg_backend_pid()',
          [[live, replacement]],
        );
        if (!rowCount) break;
        if (i > 50) throw new Error('Database sessions did not end');
        await new Promise((r) => setTimeout(r, 200));
      }
      await c.query('begin');
      await c.query(`alter database ${ident(live)} rename to ${ident(keepAs)}`);
      await c.query(`alter database ${ident(replacement)} rename to ${ident(live)}`);
      await c.query('commit');
    } catch (error) {
      await c.query('rollback').catch(() => undefined);
      await c.query(`alter database ${ident(live)} allow_connections true`).catch(() => undefined);
      throw error;
    }
    await c.query(`alter database ${ident(keepAs)} allow_connections true`);
    await c.query(`grant connect on database ${ident(live)} to ${ident(config().DB_USER)}`);
  });
}
async function move(from: string, to: string): Promise<void> {
  await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EXDEV') throw error;
    await cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true, force: true });
  });
}
/** Entry by entry, since the files directory is a mount point. Undone on failure. */
async function replaceFiles(from: string): Promise<void> {
  const files = config().FILES_PATH,
    keep = join(config().BACKUPS_PATH, '.before-restore');
  await rm(keep, { recursive: true, force: true });
  await mkdir(keep, { recursive: true, mode: 0o700 });
  await mkdir(files, { recursive: true, mode: 0o700 });
  const aside: string[] = [],
    placed: string[] = [];
  try {
    for (const name of await readdir(files)) {
      await move(join(files, name), join(keep, name));
      aside.push(name);
    }
    for (const name of await readdir(from).catch(() => [] as string[])) {
      placed.push(name);
      await move(join(from, name), join(files, name));
    }
  } catch (error) {
    for (const name of placed) await rm(join(files, name), { recursive: true, force: true });
    for (const name of aside) await move(join(keep, name), join(files, name));
    throw error;
  }
}
export async function verifyBackup(
  ctx: Ctx,
  fileName: string,
  fileKey: Buffer,
): Promise<{ files: number; rows: number }> {
  const record = (verifyError: string | null) =>
    system(ctx.householdId, async () => {
      await db()
        .updateTable('backupRuns')
        .set({ verifiedAt: new Date(), verifyError })
        .where('fileName', '=', fileName)
        .execute();
      await audit('backup.verified', ctx, { fileName, ok: !verifyError });
    });
  try {
    const r = await restoreBackup(backupPath(fileName), { key: { fileKey }, verifyOnly: true });
    await record(null);
    return { files: r.files, rows: Object.values(r.manifest.rowCounts).reduce((a, b) => a + b, 0) };
  } catch (error) {
    if (!(error instanceof AppError && ['BACKUP_WRONG_KEY', 'BACKUP_RUNNING'].includes(error.code)))
      await record(error instanceof AppError ? error.message : 'The check failed. The server log says why.');
    throw error;
  }
}

import { createReadStream, existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError, conflict } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, today, withAuth, withScope } from '../db/db.ts';
import { audit } from '../services/audit.ts';
import { notify } from '../services/notify.ts';
import { detectBackupFormat, isBackupFileName } from './format.ts';
import {
  RoleSessionError,
  arnRegion,
  certificateExpiry,
  createClientIdentity,
  createRoleSession,
  type ClientIdentity,
} from './roles-anywhere.ts';
import { S3_FOLDER, S3_TEMPLATE_FILE_NAME, s3Template } from './s3-template.ts';

/**
 * Copies of the backups in an S3 bucket of the household's own AWS account. This server signs in as an IAM role with a
 * certificate it made itself (roles-anywhere.ts), so no AWS key is stored.
 *
 * There is one way to copy, {@link copyMissing}: every backup here the bucket doesn't have. A new backup, a start,
 * connecting and Copy now all run it, so a copy that failed is made by the next one. All of this runs in one process,
 * the worker, which knows what is being copied: the web process asks it (worker-client.ts).
 */
const CERTIFICATE_NAME = 'Loosely Planned backups';
/** Backups are sent in parts of this size, two at a time: at most 32 MB of one in memory. */
const PART_SIZE = 16 * 1024 * 1024;
const PARTS_AT_ONCE = 2;
const CONNECT_TIMEOUT_MS = 15_000;
/** A connection to S3 with nothing sent or received for this long is given up on. */
const IDLE_TIMEOUT_MS = 120_000;
/** A person waits for a list, tries included, this long at most. */
let listTimeoutMs = 30_000;
/** How long before the certificate ends people are told. The page has the same (web/src/pages/s3.tsx). */
const ENDS_SOON_MS = 90 * 86_400_000;

const system = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);

let endpoints: { rolesAnywhere: string; s3: string } | undefined;
/** For tests: a stand-in for AWS. */
export const setS3Endpoints = (e: typeof endpoints, listTimeout = 30_000): void => {
  endpoints = e;
  listTimeoutMs = listTimeout;
};
/** Ends every list a person waits for, when the process stops. */
let stopping = new AbortController();

// ── What is stored ───────────────────────────────────────────────────────────────────
const arn = (what: string, pattern: RegExp) =>
  z.string().trim().max(2048).regex(pattern, `That isn’t a ${what}’s ARN.`);
const RESOURCE = '[a-z]{2}(-[a-z]+)+-\\d:\\d{12}';
/** The stack's four outputs. The address of AWS that is called comes from an ARN's region, so their shape is checked. */
const outputs = z.strictObject({
  bucket: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'That isn’t a bucket’s name.'),
  trustAnchorArn: arn(
    'trust anchor',
    new RegExp(`^arn:aws(-us-gov)?:rolesanywhere:${RESOURCE}:trust-anchor/[0-9a-f-]{36}$`),
  ),
  profileArn: arn('profile', new RegExp(`^arn:aws(-us-gov)?:rolesanywhere:${RESOURCE}:profile/[0-9a-f-]{36}$`)),
  roleArn: arn('role', /^arn:aws(-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]+$/),
});
export type S3Connection = z.infer<typeof outputs>;
const account = (text: string) => text.split(':')[4];
const s3Connection = outputs
  .refine(
    (c) =>
      arnRegion(c.profileArn) === arnRegion(c.trustAnchorArn) && account(c.profileArn) === account(c.trustAnchorArn),
    {
      path: ['profileArn'],
      message: 'That profile is in another account or region than the trust anchor.',
    },
  )
  .refine((c) => account(c.roleArn) === account(c.trustAnchorArn), {
    path: ['roleArn'],
    message: 'That role is in another account than the trust anchor.',
  });
const lastCopy = z.object({
  finishedAt: z.string(),
  copied: z.number(),
  failed: z.number(),
  /** Why, in plain words, when not everything was copied. */
  problem: z.string().nullable(),
});
export type S3LastCopy = z.infer<typeof lastCopy>;
/** The rows of system_settings, whose names start with `s3_`: a restore keeps the running server's (service.ts). */
const stored = {
  s3_certificate: z.object({ certificate: z.string(), authority: z.string(), privateKeySealed: z.string() }),
  s3_connection: outputs.extend({ autoCopy: z.boolean() }),
  s3_last_copy: lastCopy,
};
type Key = keyof typeof stored;
const KEY_CONTEXT = 'system_settings:s3_certificate';

async function read<K extends Key>(key: K): Promise<z.infer<(typeof stored)[K]> | null> {
  const row = await db().selectFrom('systemSettings').select('value').where('key', '=', key).executeTakeFirst();
  return row ? (stored[key].parse(row.value) as z.infer<(typeof stored)[K]>) : null;
}
async function write<K extends Key>(key: K, data: z.infer<(typeof stored)[K]>): Promise<void> {
  const value = JSON.stringify(data);
  await db()
    .insertInto('systemSettings')
    .values({ key, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value, updatedAt: new Date() }))
    .execute();
}
const forget = (...keys: Key[]) => db().deleteFrom('systemSettings').where('key', 'in', keys).execute();

const notConnected = () => conflict('Backups aren’t connected to an S3 bucket yet.', 'S3_NOT_CONNECTED');
const noCertificate = () =>
  conflict('This server has no certificate for AWS yet. Download the template first.', 'S3_NO_CERTIFICATE');

let writing: Promise<unknown> = Promise.resolve();
/** Run `work`, which reads settings and writes them, after any other. */
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = writing.then(work);
  writing = run.catch(() => undefined);
  return run;
}

/** What this server signs in with: its certificate, and the private key unsealed. */
async function identity(householdId: string): Promise<ClientIdentity> {
  const c = await system(householdId, () => read('s3_certificate'));
  if (!c) throw noCertificate();
  if (certificateExpiry(c.certificate).getTime() <= Date.now())
    throw conflict(
      'This server’s certificate for AWS has ended. Make a new one, and update the stack with its template.',
      'S3_CERTIFICATE_ENDED',
    );
  try {
    return { certificate: c.certificate, privateKey: openSealed(c.privateKeySealed, KEY_CONTEXT).toString() };
  } catch (err) {
    logger.error({ err }, 'The private key of the certificate for AWS did not open');
    throw conflict(
      'This server can’t open its certificate’s private key. Make a new certificate, and update the stack with its template.',
      'S3_KEY_UNREADABLE',
    );
  }
}

// ── Talking to S3 ────────────────────────────────────────────────────────────────────
// Loaded when S3 is used: the web process never does, and most households may not.
const sdk = () => import('@aws-sdk/client-s3');

/** An error answer from S3: its name and status, never its text. */
const s3Answer = (error: unknown): { name: string; status: number | undefined } | null =>
  error instanceof Error && '$metadata' in error
    ? { name: error.name, status: (error.$metadata as { httpStatusCode?: number }).httpStatusCode }
    : null;
/**
 * What to log of an error from the SDK, which carries every field of S3's answer: that can include the session token.
 * RoleSessionError and errors of our own are logged whole.
 */
const loggable = (error: unknown): unknown => {
  if (!(error instanceof Error && '$metadata' in error)) return error;
  const { httpStatusCode: status, requestId } = error.$metadata as { httpStatusCode?: number; requestId?: string };
  const { code } = error as NodeJS.ErrnoException;
  return { name: error.name, status, requestId, code, message: status ? undefined : error.message };
};
/** What to tell a person about a failed copy: by its kind, never its text, which is logged. */
function problemOf(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (['EIO', 'EACCES', 'EPERM', 'ESTALE'].includes((error as NodeJS.ErrnoException | null)?.code ?? ''))
    return 'This server couldn’t read its own backups. The server log says why.';
  if (error instanceof RoleSessionError) {
    if (error.status === 403)
      return 'AWS didn’t accept this server’s certificate for that role. Check that the stack was made, or updated, with the template downloaded last, that its trust anchor is on, and that this server’s clock is right.';
    if (error.status === 404)
      return 'AWS has no trust anchor, profile or role with those ARNs. Copy them again from the stack’s outputs.';
    return `AWS couldn’t sign this server in (${error.status}). Try again in a few minutes.`;
  }
  const answer = s3Answer(error);
  if (answer?.name === 'NoSuchBucket') return 'There is no S3 bucket with that name.';
  if (answer?.status === 403) return 'The role isn’t allowed to list that S3 bucket, or to add backups to it.';
  if (answer?.status) return 'S3 couldn’t take the request. The server log says why.';
  return 'AWS couldn’t be reached. The server log says why.';
}

/**
 * An S3 client signed in as the role, for one piece of work: the SDK renews the credentials before they end. Once
 * `stop` aborts, its requests end and it makes no other (the SDK would send an ended one again), but the one that
 * clears up a half-sent upload.
 */
async function openClient(connection: S3Connection, who: ClientIdentity, stop?: AbortSignal): Promise<S3Client> {
  const { S3Client: Client } = await sdk();
  const client = new Client({
    region: arnRegion(connection.trustAnchorArn),
    // A bucket named by hand may be in another region than the trust anchor.
    followRegionRedirects: true,
    credentials: () => createRoleSession(connection, who, { endpoint: endpoints?.rolesAnywhere, signal: stop }),
    // Otherwise a request of 2 MB or more gets an agent of its own, which destroy() doesn't end.
    expectContinueHeader: false,
    requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, socketTimeout: IDLE_TIMEOUT_MS },
    ...(endpoints ? { endpoint: endpoints.s3, forcePathStyle: true } : {}),
  });
  if (stop) {
    // Innermost of its step, so it runs for each try of a request.
    client.middlewareStack.add(
      (next, context) => (args) => {
        if (context['commandName'] !== 'AbortMultipartUploadCommand') stop.throwIfAborted();
        return next(args);
      },
      { step: 'finalizeRequest', priority: 'low', name: 'stopCopying' },
    );
    stop.addEventListener('abort', () => client.destroy(), { once: true });
  }
  return client;
}
/** The size in bytes of each file in the bucket's folder, by name. */
async function sizesThere(connection: S3Connection, client: S3Client): Promise<Map<string, number>> {
  const { paginateListObjectsV2 } = await sdk();
  const sizes = new Map<string, number>();
  for await (const page of paginateListObjectsV2({ client }, { Bucket: connection.bucket, Prefix: S3_FOLDER }))
    for (const o of page.Contents ?? []) if (o.Key) sizes.set(o.Key.slice(S3_FOLDER.length), o.Size ?? 0);
  return sizes;
}
/** The same for a person who asked: a failure is a refusal that says why. */
async function listBucket(connection: S3Connection, who: ClientIdentity): Promise<Map<string, number>> {
  const client = await openClient(
    connection,
    who,
    AbortSignal.any([stopping.signal, AbortSignal.timeout(listTimeoutMs)]),
  );
  try {
    return await sizesThere(connection, client);
  } catch (err) {
    logger.warn({ err: loggable(err) }, 'Could not list the backups in S3');
    throw new AppError(502, 'S3_REFUSED', problemOf(err));
  } finally {
    client.destroy();
  }
}
async function upload(connection: S3Connection, client: S3Client, fileName: string, stop: AbortController) {
  const { Upload } = await import('@aws-sdk/lib-storage');
  const body = createReadStream(join(config().BACKUPS_PATH, fileName));
  try {
    await new Upload({
      client,
      params: {
        Bucket: connection.bucket,
        Key: `${S3_FOLDER}${fileName}`,
        Body: body,
        ContentType: 'application/octet-stream',
        // Only as a new object: the role isn't allowed to replace one.
        IfNoneMatch: '*',
      },
      abortController: stop,
      partSize: PART_SIZE,
      queueSize: PARTS_AT_ONCE,
    }).done();
  } finally {
    body.destroy();
  }
}

// ── Copying ──────────────────────────────────────────────────────────────────────────
/** The copy running or last run: the next one waits for it. */
let current: Promise<unknown> = Promise.resolve();
/** A copy waiting for the one running. It will see every backup there is by then, so one is enough. */
let waiting: Promise<S3LastCopy | null> | null = null;
let running = 0;
/** Stops the copy running, when what it copies to is no longer what is set. */
let stopper: AbortController | null = null;
/** Goes up when the process stops, so that a copy still waiting isn't started. */
let round = 0;

/**
 * Copy every backup the bucket doesn't have, one run at a time. Answers how it went, which is also kept for the page:
 * null when not connected, or stopped. Never rejects.
 */
export function copyMissing(householdId: string): Promise<S3LastCopy | null> {
  if (waiting) return waiting;
  const mine = round;
  const run = current.then(async () => {
    waiting = null;
    try {
      return mine === round ? await copyOnce(householdId) : null;
    } catch (err) {
      logger.error({ err }, 'Could not record how copying backups to S3 went');
      return null;
    } finally {
      running--;
    }
  });
  running++;
  waiting = run;
  current = run;
  return run;
}
async function copyOnce(householdId: string): Promise<S3LastCopy | null> {
  // Before the connection is read, so one ended after that stops this run.
  const stop = new AbortController();
  stopper = stop;
  const connection = await system(householdId, () => read('s3_connection'));
  if (!connection) return null;
  let copied = 0,
    failed = 0,
    problem: string | null = null,
    client: S3Client | null = null;
  try {
    client = await openClient(connection, await identity(householdId), stop.signal);
    const there = await sizesThere(connection, client);
    // The newest first: the one that matters most.
    const names = (await readdir(config().BACKUPS_PATH)).filter(isBackupFileName).sort().reverse();
    for (const fileName of names) {
      if (stop.signal.aborted) break;
      if (there.has(fileName)) continue;
      const path = join(config().BACKUPS_PATH, fileName);
      try {
        // Never a file that isn't encrypted, whatever its name says.
        if ((await detectBackupFormat(path)) !== 'age') {
          logger.warn({ fileName }, 'Not copied to S3: it is not an encrypted backup');
          continue;
        }
        await upload(connection, client, fileName, stop);
        copied++;
        logger.info({ fileName }, 'Backup copied to S3');
      } catch (err) {
        // Not failures: stopped, deleted since it was listed, or in the bucket since that was.
        if (stop.signal.aborted) break;
        if (!existsSync(path) || s3Answer(err)?.name === 'PreconditionFailed') continue;
        failed++;
        problem ??= problemOf(err);
        logger.error({ err: loggable(err), fileName }, 'A backup was not copied to S3');
      }
    }
  } catch (err) {
    problem = problemOf(err);
    if (!stop.signal.aborted) logger.error({ err: loggable(err) }, 'Backups were not copied to S3');
  } finally {
    client?.destroy();
  }
  const result: S3LastCopy = { finishedAt: new Date().toISOString(), copied, failed, problem };
  return exclusive(async () => {
    // Not over a connection changed or ended meanwhile, whose page would show this one's result.
    if (stop.signal.aborted) return null;
    await system(householdId, () => write('s3_last_copy', result));
    return result;
  });
}

const tellOwners = async (title: string, body: string, sourceKey: string): Promise<void> => {
  const owners = await db().selectFrom('members').select('id').where('role', '=', 'owner').execute();
  await notify(
    owners.map((m) => m.id),
    { kind: 'backup', title, body, link: '/settings/backups', sourceKey },
  );
};
/**
 * After a backup was made, and when the server starts, since a copy may have been cut short: copy what is missing,
 * unless that is off. The owners are told when it failed, and when the certificate ends soon. Never rejects.
 */
export async function copyAutomatically(householdId: string): Promise<void> {
  try {
    const connection = await system(householdId, async () => {
      const c = await read('s3_connection'),
        certificate = c && (await read('s3_certificate')),
        ends = certificate && certificateExpiry(certificate.certificate);
      if (ends && ends.getTime() > Date.now() && ends.getTime() - Date.now() < ENDS_SOON_MS)
        await tellOwners(
          'The certificate for AWS ends soon',
          'Make a new one and update the stack with its template, or backups stop being copied to S3.',
          `s3-certificate:${ends.toISOString()}`,
        );
      return c;
    });
    if (!connection?.autoCopy) return;
    const problem = (await copyMissing(householdId))?.problem;
    if (problem)
      await system(householdId, async () =>
        tellOwners('Backups were not copied to S3', problem, `s3-copy:${await today()}`),
      );
  } catch (err) {
    logger.error({ err }, 'Could not copy backups to S3');
  }
}
export async function copyAtStart(): Promise<void> {
  try {
    const h = await withAuth(() => db().selectFrom('households').select('id').executeTakeFirst());
    if (h) await copyAutomatically(h.id);
  } catch (err) {
    logger.error({ err }, 'Could not look for backups to copy to S3');
  }
}
/** End the copy running and any list, when the process stops. The next start copies what is missing. */
export async function halt(): Promise<void> {
  round++;
  stopping.abort();
  stopping = new AbortController();
  stopper?.abort();
  await current;
}

// ── What the Owner does in Settings ──────────────────────────────────────────────────
async function status(ctx: Ctx) {
  // Before what is stored is read: a copy that ends meanwhile would be over here, with the result of the one before.
  const copying = running > 0;
  const [certificate, connection, last] = await system(ctx.householdId, async () => [
    await read('s3_certificate'),
    await read('s3_connection'),
    await read('s3_last_copy'),
  ]);
  return {
    certificateEndsAt: certificate ? certificateExpiry(certificate.certificate).toISOString() : null,
    connection: connection && { bucket: connection.bucket, folder: S3_FOLDER, autoCopy: connection.autoCopy },
    copying: !!connection && copying,
    lastCopy: connection && last,
  };
}
export type S3Status = Awaited<ReturnType<typeof status>>;

/**
 * Make this server a certificate. AWS trusts it once the stack has it, so one it can sign in with stays unless asked
 * to `replace` it: another browser tab would otherwise end a working connection.
 */
const makeCertificate = (ctx: Ctx, replace: boolean): Promise<{ made: boolean }> =>
  exclusive(async () => {
    if (!replace) {
      const usable = await identity(ctx.householdId).then(
        () => true,
        (error: unknown) => {
          if (error instanceof AppError) return false;
          throw error;
        },
      );
      if (usable) return { made: false };
    }
    const { privateKey, ...certificates } = createClientIdentity(CERTIFICATE_NAME);
    await system(ctx.householdId, async () => {
      await write('s3_certificate', { ...certificates, privateKeySealed: seal(privateKey, KEY_CONTEXT) });
      await audit('s3.certificate_made', ctx);
    });
    return { made: true };
  });

/** Save where backups go, once AWS has let this server list the bucket, and start copying. Else nothing is saved. */
async function connect(ctx: Ctx, connection: S3Connection): Promise<void> {
  const who = await identity(ctx.householdId);
  await listBucket(connection, who);
  await exclusive(async () => {
    await system(ctx.householdId, async () => {
      // Listing takes seconds: a certificate replaced or forgotten since isn't the one AWS let in.
      if ((await read('s3_certificate'))?.certificate !== who.certificate)
        throw conflict(
          'This server’s certificate for AWS was changed meanwhile, so nothing was saved. Try again.',
          'S3_CHANGED',
        );
      await write('s3_connection', { ...connection, autoCopy: (await read('s3_connection'))?.autoCopy ?? true });
      await forget('s3_last_copy');
      await audit('s3.connected', ctx, { bucket: connection.bucket });
    });
    stopper?.abort();
  });
  void copyMissing(ctx.householdId);
}
/** Forget the bucket and the certificate, and stop a copy running. The copies in the bucket stay. */
const disconnect = (ctx: Ctx): Promise<void> =>
  exclusive(async () => {
    await system(ctx.householdId, async () => {
      await forget('s3_certificate', 's3_connection', 's3_last_copy');
      await audit('s3.disconnected', ctx);
    });
    stopper?.abort();
  });

const nothing = z.strictObject({});
const command = <I extends z.ZodType, O>(input: I, run: (ctx: Ctx, input: z.output<I>) => Promise<O>) => ({
  input,
  run,
});
/** Everything the web process may ask of S3, by name. Both processes check the input. */
export const s3Commands = {
  status: command(nothing, status),
  /** The backups in the bucket. Listing gives their sizes without reading one, which the role can't. */
  files: command(nothing, async (ctx) => {
    const connection = await system(ctx.householdId, () => read('s3_connection'));
    if (!connection) throw notConnected();
    const there = await listBucket(connection, await identity(ctx.householdId));
    return [...there].map(([fileName, size]) => ({ fileName, size }));
  }),
  certificate: command(z.strictObject({ replace: z.boolean() }), (ctx, i) => makeCertificate(ctx, i.replace)),
  template: command(nothing, async (ctx) => {
    const c = await system(ctx.householdId, () => read('s3_certificate'));
    if (!c) throw noCertificate();
    return { fileName: S3_TEMPLATE_FILE_NAME, template: s3Template(c.authority, config().BACKUP_KEEP_DAYS) };
  }),
  connect: command(s3Connection, connect),
  settings: command(z.strictObject({ autoCopy: z.boolean() }), (ctx, { autoCopy }) =>
    exclusive(() =>
      system(ctx.householdId, async () => {
        const connection = await read('s3_connection');
        if (!connection) throw notConnected();
        await write('s3_connection', { ...connection, autoCopy });
      }),
    ),
  ),
  copy: command(nothing, async (ctx) => {
    if (!(await system(ctx.householdId, () => read('s3_connection')))) throw notConnected();
    void copyMissing(ctx.householdId);
  }),
  disconnect: command(nothing, disconnect),
};
export type S3Command = keyof typeof s3Commands;
export type S3Answer<K extends S3Command> = Awaited<ReturnType<(typeof s3Commands)[K]['run']>>;
export const isS3Command = (name: string): name is S3Command => Object.hasOwn(s3Commands, name);
export async function runS3<K extends S3Command>(ctx: Ctx, name: K, input: unknown): Promise<S3Answer<K>> {
  const c = s3Commands[name] as { input: z.ZodType; run: (ctx: Ctx, input: unknown) => Promise<unknown> };
  return (await c.run(ctx, c.input.parse(input))) as S3Answer<K>;
}

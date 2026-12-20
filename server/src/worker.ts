/**
 * The backup worker: the one long-running process with the database owner's password. It makes the nightly backup, and
 * makes or checks one when the web process asks, on the internal network only. Restores are a command run here by hand.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { createBackup, verifyBackup } from './backup/service.ts';
import { workerKey } from './backup/worker-client.ts';
import { config, startupProblems } from './core/config.ts';
import type { Ctx } from './core/context.ts';
import { sameText } from './core/crypto.ts';
import { AppError } from './core/errors.ts';
import { logger } from './core/logger.ts';
import { pool } from './db/db.ts';
import { assertServingRole, pendingMigrations } from './db/migrate.ts';
import { startJobs } from './services/jobs.ts';

const problems = startupProblems();
if (problems.length) {
  logger.fatal({ problems }, 'Not starting');
  process.exit(1);
}
await mkdir(config().BACKUPS_PATH, { recursive: true, mode: 0o700 });
const pending = await pendingMigrations(pool);
if (pending.length) {
  logger.fatal({ pending }, 'Not starting: run the migrate service first');
  process.exit(1);
}
await assertServingRole(pool);

const asker = z.strictObject({ householdId: z.uuid(), memberId: z.uuid(), memberName: z.string().max(200) });
const routes: [RegExp, (m: RegExpExecArray, body: unknown) => Promise<unknown>][] = [
  [
    /^\/backups$/,
    async (_m, body) => {
      const a = asker.parse(body);
      return createBackup(a.householdId, 'manual').then(({ fileName, size }) => ({ fileName, size }));
    },
  ],
  [
    /^\/backups\/([\w.-]+)\/verify$/,
    async (m, body) => {
      const a = asker.extend({ fileKey: z.base64().length(24) }).parse(body);
      return verifyBackup(
        { householdId: a.householdId, memberId: a.memberId, memberName: a.memberName } as Ctx,
        decodeURIComponent(m[1]!),
        Buffer.from(a.fileKey, 'base64'),
      );
    },
  ],
];
const read = async (req: IncomingMessage): Promise<unknown> => {
  let text = '';
  for await (const chunk of req) {
    text += String(chunk);
    if (text.length > 10_000) throw new AppError(413, 'TOO_LARGE', 'Too large.');
  }
  return text ? (JSON.parse(text) as unknown) : {};
};
const answer = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};
const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    answer(res, 200, { ok: true });
    return;
  }
  const route =
    req.method === 'POST'
      ? routes.map(([re, fn]) => [re.exec(req.url ?? ''), fn] as const).find(([m]) => m)
      : undefined;
  if (!route) {
    answer(res, 404, { error: 'There is nothing here.', code: 'NOT_FOUND' });
    return;
  }
  // It also listens where Caddy and OneDrive's network are: only the web process holds the key.
  if (!sameText(req.headers.authorization ?? '', `Bearer ${workerKey()}`)) {
    answer(res, 401, { error: 'Only the app can ask the backup worker.', code: 'UNAUTHORIZED' });
    return;
  }
  void read(req)
    .then((body) => route[1](route[0]!, body))
    .then(
      (out) => answer(res, 200, out),
      (error: unknown) => {
        if (error instanceof AppError) answer(res, error.status, { error: error.message, code: error.code });
        else if (error instanceof z.ZodError || error instanceof SyntaxError)
          answer(res, 400, { error: 'That request is not one the worker takes.', code: 'INVALID' });
        else {
          logger.error({ err: error }, 'The worker failed');
          answer(res, 500, { error: 'The backup service could not do that. Its log says why.', code: 'BACKUP_FAILED' });
        }
      },
    );
});
server.requestTimeout = 30 * 60_000;
server.listen(config().WORKER_PORT, () => logger.info({ port: config().WORKER_PORT }, 'The backup worker is up'));
const stopJobs = startJobs({ household: false, backups: true });
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'Stopping');
    server.close(
      () =>
        void stopJobs()
          .then(() => pool.end())
          .finally(() => process.exit(0)),
    );
    server.closeIdleConnections();
  });

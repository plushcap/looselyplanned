import { mkdir } from 'node:fs/promises';
import { config, startupProblems } from './core/config.ts';
import { logger } from './core/logger.ts';
import { pool } from './db/db.ts';
import { assertServingRole, migrate, pendingMigrations } from './db/migrate.ts';
import { needsSetup } from './auth/service.ts';
import { createApp } from './http/app.ts';
import { fillCardDigits, resealMovedFiles, startJobs } from './services/jobs.ts';

const problems = startupProblems();
if (problems.length) {
  logger.fatal({ problems }, 'Not starting');
  process.exit(1);
}
await mkdir(config().FILES_PATH, { recursive: true, mode: 0o700 });
await mkdir(config().BACKUPS_PATH, { recursive: true, mode: 0o700 });
if (config().SERVICE === 'all') {
  const applied = await migrate();
  if (applied.length) logger.info({ applied }, 'Migrations applied');
} else {
  // Applied by the migrate service, which alone holds the owner's password with this one.
  const pending = await pendingMigrations(pool);
  if (pending.length) {
    logger.fatal({ pending }, 'Not starting: run the migrate service first');
    process.exit(1);
  }
}
await assertServingRole(pool);
// Before anyone can ask for a file a migration moved.
const resealed = await resealMovedFiles();
await fillCardDigits();
if (resealed) logger.info({ resealed }, 'Moved files sealed to their new rows');
const server = createApp().listen(config().PORT, () =>
  logger.info({ port: config().PORT, version: config().APP_VERSION }, 'Loosely Planned is up'),
);
// Time for the largest file to come in over a slow line.
server.requestTimeout = 15 * 60_000;
if (await needsSetup())
  logger.info('No household yet. Run the setup-code script on this server, then open the app to set it up.');
const stopJobs = startJobs({ household: true, backups: config().SERVICE === 'all' });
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

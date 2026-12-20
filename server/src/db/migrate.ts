import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { config, secret } from '../core/config.ts';

const DIR = new URL('../../migrations/', import.meta.url);

export const ownerClient = (database = config().DB_NAME): pg.Client =>
  new pg.Client({
    host: config().DB_HOST,
    port: config().DB_PORT,
    database,
    user: config().DB_OWNER,
    password: secret('db_owner_password'),
  });

/** Apply pending migrations as the owner, then give the serving role its login and only the rights it needs. */
export async function migrate(database = config().DB_NAME): Promise<string[]> {
  const client = ownerClient(database);
  await client.connect();
  try {
    await client.query(`select pg_advisory_lock(hashtext('lp-migrate'))`);
    await client.query(
      `create table if not exists schema_migrations (version text primary key, checksum text not null, applied_at timestamptz not null default now())`,
    );
    const done = new Map(
      (
        await client.query<{ version: string; checksum: string }>('select version, checksum from schema_migrations')
      ).rows.map((r) => [r.version, r.checksum]),
    );
    const files = (await readdir(DIR)).filter((f) => /^\d{14}_\w+\.sql$/.test(f)).sort();
    const versions = new Set(files.map((f) => f.slice(0, 14)));
    for (const v of done.keys())
      if (!versions.has(v))
        throw new Error(
          `The database has migration ${v}, which this version doesn't know. Run the newer version, or restore a backup.`,
        );
    const applied: string[] = [];
    for (const file of files) {
      const text = (await readFile(new URL(file, DIR), 'utf8')).replaceAll('\r\n', '\n');
      const version = file.slice(0, 14),
        checksum = createHash('sha256').update(text).digest('hex');
      if (done.has(version)) {
        if (done.get(version) !== checksum)
          throw new Error(`Migration ${file} was changed after it was applied. Add a new migration instead.`);
        continue;
      }
      await client.query('begin');
      try {
        await client.query(text);
        await client.query('insert into schema_migrations (version, checksum) values ($1, $2)', [version, checksum]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
      applied.push(file);
    }
    await grantServingRole(client);
    return applied;
  } finally {
    await client.end();
  }
}

async function grantServingRole(client: pg.Client): Promise<void> {
  const role = client.escapeIdentifier(config().DB_USER);
  const exists = await client.query('select 1 from pg_roles where rolname = $1', [config().DB_USER]);
  const attributes = `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD ${client.escapeLiteral(secret('db_app_password'))}`;
  await client.query(`${exists.rowCount ? 'ALTER' : 'CREATE'} ROLE ${role} WITH ${attributes}`);
  await client.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO ${role};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
    REVOKE ALL ON schema_migrations FROM ${role}; GRANT SELECT ON schema_migrations TO ${role};
    REVOKE UPDATE ON audit_log FROM ${role}`);
}

/** Migrations this version has that the database doesn't, read as the serving role: the migrate service applies them. */
export async function pendingMigrations(pool: pg.Pool): Promise<string[]> {
  const files = (await readdir(DIR)).filter((f) => /^\d{14}_\w+\.sql$/.test(f)).sort();
  const done = new Set(
    (await pool.query<{ version: string }>('select version from schema_migrations')).rows.map((r) => r.version),
  );
  return files.filter((f) => !done.has(f.slice(0, 14)));
}

/** The server refuses to serve as a role that row-level security doesn't bind. */
export async function assertServingRole(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ bad: boolean }>(`select (rolsuper or rolbypassrls or exists (
    select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and pg_has_role(current_user, c.relowner, 'MEMBER'))) as bad
    from pg_roles where rolname = current_user`);
  if (rows[0]?.bad !== false)
    throw new Error('The serving database role can bypass row-level security. Serve as lp_app.');
}

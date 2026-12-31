import { AsyncLocalStorage } from 'node:async_hooks';
import { CamelCasePlugin, Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import { config, secret } from '../core/config.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import type { DB } from './schema.generated.ts';

// Calendar dates and times stay text ('YYYY-MM-DD'): a Date would move them across time zones.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);
pg.types.setTypeParser(pg.types.builtins.TIME, (v) => v);
// Counts and cents fit in a JS number (below 2^53).
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export const pool = new pg.Pool({
  host: config().DB_HOST,
  port: config().DB_PORT,
  database: config().DB_NAME,
  user: config().DB_USER,
  password: () => secret('db_app_password'),
  max: config().DB_POOL_MAX,
  // Wait for a free connection, but not for ever: a request nobody can serve is refused.
  connectionTimeoutMillis: 30_000,
  options:
    '-c TimeZone=UTC -c statement_timeout=30000 -c lock_timeout=10000 -c idle_in_transaction_session_timeout=60000',
});
// A connection the server ends (a restore, a restart, a transaction left idle too long) must not end the process. The
// pool hears only of idle ones; one in use tells its own client, whose next query then fails by itself.
pool.on('error', () => undefined);
pool.on('connect', (client) => {
  client.on('error', () => undefined);
});
/** How the pool says that a connection took too long: one of its own to come free, or a new one to open. */
const NO_CONNECTION = ['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout'];
const base = new Kysely<DB>({
  dialect: new PostgresDialect({ pool }),
  plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
});

export type Scope =
  | { kind: 'member'; householdId: string; memberId: string; agentScopes?: readonly string[] | undefined }
  | { kind: 'auth' }
  | { kind: 'system'; householdId: string };
interface Hooks {
  committed: (() => Promise<void>)[];
  rolledBack: (() => Promise<void>)[];
}
const current = new AsyncLocalStorage<{ trx: Transaction<DB>; scope: Scope; hooks: Hooks; as: string }>();

/**
 * Run `fn` in a transaction whose settings the row-level security policies read. They are
 * transaction-local, so a pooled connection never carries them to the next request. No
 * network I/O inside: it would hold the connection and its locks.
 */
export async function withScope<T>(scope: Scope, fn: () => Promise<T>): Promise<T> {
  const hooks: Hooks = { committed: [], rolledBack: [] };
  let result: T;
  try {
    result = await inTransaction(scope, hooks, fn);
  } catch (error) {
    await settle(hooks.rolledBack);
    // The pool gives this no code. Nothing was started, so it can be tried again.
    if (error instanceof Error && NO_CONNECTION.includes(error.message))
      throw new AppError(503, 'BUSY', 'The server is busy. Try again in a minute.');
    throw error;
  }
  await settle(hooks.committed);
  return result;
}
/** Work on files that must follow the transaction: each runs once it ends, and a failure is logged, never thrown. */
async function settle(work: (() => Promise<void>)[]): Promise<void> {
  for (const w of work)
    await w().catch((err: unknown) => {
      logger.warn({ err }, 'File work after a transaction failed');
    });
}
/** After the current transaction commits, such as deleting a file its row no longer names. */
export const afterCommit = (work: () => Promise<void>): void => {
  hooks().committed.push(work);
};
/** If the current transaction rolls back, such as deleting a file written for a row that was never saved. */
export const onRollback = (work: () => Promise<void>): void => {
  hooks().rolledBack.push(work);
};
const hooks = (): Hooks => {
  const store = current.getStore();
  if (!store) throw new Error('called outside withScope');
  return store.hooks;
};
function inTransaction<T>(scope: Scope, hooks: Hooks, fn: () => Promise<T>): Promise<T> {
  return base.transaction().execute(async (trx) => {
    // Sets the scope, and reads the person's role and access once for the policies (start_scope in the migrations).
    await sql`select start_scope(${scope.kind}, ${scope.kind === 'auth' ? '' : scope.householdId},
      ${scope.kind === 'member' ? scope.memberId : ''},
      ${scope.kind === 'member' && scope.agentScopes ? scope.agentScopes.join(' ') || 'nothing' : ''})`.execute(trx);
    return current.run({ trx, scope, hooks, as: scope.kind }, fn);
  });
}
export const withAuth = <T>(fn: () => Promise<T>): Promise<T> => withScope({ kind: 'auth' }, fn);

/**
 * Part of the current transaction in a wider scope, for work a person's own access can't do but
 * which what they may do calls for. Check their access first: in here, every row answers.
 */
export async function elevate<T>(kind: 'system' | 'auth', fn: () => Promise<T>): Promise<T> {
  const store = current.getStore();
  if (!store) throw new Error('elevate() was called outside withScope');
  const become = (k: string) => sql`select set_config('app.scope', ${k}, true)`.execute(store.trx);
  await become(kind);
  try {
    // One inside another goes back to that one, not to the person. What is kept is this call's own, so two at once
    // can't leave the wider scope behind.
    return await current.run({ ...store, as: kind }, fn);
  } finally {
    // After a database error the whole transaction is lost anyway, and this fails with it.
    await become(store.as).catch(() => undefined);
  }
}

/** The current scoped transaction. Throws outside one, rather than run a query with no scope. */
export function db(): Transaction<DB> {
  const store = current.getStore();
  if (!store) throw new Error('db() was called outside withScope');
  return store.trx;
}

/** The household's today: never the server's, or UTC's. */
export async function today(): Promise<string> {
  const { rows } = await sql<{
    d: string;
  }>`select (now() at time zone time_zone)::date as d from households limit 1`.execute(db());
  return rows[0]?.d ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format();
}
/** PostgreSQL must know the zone too: a name only JavaScript knows would break every page. */
export async function knowsZone(zone: string): Promise<boolean> {
  return (await sql`select 1 from pg_timezone_names where lower(name) = lower(${zone})`.execute(db())).rows.length > 0;
}
export const ping = async (): Promise<void> => {
  await pool.query('select 1');
};

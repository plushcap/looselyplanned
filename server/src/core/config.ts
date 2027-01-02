import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** Every setting the server reads. Secrets are never here: see {@link secret}. */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  APP_URL: z.url().default('http://localhost:8080'),
  /** The MCP endpoint's public URL. Defaults to APP_URL/mcp. */
  MCP_URL: z.url().optional(),
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  SECRETS_PATH: z.string().default('/run/secrets'),
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.coerce.number().int().default(5432),
  DB_NAME: z.string().default('looselyplanned'),
  DB_USER: z.string().default('lp_app'),
  DB_OWNER: z.string().default('lp_owner'),
  /** Where pg_dump and pg_restore are, when not on the PATH. */
  PG_BIN: z.string().default(''),
  DB_POOL_MAX: z.coerce.number().int().default(20),
  FILES_PATH: z.string().default('./data/files'),
  BACKUPS_PATH: z.string().default('./data/backups'),
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).default(30),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(500).default(200),
  SESSION_DAYS: z.coerce.number().int().default(30),
  SESSION_IDLE_HOURS: z.coerce.number().int().default(72),
  /** The release this is, from the image. */
  APP_VERSION: z.string().default('dev'),
  LOG_LEVEL: z.string().default('info'),
  /**
   * What this process is. `all` runs everything, for development and tests. In production, `web` serves the app and never
   * holds the database owner's password, and `worker` makes and checks backups with it, on the internal network only.
   */
  SERVICE: z.enum(['all', 'web', 'worker']).default('all'),
  /** Where the web process reaches the worker. */
  WORKER_URL: z.url().optional(),
  WORKER_PORT: z.coerce.number().int().default(8081),
});
export type Config = z.infer<typeof schema>;
let cached: Config | undefined;
export function config(): Config {
  // Compose passes an optional setting left out of .env as an empty string.
  return (cached ??= schema.parse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''))));
}
export const isProduction = (): boolean => config().NODE_ENV === 'production';
export const mcpUrl = (): string => config().MCP_URL ?? new URL('/mcp', config().APP_URL).href;

export const SECRET_NAMES = ['data_encryption_key', 'db_owner_password', 'db_app_password', 'token_hash_key'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
/** The secrets each kind of process gets: the web one never has the owner's password. */
export const secretsFor = (service: Config['SERVICE']): readonly SecretName[] =>
  service === 'web'
    ? ['data_encryption_key', 'db_app_password', 'token_hash_key']
    : service === 'worker'
      ? ['data_encryption_key', 'db_owner_password', 'db_app_password']
      : SECRET_NAMES;

/**
 * A Docker secret. Production reads only the files in SECRETS_PATH, and refuses to start with
 * one in the environment, where `docker inspect` and child processes would show it.
 */
export function secret(name: SecretName): string {
  const file = join(config().SECRETS_PATH, name);
  if (existsSync(file)) {
    const value = readFileSync(file, 'utf8').trim();
    if (value) return value;
    throw new Error(`The secret file ${file} is empty`);
  }
  const fromEnv = process.env[name.toUpperCase()];
  if (fromEnv && !isProduction()) return fromEnv;
  throw new Error(`The secret ${name} is missing: expected the file ${file}`);
}

/** Problems that must stop a production start. */
export function startupProblems(): string[] {
  const problems: string[] = [];
  for (const name of SECRET_NAMES)
    if (isProduction() && process.env[name.toUpperCase()])
      problems.push(`${name.toUpperCase()} is set in the environment: use the Docker secret file`);
  for (const name of secretsFor(config().SERVICE)) {
    try {
      if (secret(name).length < 32) problems.push(`The secret ${name} is too short: use at least 32 characters`);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  if (isProduction() && !config().APP_URL.startsWith('https://')) problems.push('APP_URL must be https in production');
  if (config().SERVICE === 'web' && !config().WORKER_URL)
    problems.push('WORKER_URL must be set when SERVICE is web: backups are made by the worker');
  if (isProduction() && config().SERVICE === 'all')
    problems.push('SERVICE must be web or worker in production, so the web process never holds the owner password');
  return problems;
}

import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { deriveSeed } from '../core/crypto.ts';
import { AppError } from '../core/errors.ts';
import { createBackup, verifyBackup } from './service.ts';

/**
 * Making and checking a backup need the database owner's password. In production the web process doesn't have it, so it
 * asks the worker, over the internal network. In one process, for development and tests, it does them itself.
 */
/** What the web process shows the worker: derived from the data key, which both hold and nothing else on the network does. */
export const workerKey = (): string => deriveSeed('backup-worker').toString('base64url');
async function ask<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(new URL(path, config().WORKER_URL), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${workerKey()}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30 * 60_000) });
  } catch {
    throw new AppError(503, 'WORKER_UNREACHABLE', 'The backup service isn’t running. Start it, then try again.');
  }
  const data = await res.json().catch(() => null) as ({ error?: string; code?: string } & T) | null;
  // A refusal of the key is the server's set-up, not the person's sign-in.
  if (res.status === 401) throw new AppError(502, 'WORKER_REFUSED', 'The backup service refused the app. Check that both use the same data_encryption_key.');
  if (!res.ok) throw new AppError(res.status, data?.code ?? 'BACKUP_FAILED', data?.error ?? 'The backup service could not do that. Its log says why.');
  return data as T;
}
const who = (ctx: Ctx) => ({ householdId: ctx.householdId, memberId: ctx.memberId, memberName: ctx.memberName });

export const makeBackup = (ctx: Ctx): Promise<{ fileName: string; size: number }> => config().WORKER_URL
  ? ask('/backups', who(ctx))
  : createBackup(ctx.householdId, 'manual').then(({ fileName, size }) => ({ fileName, size }));
export const checkBackup = (ctx: Ctx, fileName: string, fileKey: Buffer): Promise<{ files: number; rows: number }> => config().WORKER_URL
  ? ask(`/backups/${encodeURIComponent(fileName)}/verify`, { ...who(ctx), fileKey: fileKey.toString('base64') })
  : verifyBackup(ctx, fileName, fileKey);

import { request } from 'node:http';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { deriveSeed } from '../core/crypto.ts';
import { AppError } from '../core/errors.ts';
import { runS3, type S3Answer, type S3Command } from './s3.ts';
import { createBackup, verifyBackup } from './service.ts';

/**
 * Making and checking a backup need the database owner's password. In production the web process doesn't have it, so it
 * asks the worker, over the internal network. In one process, for development and tests, it does them itself.
 */
/** What the web process shows the worker: derived from the data key, which both hold and nothing else on the network does. */
export const workerKey = (): string => deriveSeed('backup-worker').toString('base64url');
/** A POST with no limit on how long the answer takes to start, short of 30 minutes: a backup of many files is slow. */
function post(url: URL, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        timeout: 30 * 60_000,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${workerKey()}` },
      },
      (res) => {
        let text = '';
        res
          .setEncoding('utf8')
          .on('data', (chunk: string) => {
            text += chunk;
          })
          .on('end', () => resolve({ status: res.statusCode ?? 500, text }))
          .on('error', reject);
      },
    );
    req
      .on('timeout', () =>
        req.destroy(Object.assign(new Error('The backup service took too long'), { code: 'TIMEOUT' })),
      )
      .on('error', reject)
      .end(body);
  });
}
async function ask<T>(path: string, body: unknown): Promise<T> {
  let res: { status: number; text: string };
  try {
    res = await post(new URL(path, config().WORKER_URL), JSON.stringify(body));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'].includes(code))
      throw new AppError(503, 'WORKER_UNREACHABLE', 'The backup service isn’t running. Start it, then try again.');
    throw new AppError(
      504,
      'WORKER_NO_ANSWER',
      'The backup service stopped answering. It may still be working: look again in a few minutes.',
    );
  }
  const data = ((): ({ error?: string; code?: string } & T) | null => {
    try {
      return JSON.parse(res.text) as { error?: string; code?: string } & T;
    } catch {
      return null;
    }
  })();
  // A refusal of the key is the server's set-up, not the person's sign-in.
  if (res.status === 401)
    throw new AppError(
      502,
      'WORKER_REFUSED',
      'The backup service refused the app. Check that both use the same data_encryption_key.',
    );
  if (res.status < 200 || res.status >= 300)
    throw new AppError(
      res.status,
      data?.code ?? 'BACKUP_FAILED',
      data?.error ?? 'The backup service could not do that. Its log says why.',
    );
  return data as T;
}
const who = (ctx: Ctx) => ({ householdId: ctx.householdId, memberId: ctx.memberId, memberName: ctx.memberName });

export const makeBackup = (ctx: Ctx): Promise<{ fileName: string; size: number }> =>
  config().WORKER_URL
    ? ask('/backups', who(ctx))
    : createBackup(ctx.householdId, 'manual').then(({ fileName, size }) => ({ fileName, size }));
export const checkBackup = (ctx: Ctx, fileName: string, fileKey: Buffer): Promise<{ files: number; rows: number }> =>
  config().WORKER_URL
    ? ask(`/backups/${encodeURIComponent(fileName)}/verify`, { ...who(ctx), fileKey: fileKey.toString('base64') })
    : verifyBackup(ctx, fileName, fileKey);
/** Copies to S3 are made in one process, the worker, so what is copying and what to stop are known there alone. */
export const askS3 = <K extends S3Command>(ctx: Ctx, name: K, input: object = {}): Promise<S3Answer<K>> =>
  config().WORKER_URL ? ask(`/s3/${name}`, { ...who(ctx), input }) : runS3(ctx, name, input);

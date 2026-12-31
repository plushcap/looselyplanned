import { syncIsDue, type SyncSchedule } from '@lp/shared';
import { isAdult, type Ctx } from '../core/context.ts';
import { AppError, conflict, forbidden, invalid } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, today, withScope } from '../db/db.ts';
import { audit } from './audit.ts';
import { notify } from './notify.ts';

/**
 * What every tracker a person can connect has in common: one connection a person, read by the job on the schedule they
 * choose or by Sync now, one read at a time, and who sees what it brings in. What each one is asked, and how its
 * answers are written, is its own (whoop.ts, hevy.ts, withings.ts).
 */
export type DeviceVisibility = 'only_me' | 'person_and_adults' | 'adults' | 'everyone';
export type Provider = 'whoop' | 'hevy' | 'withings';

/** How long a read that failed waits at most to be tried again, however rare the schedule. */
const RETRY_MS = 60 * 60_000;

export const system = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);
export const householdZone = async (): Promise<string> =>
  (await db().selectFrom('households').select('timeZone').executeTakeFirstOrThrow()).timeZone;
/** A moment something can have been measured at, from its text or its milliseconds since 1970, or null. */
export function momentOf(v: unknown): Date | null {
  const at = new Date(typeof v === 'string' || typeof v === 'number' ? v : NaN),
    year = at.getUTCFullYear();
  return year >= 1970 && year < 2100 ? at : null;
}
/** The calendar day a moment fell on in a time zone, or null for a zone there isn't. */
export function dayIn(at: Date, timeZone: string): string | null {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }).format(at);
  } catch {
    return null;
  }
}

/** The tracker stopped taking the saved access: only the person can mend it. */
export class NeedsReconnect extends Error {}

/**
 * Calls to one service: spaced out to keep under its limit, tried again where it is busy or down, and all ended at once
 * for a clean stop.
 */
export function deviceClient(name: string, everyMs: number) {
  const stopping = new AbortController(),
    stopped = () => new AppError(503, `${name.toUpperCase()}_STOPPED`, 'The server is stopping.');
  let send: typeof fetch = (...args) => fetch(...args);
  let pause = (ms: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      stopping.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(stopped());
        },
        { once: true },
      );
    });
  let nextSlot = 0;
  async function paced(): Promise<void> {
    if (stopping.signal.aborted) throw stopped();
    const now = Date.now(),
      at = Math.max(now, nextSlot);
    nextSlot = at + everyMs;
    if (at > now) await pause(at - now);
  }
  async function request(url: string, init: RequestInit, attempts = 4): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      await paced();
      const wait = 1000 * 2 ** (attempt - 1);
      try {
        const response = await send(url, {
          ...init,
          signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(60_000)]),
          redirect: 'error',
        });
        if ((response.status !== 429 && response.status < 500) || attempt >= attempts) return response;
        const after = Number(response.headers.get('retry-after'));
        await pause(Math.min(after > 0 ? after * 1000 : wait, 60_000));
      } catch (error) {
        if (attempt >= attempts) throw error;
        await pause(wait);
      }
    }
  }
  return {
    request,
    stopping: () => stopping.signal.aborted,
    stop: () => stopping.abort(),
    /** For tests: a stand-in for the service. */
    setFetch: (f: typeof fetch): void => {
      send = f;
    },
    /** For tests: no waiting between calls. */
    setPause: (f: (ms: number) => Promise<void>): void => {
      pause = f;
    },
  };
}

/** Whether this person may bring their own health in: anyone with Health who may change it. */
export function mayConnect(ctx: Ctx, name: string): void {
  if (ctx.agent) throw forbidden(`An agent can’t connect a ${name} account.`);
  if (ctx.access.health !== 'all' && ctx.access.health !== 'own')
    throw forbidden('Your role doesn’t include Fitness and Healthcare.');
}
/**
 * Who sees what is written, read in the writing transaction under a share lock: a change of it (which updates the row)
 * waits for the write, or the write for it, so nothing comes in under the choice it replaced. Null where the connection
 * is gone.
 */
export async function visibilityNow(id: string): Promise<DeviceVisibility | null> {
  const row = await db()
    .selectFrom('healthDeviceConnections')
    .select('visibility')
    .where('id', '=', id)
    .forShare()
    .executeTakeFirst();
  return (row?.visibility as DeviceVisibility | undefined) ?? null;
}

export interface DeviceConnection {
  id: string;
  memberId: string;
  /** Whose account it is, by the provider's own id. */
  account: string;
  /** Null until the whole history has been read once. */
  readUpTo: Date | null;
}
interface Spec {
  provider: Provider;
  name: string;
  client: ReturnType<typeof deviceClient>;
  /** Where its tables' rows carry the visibility of the connection. */
  tables: readonly ('healthReadings' | 'healthWorkouts' | 'healthExercises')[];
  /** Said when the service stops taking the saved access. */
  reconnect: { body: string; link: string };
  /** Reads and writes what is new, and answers what to log. */
  read: (householdId: string, c: DeviceConnection) => Promise<Record<string, number>>;
}
export function device({ provider, name, client, tables, reconnect, read }: Spec) {
  const code = (what: string) => `${provider.toUpperCase()}_${what}`,
    /** What is under way for each connection: a read, or the end of it. */
    running = new Map<string, Promise<void>>(),
    /** When each connection's last read failed in this process, so it isn't tried again every minute. */
    lastFailed = new Map<string, Date>();
  const mine = (ctx: Ctx) =>
    db().selectFrom('healthDeviceConnections').where('memberId', '=', ctx.memberId).where('provider', '=', provider);
  const scheduleOf = (c: { syncEveryMinutes: number | null; syncTimes: string[] }): SyncSchedule => ({
    everyMinutes: c.syncEveryMinutes,
    times: c.syncTimes.map((t) => t.slice(0, 5)),
  });
  const notConnected = () => conflict(`${name} isn’t connected.`, code('NOT_CONNECTED'));

  /** In the system scope: the person's own connection, as they are shown it. */
  async function status(ctx: Ctx) {
    const c = await mine(ctx)
      .select([
        'id',
        'status',
        'visibility',
        'lastSyncedAt',
        'backfilledAt',
        'lastErrorCode',
        'createdAt',
        'updatedAt',
        'syncEveryMinutes',
        'syncTimes',
      ])
      .executeTakeFirst();
    // Once it is disconnected, what it brought in is still theirs to delete.
    let leftBehind = false;
    if (!c)
      for (const t of tables)
        leftBehind ||= !!(await db()
          .selectFrom(t)
          .select('id')
          .where('memberId', '=', ctx.memberId)
          .where('source', '=', provider as never)
          .limit(1)
          .executeTakeFirst());
    return {
      connected: !!c,
      leftBehind,
      status: c?.status ?? null,
      visibility: c?.visibility ?? 'only_me',
      lastSyncedAt: c?.lastSyncedAt ?? null,
      // Later than when it was last read, which is when that read began.
      changedAt: c?.updatedAt ?? null,
      backfilled: !!c?.backfilledAt,
      lastErrorCode: c?.lastErrorCode ?? null,
      connectedAt: c?.createdAt ?? null,
      syncing: !!c && running.has(c.id),
      schedule: c ? scheduleOf(c) : null,
      timeZone: await householdZone(),
    };
  }

  /** In the system scope: gives everything it brought in for a person one visibility, an exercise its workout's. */
  async function cover(memberId: string, visibility: DeviceVisibility): Promise<void> {
    for (const t of tables)
      await db()
        .updateTable(t)
        .set({ visibility })
        .where('memberId', '=', memberId)
        .where('source', '=', provider as never)
        .execute();
    if (tables.includes('healthWorkouts'))
      await db()
        .updateTable('healthWorkoutExercises')
        .set({ visibility })
        .where('memberId', '=', memberId)
        .where('workoutId', 'in', (eb) =>
          eb.selectFrom('healthWorkouts').select('id').where('memberId', '=', memberId).where('source', '=', provider),
        )
        .execute();
  }
  /** Who sees what it brings in: the person's to choose, and it applies to everything already there. */
  const setVisibility = (ctx: Ctx, visibility: DeviceVisibility): Promise<void> =>
    system(ctx.householdId, async () => {
      mayConnect(ctx, name);
      if (visibility === 'adults' && !isAdult(ctx))
        throw invalid('“Adults only” would hide your readings from you. Choose another.');
      const c = await db()
        .updateTable('healthDeviceConnections')
        .set({ visibility })
        .where('memberId', '=', ctx.memberId)
        .where('provider', '=', provider)
        .returning('id')
        .executeTakeFirst();
      if (!c) throw notConnected();
      await cover(ctx.memberId, visibility);
      // Not what was chosen: the Owner reads the log, and who sees someone's health is theirs to say.
      await audit(`${provider}.visibility`, ctx);
    });

  /** When it is read by itself: every so often, at set times of the household's day, or both. */
  const setSchedule = (ctx: Ctx, s: SyncSchedule): Promise<void> =>
    system(ctx.householdId, async () => {
      mayConnect(ctx, name);
      if (s.everyMinutes === null && !s.times.length) throw invalid('Choose how often, or add a time.');
      const c = await db()
        .updateTable('healthDeviceConnections')
        .set({ syncEveryMinutes: s.everyMinutes, syncTimes: [...new Set(s.times)].sort() })
        .where('memberId', '=', ctx.memberId)
        .where('provider', '=', provider)
        .returning('id')
        .executeTakeFirst();
      if (!c) throw notConnected();
      await audit(`${provider}.schedule`, ctx, { everyMinutes: s.everyMinutes, times: s.times.length });
    });

  /** Read one person's tracker now, from the Sync now button: answers at once, as a first read can take minutes. */
  async function syncNow(ctx: Ctx): Promise<void> {
    mayConnect(ctx, name);
    const c = await system(ctx.householdId, () => mine(ctx).select(['id', 'status']).executeTakeFirst());
    if (!c) throw notConnected();
    if (c.status !== 'active') throw conflict(`Connect ${name} again first.`, code('RECONNECT'));
    void syncConnection(ctx.householdId, c.id);
  }

  /** Read one connection now: the whole history the first time, what is new after. One read of a person at a time. */
  function syncConnection(householdId: string, id: string): Promise<void> {
    const already = running.get(id);
    if (already) return already;
    const work = readOnce(householdId, id)
      .catch((err: unknown) => logger.error({ err }, `${name} sync failed`))
      .finally(() => running.delete(id));
    running.set(id, work);
    return work;
  }
  async function readOnce(householdId: string, id: string): Promise<void> {
    const c = await system(householdId, () =>
      db()
        .selectFrom('healthDeviceConnections')
        .select(['id', 'memberId', 'externalUserId', 'lastSyncedAt', 'backfilledAt', 'status'])
        .where('id', '=', id)
        .executeTakeFirst(),
    );
    if (!c || c.status !== 'active') return;
    const startedAt = new Date();
    try {
      const counts = await read(householdId, {
        id,
        memberId: c.memberId,
        account: c.externalUserId,
        readUpTo: c.backfilledAt && c.lastSyncedAt,
      });
      await system(householdId, () =>
        db()
          .updateTable('healthDeviceConnections')
          .set({ lastSyncedAt: startedAt, lastErrorCode: null, ...(c.backfilledAt ? {} : { backfilledAt: startedAt }) })
          .where('id', '=', id)
          .execute(),
      );
      lastFailed.delete(id);
      logger.info({ connectionId: id, ...counts }, `${name} synced`);
    } catch (error) {
      // Stopping isn't a failure: the next start reads on from what was kept.
      if (client.stopping()) return;
      lastFailed.set(id, new Date());
      const refused = error instanceof NeedsReconnect;
      await system(householdId, async () => {
        const row = await db()
          .updateTable('healthDeviceConnections')
          .set({
            lastErrorCode: refused ? code('RECONNECT') : error instanceof AppError ? error.code : code('FAILED'),
            ...(refused ? { status: 'needs_reconnect' as const } : {}),
          })
          .where('id', '=', id)
          .returning('memberId')
          .executeTakeFirst();
        if (row && refused)
          await notify([row.memberId], {
            kind: provider,
            title: `Connect ${name} again`,
            ...reconnect,
            sourceKey: `${provider}:reconnect:${await today()}`,
            area: 'health',
          });
      });
      if (!refused) throw error;
    }
  }

  /** From the job clock: reads every active connection whose own schedule says it is time. */
  async function syncDue(householdId: string): Promise<void> {
    const active = () =>
      db()
        .selectFrom('healthDeviceConnections as c')
        .innerJoin('members as m', 'm.id', 'c.memberId')
        .select(['c.id', 'c.lastSyncedAt', 'c.syncEveryMinutes', 'c.syncTimes'])
        .where('c.provider', '=', provider)
        .where('c.status', '=', 'active')
        .where('m.deletedAt', 'is', null);
    for (const { id } of await system(householdId, () => active().execute())) {
      if (client.stopping()) return;
      // Looked at again in its turn: the read before it can take minutes, and Sync now or a new schedule come meanwhile.
      const { zone, c } = await system(householdId, async () => ({
        zone: await householdZone(),
        c: await active().where('c.id', '=', id).executeTakeFirst(),
      }));
      if (!c) continue;
      const now = new Date(),
        failed = lastFailed.get(id),
        due = (last: Date | null) => syncIsDue(scheduleOf(c), last, now, zone);
      if (!due(c.lastSyncedAt)) continue;
      // After a failure: at the schedule's next time, or in an hour where that is sooner.
      if (failed && !due(failed) && now.getTime() - failed.getTime() < RETRY_MS) continue;
      await syncConnection(householdId, id);
    }
  }

  /**
   * Ends the person's connection once what is under way for it is over, and takes its place, so no read starts
   * meanwhile. What was read stays unless it is deleted apart. `tell` lets the service know first.
   */
  async function disconnect(ctx: Ctx, tell?: (id: string) => Promise<void>): Promise<void> {
    const c = await system(ctx.householdId, () => mine(ctx).select('id').executeTakeFirst());
    if (!c) return;
    while (running.has(c.id)) await running.get(c.id);
    const work = (async () => {
      await tell?.(c.id);
      await system(ctx.householdId, async () => {
        await db().deleteFrom('healthDeviceConnections').where('id', '=', c.id).execute();
        await audit(`${provider}.disconnected`, ctx);
      });
    })().finally(() => running.delete(c.id));
    running.set(
      c.id,
      work.catch(() => undefined),
    );
    await work;
  }

  /** Waits for every read under way. */
  const settled = async (): Promise<void> => {
    await Promise.all(running.values());
  };
  return {
    running,
    status,
    setVisibility,
    cover,
    setSchedule,
    syncNow,
    syncConnection,
    syncDue,
    disconnect,
    settled,
    /** Forget when a connection's reads failed, once it has a new key, or every one, for tests. */
    forgetTries: (id?: string): void => {
      if (id) lastFailed.delete(id);
      else lastFailed.clear();
    },
    /** For a clean stop: reads under way end at their next call, keeping what they wrote, and the next start reads on. */
    halt: async (): Promise<void> => {
      client.stop();
      await settled();
    },
  };
}

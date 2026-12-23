import { ID_TYPES, addDays, addMonths, dateIn, daysBetween, nextOccurrence, type IdType } from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { generateVAPIDKeys, sendNotification, type PushSubscription } from 'web-push';
import { openSealed, seal } from '../core/crypto.ts';
import { config } from '../core/config.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { sweepAuth } from '../auth/service.ts';
import { createBackup, pruneBackups } from '../backup/service.ts';
import { copyMissing, deleteOffServer } from '../backup/onedrive.ts';
import { db, today, withAuth, withScope } from '../db/db.ts';
import { discard } from './files.ts';
import { notify } from './notify.ts';
import { halt as haltWhoop, syncDue as whoopDue } from './whoop.ts';

const inSystem = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);

/**
 * A file's key is sealed to its row. When a migration moves a file to another table it lists it, with what its key was
 * sealed to, and the server seals the key again to the new row as it starts. One that can't be opened stays listed and
 * logged, and the rest go on.
 */
export async function resealMovedFiles(): Promise<number> {
  const households = await withAuth(() => db().selectFrom('households').select('id').execute());
  let done = 0;
  for (const h of households)
    done += await inSystem(h.id, async () => {
      const listed = await db()
        .selectFrom('filesToReseal as r')
        .innerJoin('documents as d', 'd.id', 'r.documentId')
        .select(['r.id as listId', 'd.id', 'd.keySealed', 'r.sealedAs'])
        .execute();
      let n = 0;
      for (const f of listed) {
        let key: Buffer;
        try {
          key = openSealed(f.keySealed, `${f.sealedAs}:${f.id}`);
        } catch (err) {
          logger.error({ err, documentId: f.id }, 'A moved file’s key could not be opened');
          continue;
        }
        await db()
          .updateTable('documents')
          .set({ keySealed: seal(key, `documents.key:${f.id}`) })
          .where('id', '=', f.id)
          .execute();
        await db().deleteFrom('filesToReseal').where('id', '=', f.listId).execute();
        n++;
      }
      return n;
    });
  return done;
}

/** Approvals nobody answered in 24 hours. */
export const expireApprovals = (householdId: string): Promise<number> =>
  inSystem(householdId, async () => {
    const gone = await db()
      .updateTable('approvals')
      .set({ status: 'expired' })
      .where('status', '=', 'pending')
      .where('expiresAt', '<', new Date())
      .returning('agentActivityId')
      .execute();
    if (gone.length)
      await db()
        .updateTable('agentActivity')
        .set({ outcome: 'expired' })
        .where(
          'id',
          'in',
          gone.map((g) => g.agentActivityId),
        )
        .execute();
    return gone.length;
  });

/** Each thing in a transaction of its own, so one that fails is logged and the rest still happen. */
const alone = (householdId: string, what: string, fn: () => Promise<unknown>): Promise<unknown> =>
  inSystem(householdId, fn).catch((err: unknown) => logger.error({ err, what }, 'Part of a daily job failed'));

/**
 * The daily round at 6 am household time. Every row it makes carries a source key, so running
 * it again, or twice at once, makes nothing twice.
 */
export async function dailyRound(householdId: string, on?: string): Promise<void> {
  const { now, here, adults, dates, ids, warranties } = await inSystem(householdId, async () => {
    const now = on ?? (await today());
    const here = await db().selectFrom('members').select(['id', 'role']).where('deletedAt', 'is', null).execute();
    return {
      now,
      here: new Set(here.map((m) => m.id)),
      adults: here.filter((m) => m.role === 'owner' || m.role === 'adult').map((m) => m.id),
      dates: await db()
        .selectFrom('contactDates as d')
        .innerJoin('contacts as c', 'c.id', 'd.contactId')
        .selectAll('d')
        .select(['c.displayName as contactName', 'c.ownerId', 'c.visibility'])
        .where('c.deletedAt', 'is', null)
        .where('c.status', '=', 'active')
        .where('d.notify', '=', true)
        .execute(),
      ids: await db()
        .selectFrom('identityDocuments as i')
        .innerJoin('members as m', 'm.id', 'i.memberId')
        .select([
          'i.id',
          'i.type',
          'i.memberId',
          'i.expiresOn',
          'i.remindMonthsBefore',
          'i.visibility',
          'i.createdBy',
          'm.name',
        ])
        .where('i.deletedAt', 'is', null)
        .where('m.deletedAt', 'is', null)
        .where('i.expiresOn', 'is not', null)
        .where('i.remindMonthsBefore', 'is not', null)
        .execute(),
      warranties: await db()
        .selectFrom('warranties as w')
        .innerJoin('purchases as p', 'p.id', 'w.purchaseId')
        .select(['w.id', 'p.id as purchaseId', 'p.item', 'w.name', 'w.coveredUntil'])
        .where('p.deletedAt', 'is', null)
        .where('w.coveredUntil', '>=', now)
        .where('w.coveredUntil', '<=', addDays(now, 30))
        .execute(),
    };
  });
  for (const d of dates) {
    // A private contact's dates are its owner's business alone, and nobody's once its owner has gone.
    const only = d.visibility === 'only_me',
      area = only ? 'private_contacts' : 'shared_contacts';
    if (only && !here.has(d.ownerId)) continue;
    const asked = (only || !d.remindMemberIds.length ? [d.ownerId] : d.remindMemberIds).filter((m) => here.has(m)),
      audience = asked.length ? asked : adults;
    await alone(householdId, `date ${d.id}`, async () => {
      const next = nextOccurrence(d.month, d.day, now),
        year = next.slice(0, 4);
      const what = d.kind === 'birthday' ? 'birthday' : d.kind === 'anniversary' ? 'anniversary' : d.label || 'day';
      if (d.dayOfNudge && next === now)
        await notify(audience, {
          kind: 'date',
          area,
          title: `Today is ${d.contactName}’s ${what}`,
          body: 'A message is ready for you to send.',
          link: '/',
          sourceKey: `nudge:${d.id}:${year}`,
        });
      if (d.notifyDaysBefore && daysBetween(now, next) === d.notifyDaysBefore)
        await notify(audience, {
          kind: 'date',
          area,
          title: `${d.contactName}’s ${what} is in ${d.notifyDaysBefore} days`,
          link: `/contacts/${d.contactId}`,
          sourceKey: `remind:${d.id}:${year}`,
        });
      if (d.taskTitle && d.taskLeadDays !== null && daysBetween(now, next) <= d.taskLeadDays) {
        const category = await db()
          .selectFrom('taskCategories')
          .select(['id', 'defaultPriority'])
          .where('deletedAt', 'is', null)
          .where('visibility', '=', 'everyone')
          .orderBy('rank')
          .limit(1)
          .executeTakeFirst();
        if (category) {
          await sql`select pg_advisory_xact_lock(hashtext('lp-rank'))`.execute(db());
          // Before every task, and every place someone gave one in a list.
          const [t, r] = await Promise.all([
            db()
              .selectFrom('tasks')
              .select((eb) => eb.fn.min('rank').as('r'))
              .executeTakeFirst(),
            db()
              .selectFrom('taskRanks')
              .select((eb) => eb.fn.min('rank').as('r'))
              .executeTakeFirst(),
          ]);
          const first = [t?.r, r?.r].filter((x): x is string => !!x).sort()[0] ?? null;
          const assigneeId = [only ? null : d.taskAssigneeId, d.ownerId].find((m) => m && here.has(m)) ?? null;
          const task = await db()
            .insertInto('tasks')
            .values({
              title: d.taskTitle,
              private: only,
              categoryId: category.id,
              priority: category.defaultPriority,
              dueOn: next,
              assigneeId,
              createdBy: d.ownerId,
              rank: generateKeyBetween(null, first),
              sourceKey: `date:${d.id}:${year}`,
            })
            .onConflict((oc) => oc.columns(['householdId', 'sourceKey']).doNothing())
            .returning('id')
            .executeTakeFirst();
          if (task) await db().insertInto('taskContacts').values({ taskId: task.id, contactId: d.contactId }).execute();
        }
      }
      // A card task nobody did closes itself three days after the date.
      const thisYear = dateIn(Number(now.slice(0, 4)), d.month, d.day),
        last = thisYear <= now ? thisYear : dateIn(Number(now.slice(0, 4)) - 1, d.month, d.day);
      if (daysBetween(last, now) >= 3)
        await db()
          .updateTable('tasks')
          .set({ completedAt: new Date() })
          .where('sourceKey', '=', `date:${d.id}:${last.slice(0, 4)}`)
          .where('completedAt', 'is', null)
          .execute();
    });
  }
  for (const i of ids) {
    const expires = i.expiresOn as unknown as string;
    if (addMonths(expires, -i.remindMonthsBefore!) <= now && expires >= addDays(now, -1))
      await alone(householdId, `ID ${i.id}`, () =>
        notify(i.visibility === 'only_me' ? [i.createdBy ?? i.memberId] : adults, {
          kind: 'expiry',
          area: 'family',
          title: `${i.name}’s ${ID_TYPES[i.type as IdType].toLowerCase()} expires ${expires}`,
          link: `/family/${i.memberId}`,
          sourceKey: `id:${i.id}:${expires}`,
        }),
      );
  }
  for (const w of warranties)
    await alone(householdId, `warranty ${w.id}`, () =>
      notify(adults, {
        kind: 'expiry',
        area: 'purchases',
        title: `${w.item}: ${w.name} ends ${w.coveredUntil}`,
        link: `/purchases/${w.purchaseId}`,
        sourceKey: `warranty:${w.id}:${w.coveredUntil}`,
      }),
    );
}

/** Activity after 90 days; deleted things, with their files, after 30; read notices after 90. */
export async function retention(householdId: string): Promise<void> {
  const days = (n: number): Date => new Date(Date.now() - n * 86_400_000),
    old = days(30);
  // After the rows are gone for good: a rolled-back delete must not lose its file.
  const andFiles = async (what: string, fn: () => Promise<(string | null)[]>): Promise<void> => {
    for (const k of ((await alone(householdId, what, fn)) as (string | null)[] | undefined) ?? [])
      if (k) await discard(k).catch((err: unknown) => logger.warn({ err }, 'A deleted file could not be removed'));
  };
  await alone(householdId, 'activity', () =>
    db().deleteFrom('agentActivity').where('createdAt', '<', days(90)).execute(),
  );
  await alone(householdId, 'audit log', () => db().deleteFrom('auditLog').where('createdAt', '<', days(730)).execute());
  await alone(householdId, 'notifications', () =>
    db().deleteFrom('notifications').where('createdAt', '<', days(90)).execute(),
  );
  await andFiles('documents', async () =>
    (await db().deleteFrom('documents').where('deletedAt', '<', old).returning('storageKey').execute()).map(
      (d) => d.storageKey,
    ),
  );
  await alone(householdId, 'folders', () =>
    db()
      .deleteFrom('folders as f')
      .where('f.deletedAt', '<', old)
      .where((eb) =>
        eb.not(eb.exists(eb.selectFrom('documents as d').select('d.id').whereRef('d.folderId', '=', 'f.id'))),
      )
      .where((eb) =>
        eb.not(eb.exists(eb.selectFrom('folders as s').select('s.id').whereRef('s.parentId', '=', 'f.id'))),
      )
      .execute(),
  );
  // A health file goes with its record, whatever became of its documents row.
  await andFiles('health files', async () =>
    (
      await db()
        .deleteFrom('documents')
        .where('healthDocumentId', 'in', (eb) =>
          eb.selectFrom('healthDocuments').select('id').where('deletedAt', '<', old),
        )
        .returning('storageKey')
        .execute()
    ).map((d) => d.storageKey),
  );
  for (const t of [
    'identityDocuments',
    'healthDocuments',
    'tasks',
    'projects',
    'trips',
    'purchases',
    'purchaseCategories',
    'healthNotes',
    'healthVisits',
    'healthConditions',
    'healthVisionPrescriptions',
    'healthMedicationCourses',
    'healthTests',
    'healthProviders',
  ] as const)
    await alone(householdId, t, () => db().deleteFrom(t).where('deletedAt', '<', old).execute());
  // A catalogue entry goes once nothing kept still names it.
  await alone(householdId, 'health medications', () =>
    db()
      .deleteFrom('healthMedications as m')
      .where('m.deletedAt', '<', old)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb.selectFrom('healthMedicationCourses as c').select('c.id').whereRef('c.medicationId', '=', 'm.id'),
          ),
        ),
      )
      .execute(),
  );
  await alone(householdId, 'health biomarkers', () =>
    db()
      .deleteFrom('healthBiomarkers as b')
      .where('b.deletedAt', '<', old)
      .where((eb) =>
        eb.not(
          eb.or([
            eb.exists(eb.selectFrom('healthResults as r').select('r.id').whereRef('r.biomarkerId', '=', 'b.id')),
            eb.exists(eb.selectFrom('healthReadings as d').select('d.id').whereRef('d.biomarkerId', '=', 'b.id')),
            eb.exists(
              eb.selectFrom('healthBiomarkerTargets as t').select('t.id').whereRef('t.biomarkerId', '=', 'b.id'),
            ),
          ]),
        ),
      )
      .execute(),
  );
  await andFiles('contacts', async () => {
    // A contact merged into one being purged goes with it, photo included.
    const merged = await db()
      .deleteFrom('contacts')
      .where('mergedIntoId', 'in', (eb) => eb.selectFrom('contacts').select('id').where('deletedAt', '<', old))
      .returning('photoKey')
      .execute();
    const purged = await db()
      .deleteFrom('contacts as c')
      .where('c.deletedAt', '<', old)
      // A doctor in Health keeps its contact. None should be left with a deleted one, and one that was stops no other.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('healthProviders as p')
              .select('p.id')
              .whereRef('p.contactId', '=', 'c.id')
              .where('p.deletedAt', 'is', null),
          ),
        ),
      )
      .returning('c.photoKey')
      .execute();
    return [...merged, ...purged].map((c) => c.photoKey);
  });
  await sweepAuth();
}

// ── Push ─────────────────────────────────────────────────────────────────────────────
async function vapid(): Promise<{ publicKey: string; privateKey: string }> {
  const read = async () =>
    (await db().selectFrom('systemSettings').select('value').where('key', '=', 'vapid').executeTakeFirst())?.value as
      { sealed: string } | undefined;
  let row = await read();
  if (!row) {
    await db()
      .insertInto('systemSettings')
      .values({
        key: 'vapid',
        value: JSON.stringify({ sealed: seal(JSON.stringify(generateVAPIDKeys()), 'system_settings:vapid') }),
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
    row = (await read())!;
  }
  return JSON.parse(openSealed(row.sealed, 'system_settings:vapid').toString()) as {
    publicKey: string;
    privateKey: string;
  };
}
export const pushPublicKey = (householdId: string): Promise<string> =>
  inSystem(householdId, async () => (await vapid()).publicKey);
export async function sendPushes(householdId: string): Promise<void> {
  const { keys, waiting } = await inSystem(householdId, async () => ({
    // Marked first, so two rounds never tell a phone twice.
    waiting: await db()
      .updateTable('notifications')
      .set({ pushedAt: new Date() })
      .where('pushedAt', 'is', null)
      .where('createdAt', '>', new Date(Date.now() - 3_600_000))
      .returning(['memberId', 'title', 'link'])
      .execute(),
    keys: await vapid(),
  }));
  if (!waiting.length) return;
  const subs = await inSystem(householdId, () =>
    db()
      .selectFrom('pushSubscriptions')
      .select(['id', 'memberId', 'subscriptionSealed'])
      .where(
        'memberId',
        'in',
        waiting.map((w) => w.memberId),
      )
      .execute(),
  );
  for (const n of waiting)
    for (const s of subs.filter((x) => x.memberId === n.memberId)) {
      const subscription = JSON.parse(
        openSealed(s.subscriptionSealed, `push_subscriptions:${s.id}`).toString(),
      ) as PushSubscription;
      await sendNotification(subscription, JSON.stringify({ title: n.title, link: n.link }), {
        vapidDetails: {
          subject: config().APP_URL.startsWith('https') ? config().APP_URL : 'https://localhost',
          ...keys,
        },
        TTL: 86_400,
        timeout: 10_000,
      }).catch(async (error: { statusCode?: number }) => {
        if (error.statusCode === 404 || error.statusCode === 410)
          await inSystem(householdId, () => db().deleteFrom('pushSubscriptions').where('id', '=', s.id).execute());
        else logger.warn({ status: error.statusCode }, 'A push was not delivered');
      });
    }
}

// ── The clock ────────────────────────────────────────────────────────────────────────
/** Claim a job for a day: false when it was already claimed, here or by another process. */
const claim = (householdId: string, job: string, day: string): Promise<boolean> =>
  inSystem(householdId, async () => {
    const value = JSON.stringify({ day });
    const row = await db()
      .insertInto('systemSettings')
      .values({ key: `job:${job}`, value })
      .onConflict((oc) =>
        oc
          .column('key')
          .doUpdateSet({ value })
          .where(sql<boolean>`system_settings.value->>'day' < ${day}`),
      )
      .returning('key')
      .executeTakeFirst();
    return !!row;
  });
/** Which jobs this process runs: the household's, the backups (which need the owner's password), or both. */
export interface JobKinds {
  household: boolean;
  backups: boolean;
}
/** Whoop reads take minutes the first time: they run beside the clock, never in its way, one round at a time. */
let whoopRound: Promise<void> | null = null;
async function tick(kinds: JobKinds): Promise<void> {
  const h = await withAuth(() => db().selectFrom('households').select(['id', 'timeZone']).executeTakeFirst());
  if (!h) return;
  const run = (name: string, fn: () => Promise<unknown>) =>
    fn().catch((err: unknown) => logger.error({ err, job: name }, 'A job failed'));
  if (kinds.household) {
    await run('approvals', () => expireApprovals(h.id));
    await run('push', () => sendPushes(h.id));
    whoopRound ??= whoopDue(h.id)
      .catch((err: unknown) => logger.error({ err, job: 'whoop' }, 'A job failed'))
      .finally(() => {
        whoopRound = null;
      });
  }
  const [day, hour] = new Intl.DateTimeFormat('sv-SE', { timeZone: h.timeZone, dateStyle: 'short', timeStyle: 'short' })
    .format()
    .split(' ') as [string, string];
  // From the hour on, not just at it: a server that was off then catches up when it starts.
  if (kinds.household && hour >= '06:00' && (await claim(h.id, 'daily', day))) {
    await run('daily', () => dailyRound(h.id));
    await run('retention', () => retention(h.id));
  }
  if (kinds.backups && hour >= '02:00' && (await claim(h.id, 'backup', day)))
    await run('backup', async () => {
      await createBackup(h.id, 'schedule').catch(async (error: unknown) => {
        await inSystem(h.id, async () =>
          notify(
            (await db().selectFrom('members').select('id').where('role', '=', 'owner').execute()).map((m) => m.id),
            {
              kind: 'backup',
              title: 'Last night’s backup was not made',
              body: error instanceof AppError ? error.message : 'The server log says why.',
              link: '/settings/backups',
              sourceKey: `backup:${day}`,
            },
          ),
        );
        throw error;
      });
      await deleteOffServer(h.id, await pruneBackups(config().BACKUP_KEEP_DAYS));
      await copyMissing(h.id);
    });
}
export function startJobs(kinds: JobKinds = { household: true, backups: true }): () => Promise<void> {
  let running: Promise<void> = Promise.resolve(),
    busy = false;
  const go = (): void => {
    if (busy) return;
    busy = true;
    running = tick(kinds)
      .catch((err: unknown) => {
        logger.error({ err }, 'The job round failed');
      })
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(go, 60_000);
  go();
  return async () => {
    clearInterval(timer);
    await running;
    await haltWhoop();
    await whoopRound;
  };
}

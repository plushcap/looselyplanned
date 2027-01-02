import {
  ASSET_AREAS,
  ASSET_PATHS,
  ID_TYPES,
  addDays,
  addMonths,
  dateIn,
  daysBetween,
  mi,
  nextOccurrence,
  type AssetKind,
  type IdType,
} from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { openSealed, seal } from '../core/crypto.ts';
import { config } from '../core/config.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { sweepAuth } from '../auth/service.ts';
import { createBackup, pruneBackups } from '../backup/service.ts';
import { copyMissing, deleteOffServer } from '../backup/onedrive.ts';
import { copyAtStart, halt as haltS3 } from '../backup/s3.ts';
import { db, today, withAuth, withScope } from '../db/db.ts';
import { holdAssets } from './assets.ts';
import { discard } from './files.ts';
import { halt as haltHomeAssistant, readDue as mileageDue } from './home-assistant.ts';
import { dateRoutines, endedByMiles, withRoutines } from './maintenance.ts';
import { notify } from './notify.ts';
import { sendPushes } from './push.ts';
import { expireRequests } from './requests.ts';
import * as hevy from './hevy.ts';
import * as whoop from './whoop.ts';
import * as withings from './withings.ts';
import { lastFour, numberContext } from './ids.ts';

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
/**
 * What Family shows of an insurance card's number, for cards from before they were IDs: only the server can open the number.
 */
export async function fillCardDigits(): Promise<void> {
  const households = await withAuth(() => db().selectFrom('households').select('id').execute());
  for (const h of households)
    await inSystem(h.id, async () => {
      const cards = await db()
        .selectFrom('identityDocuments')
        .select(['id', 'type', 'numberSealed'])
        .where('type', '=', 'health_insurance')
        .where('numberSealed', 'is not', null)
        .where('numberLast4', 'is', null)
        .where('deletedAt', 'is', null)
        .execute();
      for (const c of cards)
        try {
          const numberLast4 = lastFour(openSealed(c.numberSealed!, numberContext(c.type, c.id)).toString());
          if (numberLast4)
            await db().updateTable('identityDocuments').set({ numberLast4 }).where('id', '=', c.id).execute();
        } catch (err) {
          logger.error({ err, identityDocumentId: c.id }, 'A card’s number could not be opened');
        }
    });
}

/** Approvals that can't be given any more. */
export const expireApprovals = (householdId: string): Promise<number> => inSystem(householdId, expireRequests);

/** Each thing in a transaction of its own, so one that fails is logged and the rest still happen. */
const alone = (householdId: string, what: string, fn: () => Promise<unknown>): Promise<unknown> =>
  inSystem(householdId, fn).catch((err: unknown) => logger.error({ err, what }, 'Part of a daily job failed'));

/**
 * The daily round at 6 am household time. Every row it makes carries a source key, so running
 * it again, or twice at once, makes nothing twice.
 */
export async function dailyRound(householdId: string, on?: string): Promise<void> {
  const { now, here, dates, ids, warranties, ended, cars } = await inSystem(householdId, async () => {
    const now = on ?? (await today());
    const here = await db().selectFrom('members').select('id').where('deletedAt', 'is', null).execute();
    return {
      now,
      here: here.map((m) => m.id),
      dates: await db()
        .selectFrom('contactDates as d')
        .innerJoin('contacts as c', 'c.id', 'd.contactId')
        .selectAll('d')
        .select(['c.displayName as contactName', 'c.createdBy as contactBy'])
        .where('c.deletedAt', 'is', null)
        .where('c.status', '=', 'active')
        .where('d.notify', '=', true)
        .execute(),
      ids: await db()
        .selectFrom('identityDocuments as i')
        .innerJoin('members as m', 'm.id', 'i.memberId')
        .select(['i.id', 'i.type', 'i.memberId', 'i.expiresOn', 'i.remindMonthsBefore', 'm.name'])
        .where('i.deletedAt', 'is', null)
        .where('m.deletedAt', 'is', null)
        .where('i.expiresOn', 'is not', null)
        .where('i.remindMonthsBefore', 'is not', null)
        .execute(),
      warranties: await db()
        .selectFrom('warranties as w')
        .innerJoin('assets as a', 'a.id', 'w.assetId')
        .select(['w.id', 'a.id as assetId', 'a.kind', 'a.name as of', 'w.name', 'w.coveredUntil', 'w.endsMiles'])
        .where('a.deletedAt', 'is', null)
        .where('a.status', '!=', 'gone')
        .where((eb) => eb.or([eb('w.coveredUntil', 'is', null), eb('w.coveredUntil', '>=', now)]))
        .where((eb) => eb.or([eb('w.endsMiles', 'is not', null), eb('w.coveredUntil', '<=', addDays(now, 30))]))
        .execute(),
      ended: await endedByMiles(),
      cars: await db()
        .selectFrom('assets')
        .select('id')
        .where('kind', '=', 'auto')
        .where('deletedAt', 'is', null)
        .orderBy('id')
        .execute(),
    };
  });
  for (const d of dates) {
    // Everyone is told, or only those who were chosen.
    const chosen = here.filter((m) => d.remindMemberIds.includes(m)),
      audience = chosen.length ? chosen : here;
    await alone(householdId, `date ${d.id}`, async () => {
      const next = nextOccurrence(d.month, d.day, now),
        year = next.slice(0, 4);
      const what = d.kind === 'birthday' ? 'birthday' : d.kind === 'anniversary' ? 'anniversary' : d.label || 'day';
      if (d.dayOfNudge && next === now)
        await notify(audience, {
          kind: 'date',
          area: 'shared_contacts',
          title: `Today is ${d.contactName}’s ${what}`,
          body: 'A message is ready for you to send.',
          link: '/',
          sourceKey: `nudge:${d.id}:${year}`,
        });
      if (d.notifyDaysBefore && daysBetween(now, next) === d.notifyDaysBefore)
        await notify(audience, {
          kind: 'date',
          area: 'shared_contacts',
          title: `${d.contactName}’s ${what} is in ${d.notifyDaysBefore} days`,
          link: `/contacts/${d.contactId}`,
          sourceKey: `remind:${d.id}:${year}`,
        });
      if (d.taskTitle && d.taskLeadDays !== null && daysBetween(now, next) <= d.taskLeadDays) {
        const category = await db()
          .selectFrom('taskCategories')
          .select(['id', 'defaultPriority'])
          .where('deletedAt', 'is', null)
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
          const assigneeId = [d.taskAssigneeId, d.contactBy].find((m) => m && here.includes(m)) ?? null;
          const task = await db()
            .insertInto('tasks')
            .values({
              title: d.taskTitle,
              categoryId: category.id,
              priority: category.defaultPriority,
              dueOn: next,
              assigneeId,
              createdBy: d.contactBy,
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
        notify(here, {
          kind: 'expiry',
          area: 'family',
          title: `${i.name}’s ${ID_TYPES[i.type as IdType].toLowerCase()} expires ${expires}`,
          link: `/family/${i.memberId}`,
          sourceKey: `id:${i.id}:${expires}`,
        }),
      );
  }
  const ending = (w: (typeof warranties)[number], end: string) =>
    notify(here, {
      kind: 'expiry',
      area: ASSET_AREAS[w.kind as AssetKind],
      title: `${w.of}: ${w.name} ends ${end}`,
      link: `${ASSET_PATHS[w.kind as AssetKind]}/${w.assetId}/warranty`,
      sourceKey: `warranty:${w.id}:${end}`,
    });
  for (const w of warranties)
    if (w.coveredUntil && w.coveredUntil <= addDays(now, 30) && !ended.includes(w.id))
      await alone(householdId, `warranty ${w.id}`, () => ending(w, w.coveredUntil!));
  for (const { id } of cars)
    await alone(householdId, `car ${id}`, async () => {
      await holdAssets([id]);
      await dateRoutines(id);
      const miles = (await withRoutines({ ids: [id] }))[0]?.mileage?.miles;
      for (const w of warranties)
        if (
          w.assetId === id &&
          w.endsMiles &&
          miles !== undefined &&
          miles <= w.endsMiles &&
          miles >= w.endsMiles - 1000
        )
          await ending(w, `at ${mi(w.endsMiles)}`);
    });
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
  // An import never brings back what was deleted, so the keys it knows them by outlast the records.
  // Together, so none goes whose key wasn't kept.
  await alone(householdId, 'imported health records', async () => {
    await sql`insert into health_deleted_import_keys (member_id, kind, import_key)
      select member_id, 'test', import_key from health_tests where deleted_at < ${old} and import_key is not null
      union all select member_id, 'note', import_key from notes
        where deleted_at < ${old} and import_key is not null
      union all select r.member_id, 'result', r.import_key from health_results r
        join health_tests t on t.id = r.test_id where t.deleted_at < ${old} and r.import_key is not null`.execute(db());
    for (const t of ['notes', 'healthTests'] as const) await db().deleteFrom(t).where('deletedAt', '<', old).execute();
  });
  for (const t of [
    'identityDocuments',
    'insurancePlans',
    'tasks',
    'projects',
    'trips',
    'purchases',
    'purchaseCategories',
    'healthVisits',
    'healthConditions',
    'healthVisionPrescriptions',
    'healthMedicationCourses',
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
  await andFiles('assets', async () =>
    (await db().deleteFrom('assets').where('deletedAt', '<', old).returning('photoKey').execute()).map(
      (a) => a.photoKey,
    ),
  );
  // A video or a page goes with the last thing it was on. None that is being put on something else meanwhile.
  await alone(householdId, 'links', () =>
    sql`delete from web_links where id in (select l.id from web_links l
      where not exists (select 1 from web_link_items i where i.link_id = l.id) for update skip locked)`.execute(db()),
  );
  // Three years of a car's mileage, and its newest however old.
  await alone(householdId, 'mileage', () =>
    sql`delete from auto_readings r where r.read_on < (now() - interval '3 years')::date
      and r.read_on < (select max(n.read_on) from auto_readings n where n.auto_id = r.auto_id)`.execute(db()),
  );
  await sweepAuth();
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
/**
 * What waits on another service runs beside the clock, never in its way, one round of each at a time: a tracker's first
 * read takes minutes.
 */
const rounds = new Map<string, Promise<void>>();
const beside = (job: string, fn: () => Promise<void>): void => {
  if (rounds.has(job)) return;
  rounds.set(
    job,
    fn()
      .catch((err: unknown) => logger.error({ err, job }, 'A job failed'))
      .finally(() => rounds.delete(job)),
  );
};
const trackers = { whoop, hevy, withings };
async function tick(kinds: JobKinds): Promise<void> {
  const h = await withAuth(() => db().selectFrom('households').select(['id', 'timeZone']).executeTakeFirst());
  if (!h) return;
  const run = (name: string, fn: () => Promise<unknown>) =>
    fn().catch((err: unknown) => logger.error({ err, job: name }, 'A job failed'));
  if (kinds.household) {
    await run('approvals', () => expireApprovals(h.id));
    beside('push', () => sendPushes(h.id));
    for (const [job, t] of Object.entries(trackers)) beside(job, () => t.syncDue(h.id));
    beside('mileage', () => mileageDue(h.id));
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
  if (kinds.backups) void copyAtStart();
  return async () => {
    clearInterval(timer);
    await running;
    await haltS3();
    await Promise.all(Object.values(trackers).map((t) => t.halt()));
    haltHomeAssistant();
    await Promise.all(rounds.values());
  };
}

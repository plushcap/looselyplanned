import { daysBetween, mi, type Reading } from '@lp/shared';
import { sql } from 'kysely';
import { requireAccess, type Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, today } from '../db/db.ts';
import { audit } from './audit.ts';
import { holdAssets, readingsOf, saveReading } from './assets.ts';
import { dateRoutines } from './maintenance.ts';
import { system } from './devices.ts';

/**
 * Cars' mileage from the household's own Home Assistant. The Owner gives its address and an access token once; each car
 * then names the entity its odometer is. It is only ever read: every call is a GET to its REST API. No call is made
 * inside a transaction.
 */
const KEY = 'home_assistant',
  CONTEXT = 'system_settings:home_assistant';
/** How often each car is read, and how soon one that had a problem is tried again. */
const EVERY_MS = 3 * 60 * 60_000,
  RETRY_MS = 60 * 60_000;
const TIMEOUT_MS = 15_000;
/** All of a large house's entities come to a few megabytes. */
const MOST_BYTES = 32 * 1024 * 1024;
const KM_IN_A_MILE = 1.609344;
/** More than anyone drives in a day: a reading that jumps further is a sensor's mistake, and would block every one after. */
const MOST_A_DAY = 2000;

/** An entity's name, and nothing that could be another path. */
export const ENTITY = /^(sensor|number|input_number)\.[a-z0-9_]{1,200}$/;

interface Connection {
  url: string;
  token: string;
}
async function readConnection(): Promise<Connection | null> {
  const row = await db().selectFrom('systemSettings').select('value').where('key', '=', KEY).executeTakeFirst();
  return row
    ? (JSON.parse(openSealed((row.value as { sealed: string }).sealed, CONTEXT).toString()) as Connection)
    : null;
}
/** Whether it is set up. Run as the household. */
export const isConnected = async (): Promise<boolean> =>
  !!(await db().selectFrom('systemSettings').select('key').where('key', '=', KEY).executeTakeFirst());

/** What the settings page shows: never the token. */
export const status = (householdId: string) =>
  system(householdId, async () => ({
    url: (await readConnection())?.url ?? null,
    cars: await db()
      .selectFrom('assets')
      .select(['id', 'name', 'haEntity', 'haCheckedAt', 'haProblem'])
      .where('deletedAt', 'is', null)
      .where('haEntity', 'is not', null)
      .orderBy('id')
      .execute(),
  }));

/** The address as it is kept: where Home Assistant is, with nothing after it but the path it may be under. */
function addressOf(given: string): string {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw invalid('Enter the whole address, such as http://homeassistant.local:8123.');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password)
    throw invalid('Use an address that starts with http:// or https://, with no name or password in it.');
  return url.origin + url.pathname.replace(/\/+$/, '');
}
/** Save the connection once it answers, so one that doesn't work is never kept. */
export async function save(ctx: Ctx, input: { url: string; token?: string | undefined }): Promise<{ found: number }> {
  const url = addressOf(input.url),
    saved = await system(ctx.householdId, readConnection);
  // A token goes only to the address it was given for.
  const token = input.token || (saved?.url === url ? saved.token : undefined);
  if (!token) throw new AppError(400, 'INVALID', 'Enter the access token for that address.', { field: 'token' });
  const found = (await odometersOf({ url, token })).length;
  await system(ctx.householdId, async () => {
    const value = JSON.stringify({ sealed: seal(JSON.stringify({ url, token }), CONTEXT) });
    await db()
      .insertInto('systemSettings')
      .values({ key: KEY, value })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value, updatedAt: new Date() }))
      .execute();
    await audit('home_assistant.configured', ctx);
  });
  return { found };
}
/** Cars that were read from it keep their mileage, and are typed in by hand from now on. */
export const remove = (ctx: Ctx): Promise<void> =>
  system(ctx.householdId, async () => {
    await db().deleteFrom('systemSettings').where('key', '=', KEY).execute();
    await db()
      .updateTable('assets')
      .set({ haEntity: null, haCheckedAt: null, haProblem: null })
      .where('haEntity', 'is not', null)
      .execute();
    await audit('home_assistant.removed', ctx);
  });

// ── Reading ──────────────────────────────────────────────────────────────────────────
let send: typeof fetch = (...args) => fetch(...args);
/** For tests: a stand-in for Home Assistant. */
export const setHomeAssistantFetch = (f: typeof fetch): void => {
  send = f;
};
const stopping = new AbortController();
/** Ends every call at once, for a clean stop. */
export const halt = (): void => stopping.abort();

const failed = (message: string, code = 'HOME_ASSISTANT_FAILED'): AppError => new AppError(502, code, message);
/** One GET. Every failure is in words for the person: what Home Assistant said isn't repeated. */
async function get(c: Connection, path: string): Promise<unknown> {
  let response: Response;
  try {
    response = await send(`${c.url}/api/${path}`, {
      headers: { authorization: `Bearer ${c.token}`, accept: 'application/json' },
      signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      // A redirect could take the token somewhere else.
      redirect: 'error',
    });
  } catch {
    throw failed('Home Assistant didn’t answer. Check its address, and that this server can reach it.');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      throw failed('Home Assistant refused the access token. Make a new one there and save it in Settings.');
    if (response.status === 404) throw failed('Home Assistant has nothing by that name.', 'HOME_ASSISTANT_NOT_FOUND');
    throw failed(`Home Assistant had a problem (${response.status}). Try again later.`);
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of response.body ?? []) {
      size += part.length;
      if (size > MOST_BYTES) throw new Error('too large');
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw failed('That address answered, but not as Home Assistant does. Check it.');
  }
}
interface Entity {
  entity: string;
  name: string;
  /** Null when it can't say now: the car is asleep, or its maker's service is away. */
  miles: number | null;
}
/** An entity that measures distance in miles or kilometers, or null for anything else. */
function distance(raw: unknown): Entity | null {
  const s = raw as { entity_id?: unknown; state?: unknown; attributes?: Record<string, unknown> } | null;
  if (typeof s !== 'object' || !s || typeof s.entity_id !== 'string' || !ENTITY.test(s.entity_id)) return null;
  const unit = s.attributes?.['unit_of_measurement'],
    name = s.attributes?.['friendly_name'];
  if (unit !== 'mi' && unit !== 'km') return null;
  const n = typeof s.state === 'string' && /^\d+(\.\d+)?$/.test(s.state) ? Number(s.state) : null;
  return {
    entity: s.entity_id,
    name: typeof name === 'string' && name ? name.slice(0, 200) : s.entity_id,
    miles: n === null ? null : Math.floor(unit === 'km' ? n / KM_IN_A_MILE : n),
  };
}
const isOdometer = (e: Entity): boolean => /odometer|mileage/i.test(`${e.entity} ${e.name}`);
async function odometersOf(c: Connection): Promise<Entity[]> {
  const all = await get(c, 'states');
  if (!Array.isArray(all)) throw failed('That address answered, but not as Home Assistant does. Check it.');
  const measures = all.map(distance).filter((e) => e !== null),
    odometers = measures.filter(isOdometer);
  // Only when nothing is called an odometer are the other distances offered.
  return (odometers.length ? odometers : measures).toSorted((a, b) => a.name.localeCompare(b.name)).slice(0, 200);
}
const notSetUp = (): AppError =>
  conflict(
    'Home Assistant isn’t set up yet. The Owner sets it up in Settings › Home Assistant.',
    'HOME_ASSISTANT_NOT_SET_UP',
  );
/** What a car's mileage can be read from, for whoever may change the cars. */
export async function odometers(ctx: Ctx): Promise<Entity[]> {
  requireAccess(ctx, 'autos', 'change');
  const c = await system(ctx.householdId, readConnection);
  if (!c) throw notSetUp();
  return odometersOf(c);
}

const carsRead = () =>
  db()
    .selectFrom('assets')
    .select(['id', 'haEntity', 'haCheckedAt', 'haProblem'])
    .where('deletedAt', 'is', null)
    .where('haEntity', 'is not', null);
/** Keep what was read, or why nothing was. The answer is the problem there was, or null. Run as the household. */
async function keep(
  autoId: string,
  entity: string,
  miles: number | null,
  problem: string | null,
): Promise<string | null> {
  await holdAssets([autoId]);
  // The car may have been changed, or deleted, while Home Assistant was asked.
  const still = await carsRead().where('id', '=', autoId).where('haEntity', '=', entity).executeTakeFirst();
  if (!still) return null;
  const now = await today();
  if (miles !== null) {
    const { rows } =
        await sql<Reading>`select * from (${readingsOf([autoId])}) r order by miles desc, read_on desc limit 1`.execute(
          db(),
        ),
      last = rows[0];
    if (last && miles < last.miles)
      problem = `Home Assistant says ${mi(miles)}, less than the ${mi(last.miles)} of ${last.readOn}. It was left out.`;
    // A car that has just been connected can say this until it is first driven, and the real one would be too far from it.
    else if (!last && miles === 0) problem = 'Home Assistant says 0 mi. If that is right, type it in once.';
    // From the last one, whoever gave it, so one typed in once settles it. This is for a sensor of something else, or in
    // another unit, which is far off at once.
    else if (miles > 2_000_000 || (last && miles - last.miles > MOST_A_DAY * (daysBetween(last.readOn, now) + 1)))
      problem = `Home Assistant says ${mi(miles)}, too far from the last mileage to be right. If it is, type it in once.`;
    else {
      await saveReading(autoId, now, miles, 'home_assistant');
      await dateRoutines(autoId);
    }
  }
  await db()
    .updateTable('assets')
    .set({ haCheckedAt: new Date(), haProblem: problem })
    .where('id', '=', autoId)
    .execute();
  return problem;
}
async function readCar(
  householdId: string,
  c: Connection,
  car: { id: string; haEntity: string | null },
): Promise<string | null> {
  const entity = car.haEntity!;
  let miles: number | null = null,
    problem: string | null = null;
  try {
    const e = distance(await get(c, `states/${entity}`));
    miles = e?.miles ?? null;
    if (!e) problem = 'That entity isn’t a distance in miles or kilometers. Choose another.';
    else if (miles === null) problem = 'Home Assistant can’t say right now. It is asked again within the hour.';
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (stopping.signal.aborted) return null;
    problem = error.message;
  }
  return system(householdId, () => keep(car.id, entity, miles, problem));
}
/** Read one car's mileage now, for whoever may change the cars. The answer is the problem there was, or null. */
export async function readNow(ctx: Ctx, autoId: string): Promise<{ problem: string | null }> {
  requireAccess(ctx, 'autos', 'change');
  const { c, car } = await system(ctx.householdId, async () => ({
    c: await readConnection(),
    car: await carsRead().where('id', '=', autoId).executeTakeFirst(),
  }));
  if (!c) throw notSetUp();
  if (!car) throw notFound('car');
  return { problem: await readCar(ctx.householdId, c, car) };
}
/** The clock's round: each car whose turn it is. */
export async function readDue(householdId: string): Promise<void> {
  const { c, cars } = await system(householdId, async () => {
    const all = await carsRead().orderBy('id').execute(),
      due = all.filter(
        (a) => !a.haCheckedAt || Date.now() - a.haCheckedAt.getTime() >= (a.haProblem ? RETRY_MS : EVERY_MS),
      );
    return { cars: due, c: due.length ? await readConnection() : null };
  });
  if (!c) return;
  for (const car of cars) {
    if (stopping.signal.aborted) return;
    await readCar(householdId, c, car).catch((err: unknown) =>
      logger.error({ err, autoId: car.id }, 'A car’s mileage could not be read'),
    );
  }
}

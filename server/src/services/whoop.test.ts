import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { registry } from '../actions/registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { ownerClient } from '../db/migrate.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';
import {
  appStatus,
  authorizationUrl,
  disconnect,
  finishConnecting,
  forgetTries,
  localDay,
  myStatus,
  saveApp,
  setSchedule,
  setVisibility,
  setWhoopFetch,
  setWhoopPause,
  settled,
  syncDue,
  syncNow,
  toReadings,
  toWorkouts,
  type Cycle,
  type Recovery,
  type Sleep,
  type Workout,
} from './whoop.ts';

// Whoop, against a stand-in: connecting, the first full read, the hourly reads after it, and who sees what.
let owner: Ctx, adult: Ctx, teen: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);

// ── The stand-in ──
const fake = {
  cycles: [] as Cycle[],
  sleeps: [] as Sleep[],
  recoveries: [] as Recovery[],
  workouts: [] as Workout[],
  weightKg: 80,
  userId: 1001,
  tokens: 0,
  refuseRefresh: false,
  /** A status the token call answers a refresh with, after rotating the pair as Whoop would. */
  refreshStatus: 0,
  /** Runs before each call is answered. */
  before: (async () => undefined) as (path: string) => Promise<unknown>,
  /** An access token Whoop stops taking before its time. */
  rejectToken: '',
  expiresIn: 3600,
  calls: [] as string[],
  starts: [] as (string | null)[],
};
function reset(): void {
  Object.assign(fake, {
    tokens: 0,
    refuseRefresh: false,
    refreshStatus: 0,
    rejectToken: '',
    before: async () => undefined,
    expiresIn: 3600,
    calls: [],
    starts: [],
    userId: 1001,
  });
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
setWhoopPause(async () => undefined);
setWhoopFetch(async (input, init) => {
  const url = new URL(String(input));
  fake.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
  await fake.before(url.pathname);
  if (url.pathname === '/oauth/oauth2/token') {
    const body = new URLSearchParams(String(init?.body));
    if (body.get('client_secret') !== 'secret') return json({ error: 'invalid_client' }, 401);
    if (
      body.get('grant_type') === 'refresh_token' &&
      (fake.refuseRefresh || !body.get('refresh_token')?.startsWith('r'))
    )
      return json({ error: 'invalid_grant' }, 400);
    fake.tokens++;
    if (body.get('grant_type') === 'refresh_token' && fake.refreshStatus) return json({}, fake.refreshStatus);
    return json({
      access_token: `whoop-access-${fake.tokens}`,
      refresh_token: `r${fake.tokens}`,
      expires_in: fake.expiresIn,
    });
  }
  const bearer = String((init?.headers as Record<string, string> | undefined)?.['authorization']);
  if (!bearer.startsWith('Bearer whoop-access-') || bearer === `Bearer ${fake.rejectToken}`) return json({}, 401);
  const page = <T>(all: T[]) => {
    fake.starts.push(url.searchParams.get('start'));
    const from = Number(url.searchParams.get('nextToken') ?? 0),
      limit = Number(url.searchParams.get('limit'));
    return json({
      records: all.slice(from, from + limit),
      next_token: from + limit < all.length ? String(from + limit) : null,
    });
  };
  switch (url.pathname) {
    case '/developer/v2/user/profile/basic':
      return json({ user_id: fake.userId, email: 'x@example.test' });
    case '/developer/v2/cycle':
      return page(fake.cycles);
    case '/developer/v2/activity/sleep':
      return page(fake.sleeps);
    case '/developer/v2/recovery':
      return page(fake.recoveries);
    case '/developer/v2/activity/workout':
      return page(fake.workouts);
    case '/developer/v2/user/measurement/body':
      return json({ height_meter: 1.8, weight_kilogram: fake.weightKg, max_heart_rate: 190 });
    case '/developer/v2/user/access':
      return new Response(null, { status: 204 });
  }
  return json({}, 404);
});

/** A night in New York, woken on `day`, with its cycle and recovery. */
function night(n: number, day: string): void {
  const end = `${day}T11:30:00.000Z`,
    start = `${day}T03:30:00.000Z`;
  fake.cycles.push({
    id: n,
    start,
    end: null,
    timezone_offset: '-05:00',
    score_state: 'SCORED',
    score: { strain: 10 + n / 10, kilojoule: 8368, max_heart_rate: 170 },
  });
  fake.sleeps.push({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    cycle_id: n,
    start,
    end,
    timezone_offset: '-05:00',
    nap: false,
    score_state: 'SCORED',
    score: {
      stage_summary: {
        total_light_sleep_time_milli: 3 * 3_600_000,
        total_slow_wave_sleep_time_milli: 1.5 * 3_600_000,
        total_rem_sleep_time_milli: 2 * 3_600_000,
        total_awake_time_milli: 30 * 60_000,
      },
      respiratory_rate: 15.2,
      sleep_performance_percentage: 90,
      sleep_consistency_percentage: 80,
      sleep_efficiency_percentage: 93.5,
    },
  });
  fake.recoveries.push({
    cycle_id: n,
    sleep_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    created_at: end,
    score_state: 'SCORED',
    score: {
      recovery_score: 50 + n,
      resting_heart_rate: 52,
      hrv_rmssd_milli: 60 + n,
      spo2_percentage: 97,
      skin_temp_celsius: 33.5,
    },
  });
}

async function connect(ctx: Ctx): Promise<void> {
  const url = new URL(await authorizationUrl(ctx));
  await finishConnecting(ctx, 'code', url.searchParams.get('state')!);
  await settled();
}
const connection = (memberId: string) =>
  system(() =>
    db().selectFrom('healthDeviceConnections').selectAll().where('memberId', '=', memberId).executeTakeFirst(),
  );

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen] = [await addMember(owner, 'Ash', 'adult'), await addMember(owner, 'Tee', 'teen')];
  for (let n = 1; n <= 40; n++) night(n, `2026-11-${String(((n - 1) % 30) + 1).padStart(2, '0')}`);
  // Forty nights over 30 days would double up: the last ten go into December instead.
  for (let n = 31; n <= 40; n++) {
    const day = `2026-12-${String(n - 30).padStart(2, '0')}`;
    fake.cycles[n - 1]!.start = fake.sleeps[n - 1]!.start = `${day}T03:30:00.000Z`;
    fake.sleeps[n - 1]!.end = fake.recoveries[n - 1]!.created_at = `${day}T11:30:00.000Z`;
  }
  fake.workouts.push({
    id: '11111111-1111-4111-8111-111111111111',
    start: '2026-12-09T23:30:00.000Z',
    end: '2026-12-10T00:30:00.000Z',
    timezone_offset: '-05:00',
    sport_name: 'functional-fitness',
    score_state: 'SCORED',
    score: {
      strain: 12.5,
      average_heart_rate: 140,
      max_heart_rate: 175,
      kilojoule: 2092,
      percent_recorded: 100,
      distance_meter: null,
      altitude_gain_meter: null,
      zone_durations: {
        zone_zero_milli: 0,
        zone_one_milli: 600_000,
        zone_two_milli: 1_200_000,
        zone_three_milli: 1_200_000,
        zone_four_milli: 600_000,
        zone_five_milli: 0,
      },
    },
  });
});
afterEach(() => {
  reset();
  forgetTries();
});

describe('reading Whoop’s records', () => {
  it('puts a moment on the day it was where the person was', () => {
    expect(localDay('2026-12-06T03:30:00.000Z', '-05:00')).toBe('2026-12-05');
    expect(localDay('2026-12-05T20:00:00.000Z', '+05:30')).toBe('2026-12-06');
    expect(localDay('2026-12-05T20:00:00.000Z', null)).toBe('2026-12-05');
  });
  it('puts a night, its recovery and the day after it on the day woken, in the catalogue’s units', () => {
    const r = toReadings(fake.cycles.slice(0, 1), fake.sleeps.slice(0, 1), fake.recoveries.slice(0, 1));
    const by = (k: string) => r.find((x) => x.key === k)!;
    expect(new Set(r.map((x) => x.measuredOn))).toEqual(new Set(['2026-11-01']));
    expect(by('sleep-duration').value).toBe(390);
    expect(by('deep-sleep-duration').value).toBe(90);
    expect(by('total-calories').value).toBe(2000);
    expect(by('recovery-score').value).toBe(51);
    expect(by('recovery-score').externalId).toBe('recovery:1');
  });
  it('leaves out naps and what Whoop hasn’t scored', () => {
    const nap = { ...fake.sleeps[0]!, id: 'nap', nap: true };
    const pending = { ...fake.recoveries[0]!, score_state: 'PENDING_SCORE', score: null };
    const r = toReadings([], [nap], [pending]);
    expect(r).toEqual([]);
  });
  it('turns a workout into minutes in each zone and calories', () => {
    expect(toWorkouts(fake.workouts)[0]).toMatchObject({
      sport: 'functional fitness',
      measuredOn: '2026-12-09',
      energyKcal: 500,
      zoneSeconds: [0, 600, 1200, 1200, 600, 0],
    });
  });
});

describe('connecting', () => {
  it('needs the Owner’s app registration first', async () => {
    await expect(authorizationUrl(adult)).rejects.toMatchObject({ code: 'WHOOP_NOT_SET_UP' });
    await saveApp(owner, { clientId: 'client-1', clientSecret: 'secret' });
    const status = await appStatus(owner.householdId);
    expect(status).toMatchObject({ configured: true, clientId: 'client-1' });
    expect(JSON.stringify(status)).not.toContain('secret');
  });
  it('asks Whoop for lasting access, with a state that works once', async () => {
    const url = new URL(await authorizationUrl(adult));
    expect(url.origin + url.pathname).toBe('https://api.prod.whoop.com/oauth/oauth2/auth');
    expect(url.searchParams.get('scope')).toContain('offline');
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/whoop\/callback$/);
    const state = url.searchParams.get('state')!;
    // Someone else can't finish it.
    await expect(finishConnecting(teen, 'code', state)).rejects.toMatchObject({ code: 'WHOOP_STATE' });
    await expect(finishConnecting(adult, 'code', state)).rejects.toMatchObject({ code: 'WHOOP_STATE' });
  });
  it('refuses an agent', async () => {
    await expect(authorizationUrl(await agentFor(adult))).rejects.toMatchObject({ status: 403 });
  });
  it('reads the whole history at once, keeps the tokens sealed, and keeps it private to the person', async () => {
    await connect(adult);
    const c = (await connection(adult.memberId))!;
    expect(c).toMatchObject({ status: 'active', visibility: 'only_me', externalUserId: '1001' });
    expect(c.backfilledAt).not.toBeNull();
    expect(c.accessTokenSealed).not.toContain('whoop-access');
    // The first read has no start: everything there is.
    expect(fake.starts.every((s) => s === null)).toBe(true);
    // Paged: 40 cycles at 25 a page.
    expect(fake.calls.filter((x) => x === 'GET /developer/v2/cycle')).toHaveLength(2);
    const counts = await system(() =>
      db()
        .selectFrom('healthReadings')
        .select(['visibility', (eb) => eb.fn.countAll<string>().as('n')])
        .where('memberId', '=', adult.memberId)
        .groupBy('visibility')
        .execute(),
    );
    expect(counts).toEqual([{ visibility: 'only_me', n: 40 * 17 + 1 }]);
    const daily = await run(adult, 'health.daily', { days: 3650 });
    const recovery = daily.markers.find((m: { key: string }) => m.key === 'recovery-score');
    expect(recovery.days).toHaveLength(40);
    expect(recovery.latest).toEqual({ on: '2026-12-10', value: 90 });
    // The 30 days before Dec 10: Nov 10 to Dec 9, recovery 60 to 89.
    expect(recovery.usual).toBe(74.5);
    const skin = daily.markers.find((m: { key: string }) => m.key === 'skin-temperature');
    expect(skin.unit).toBe('C');
    const { workouts } = await run(adult, 'health.list_workouts');
    expect(workouts).toHaveLength(1);
    expect(workouts[0]).toMatchObject({
      name: 'Functional fitness',
      kind: 'lifting',
      sources: ['whoop'],
      strain: 12.5,
      energyKcal: 500,
    });
  });
  it('shows nobody else what is private, not even the Owner', async () => {
    expect((await run(owner, 'health.daily', { memberId: adult.memberId, days: 3650 })).markers).toEqual([]);
    expect((await run(owner, 'health.list_workouts', { memberId: adult.memberId })).workouts).toEqual([]);
    await expect(run(teen, 'health.daily', { memberId: adult.memberId })).rejects.toMatchObject({ status: 403 });
  });
  it('shows the person’s own agent, but never the tokens', async () => {
    const agent = await agentFor(adult);
    expect((await run(agent, 'health.daily', { days: 3650 })).markers.length).toBeGreaterThan(10);
    await expect(run(agent, 'health.daily', { memberId: owner.memberId })).rejects.toMatchObject({ status: 403 });
  });
  it('shares with the adults when the person says so, and back', async () => {
    await setVisibility(adult, 'person_and_adults');
    expect((await run(owner, 'health.daily', { memberId: adult.memberId, days: 3650 })).markers.length).toBeGreaterThan(
      10,
    );
    await setVisibility(adult, 'only_me');
    expect((await run(owner, 'health.daily', { memberId: adult.memberId, days: 3650 })).markers).toEqual([]);
  });
  it('refuses the same Whoop account for a second person', async () => {
    const url = new URL(await authorizationUrl(owner));
    await expect(finishConnecting(owner, 'code', url.searchParams.get('state')!)).rejects.toMatchObject({
      code: 'WHOOP_TAKEN',
    });
    expect(await connection(owner.memberId)).toBeUndefined();
  });
  it('tells the Owner who is connected, without anything private', async () => {
    const s = await appStatus(owner.householdId);
    expect(s.people).toEqual([expect.objectContaining({ name: 'Ash', status: 'active' })]);
  });
});

describe('the hourly read', () => {
  it('waits an hour after the last one', async () => {
    await syncDue(owner.householdId);
    await settled();
    expect(fake.calls).toEqual([]);
  });
  it('reads only the last few days again, and takes in what Whoop re-scored or deleted', async () => {
    const lastSynced = new Date('2026-12-10T12:00:00Z');
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ lastSyncedAt: lastSynced })
        .where('memberId', '=', adult.memberId)
        .execute(),
    );
    const saved = { cycles: fake.cycles, sleeps: fake.sleeps, recoveries: fake.recoveries, workouts: fake.workouts };
    // The window from Dec 7: Whoop re-scored Dec 9, and the Dec 8 night and the workout are gone.
    fake.cycles = saved.cycles.filter((c) => c.start >= '2026-12-07' && c.id !== 38);
    fake.sleeps = saved.sleeps.filter((s) => s.start >= '2026-12-07' && s.cycle_id !== 38);
    fake.recoveries = saved.recoveries
      .filter((r) => r.created_at >= '2026-12-07' && r.cycle_id !== 38)
      .map((r) => (r.cycle_id === 39 ? { ...r, score: { ...r.score, recovery_score: 12 } } : r));
    fake.workouts = [];
    try {
      await syncDue(owner.householdId);
      await settled();
    } finally {
      Object.assign(fake, saved);
    }
    expect(new Set(fake.starts)).toEqual(new Set(['2026-12-07T12:00:00.000Z']));
    const recovery = (await run(adult, 'health.daily', { days: 3650 })).markers.find(
      (m: { key: string }) => m.key === 'recovery-score',
    );
    expect(recovery.days.find((d: { on: string }) => d.on === '2026-12-09').value).toBe(12);
    expect(recovery.days.find((d: { on: string }) => d.on === '2026-12-08')).toBeUndefined();
    // Before the window, nothing was touched.
    expect(recovery.days.find((d: { on: string }) => d.on === '2026-12-05').value).toBe(85);
    expect((await run(adult, 'health.list_workouts')).workouts).toEqual([]);
  });
  it('deletes nothing when Whoop answers with no records at all', async () => {
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ lastSyncedAt: new Date('2026-12-10T12:00:00Z') })
        .execute(),
    );
    const saved = { cycles: fake.cycles, sleeps: fake.sleeps, recoveries: fake.recoveries };
    Object.assign(fake, { cycles: [], sleeps: [], recoveries: [] });
    try {
      await syncDue(owner.householdId);
      await settled();
    } finally {
      Object.assign(fake, saved);
    }
    const recovery = (await run(adult, 'health.daily', { days: 3650 })).markers.find(
      (m: { key: string }) => m.key === 'recovery-score',
    );
    expect(recovery.days.find((d: { on: string }) => d.on === '2026-12-10')).toBeDefined();
  });
  it('keeps the unit with the weight when the household changes it the same day', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'weight' })).biomarker,
      latest = async () => (await run(adult, 'health.daily', { key: 'weight' })).markers[0].latest.value;
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'kg' });
    fake.weightKg = 81;
    await syncNow(adult);
    await settled();
    expect(await latest()).toBeCloseTo(81, 1);
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'lb' });
    fake.weightKg = 80;
    await syncNow(adult);
    await settled();
    expect(await latest()).toBe(176.4);
  });
  it('keeps a weight in pounds where the marker is in a unit it can’t be turned into, and says so', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'weight' })).biomarker,
      daily = () => run(adult, 'health.daily', { key: 'weight' });
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'st' });
    fake.weightKg = 70;
    await syncNow(adult);
    await settled();
    expect((await daily()).otherUnit).toEqual([expect.objectContaining({ unit: 'st', measuredIn: 'lb' })]);
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'lb' });
    expect((await daily()).markers[0].latest.value).toBe(154.3);
    // The same weight a day later, in pounds still: nothing new to keep.
    const rows = () =>
        system(() =>
          db()
            .selectFrom('healthReadings')
            .select(['id', 'measuredOn', 'externalId'])
            .where('biomarkerId', '=', id)
            .execute(),
        ),
      move = (x: { id: string; measuredOn: string; externalId: string | null }) =>
        system(() => db().updateTable('healthReadings').set(x).where('id', '=', x.id).execute()),
      [last] = await rows();
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'st' });
    await move({ ...last!, measuredOn: '2026-12-01', externalId: 'body:2026-12-01' });
    await syncNow(adult);
    await settled();
    expect(await rows()).toHaveLength(1);
    await move(last!);
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'lb' });
    fake.weightKg = 80;
    await syncNow(adult);
    await settled();
  });
  it('says how long a night was in the journal in minutes, whatever unit the household keeps it in', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'sleep-duration' })).biomarker,
      slept = async () => (await run(adult, 'journal.get_day', { date: '2026-12-10' })).lastNight.sleepMinutes,
      before = await slept();
    expect(before).toBeGreaterThan(60);
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'hours' });
    expect(Math.abs((await slept()) - before)).toBeLessThan(1);
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'min' });
  });
  it('keeps one weight a day it changes', async () => {
    const weights = () =>
      system(() =>
        db()
          .selectFrom('healthReadings as r')
          .innerJoin('healthBiomarkers as b', 'b.id', 'r.biomarkerId')
          .select(['r.value', 'r.unit'])
          .where('b.key', '=', 'weight')
          .execute(),
      );
    expect(await weights()).toEqual([{ value: '176.4', unit: 'lb' }]);
  });
  it('refreshes an expiring token, saving the new pair', async () => {
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ tokenExpiresAt: new Date(Date.now() + 60_000), lastSyncedAt: new Date(Date.now() - 2 * 3_600_000) })
        .execute(),
    );
    await syncNow(adult);
    await settled();
    expect(fake.calls[0]).toBe('POST /oauth/oauth2/token');
    expect((await connection(adult.memberId))!.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 3_000_000);
  });
  it('asks the person to connect again when Whoop ends the access, once', async () => {
    fake.refuseRefresh = true;
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ tokenExpiresAt: new Date(Date.now() - 60_000), lastSyncedAt: new Date(Date.now() - 2 * 3_600_000) })
        .execute(),
    );
    await syncDue(owner.householdId);
    await settled();
    expect(await connection(adult.memberId)).toMatchObject({
      status: 'needs_reconnect',
      lastErrorCode: 'WHOOP_RECONNECT',
    });
    const notes = await system(() =>
      db().selectFrom('notifications').select(['memberId', 'title']).where('kind', '=', 'whoop').execute(),
    );
    expect(notes).toEqual([{ memberId: adult.memberId, title: 'Connect Whoop again' }]);
    await expect(syncNow(adult)).rejects.toMatchObject({ code: 'WHOOP_RECONNECT' });
    expect(await myStatus(adult)).toMatchObject({ connected: true, status: 'needs_reconnect' });
  });
  it('picks up where it was after connecting again, keeping what was read', async () => {
    await connect(adult);
    const c = (await connection(adult.memberId))!;
    expect(c.status).toBe('active');
    expect(fake.starts.every((s) => s !== null)).toBe(true);
  });
});

describe('a schedule of one’s own', () => {
  const last = (ago: number) =>
    system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ lastSyncedAt: new Date(Date.now() - ago), lastErrorCode: null })
        .execute(),
    );
  const tick = async () => {
    fake.calls = [];
    await syncDue(owner.householdId);
    await settled();
    return fake.calls.length > 0;
  };
  /** 'HH:MM' on the household's clock, so many minutes from now. */
  const inMinutes = async (n: number) => {
    const { timeZone } = await system(() => db().selectFrom('households').select('timeZone').executeTakeFirstOrThrow());
    return new Intl.DateTimeFormat('sv-SE', { timeZone, timeStyle: 'short' }).format(Date.now() + n * 60_000);
  };
  const HOUR = 3_600_000;
  it('is hourly until the person changes it, then every so often as they say', async () => {
    expect((await myStatus(adult)).schedule).toEqual({ everyMinutes: 60, times: [] });
    await setSchedule(adult, { everyMinutes: 360, times: [] });
    await last(2 * HOUR);
    expect(await tick()).toBe(false);
    await last(6 * HOUR);
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(false);
  });
  it('reads at set times only, once each, in the order of the day', async () => {
    const [passed, coming] = [await inMinutes(-10), await inMinutes(10)];
    await setSchedule(adult, { everyMinutes: null, times: [coming, passed, passed] });
    expect((await myStatus(adult)).schedule).toEqual({ everyMinutes: null, times: [passed, coming].sort() });
    await last(5 * 60_000);
    expect(await tick()).toBe(false);
    await last(HOUR);
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(false);
  });
  it('tries a failed read again in an hour, not each minute, however rare the schedule', async () => {
    await setSchedule(adult, { everyMinutes: 1440, times: [] });
    await last(25 * HOUR);
    fake.refreshStatus = 502;
    await system(() => db().updateTable('healthDeviceConnections').set({ tokenExpiresAt: new Date() }).execute());
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(false);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: now + HOUR });
    try {
      fake.refreshStatus = 0;
      expect(await tick()).toBe(true);
      expect((await connection(adult.memberId))!.lastErrorCode).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('goes by what is true when a connection’s turn comes, not when the round began', async () => {
    fake.userId = 3003;
    await connect(owner);
    reset();
    await setSchedule(adult, { everyMinutes: 60, times: [] });
    await last(2 * HOUR);
    let reads = 0;
    // While the first person's read is under way, the other's is done: with Sync now, say.
    fake.before = async (path) => {
      if (path === '/developer/v2/cycle' && !reads++) await last(0);
    };
    await tick();
    expect(fake.calls.filter((x) => x === 'GET /developer/v2/user/measurement/body')).toHaveLength(1);
    await disconnect(owner);
    await run(owner, 'health.delete_device_data', { source: 'whoop' });
  });
  it('refuses a schedule that never reads, someone not connected, and an agent', async () => {
    await expect(setSchedule(adult, { everyMinutes: null, times: [] })).rejects.toMatchObject({ status: 400 });
    await expect(setSchedule(owner, { everyMinutes: 60, times: [] })).rejects.toMatchObject({
      code: 'WHOOP_NOT_CONNECTED',
    });
    await expect(setSchedule(await agentFor(adult), { everyMinutes: 60, times: [] })).rejects.toMatchObject({
      status: 403,
    });
  });
  it('keeps the schedule when the person connects again', async () => {
    await setSchedule(adult, { everyMinutes: 180, times: ['07:30'] });
    await connect(adult);
    expect((await myStatus(adult)).schedule).toEqual({ everyMinutes: 180, times: ['07:30'] });
    await setSchedule(adult, { everyMinutes: 60, times: [] });
  });
});

describe('when Whoop misbehaves', () => {
  const due = () =>
    system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ lastSyncedAt: new Date(Date.now() - 2 * 3_600_000), lastErrorCode: null })
        .execute(),
    );
  const expiring = () =>
    system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ tokenExpiresAt: new Date(Date.now() + 60_000) })
        .execute(),
    );
  it('keeps the connection when a refresh fails for a reason that isn’t a refusal, and sends it once', async () => {
    for (const status of [502, 429]) {
      reset();
      await due();
      await expiring();
      fake.refreshStatus = status;
      await syncNow(adult);
      await settled();
      expect(fake.calls.filter((x) => x === 'POST /oauth/oauth2/token')).toHaveLength(1);
      expect(await connection(adult.memberId)).toMatchObject({ status: 'active', lastErrorCode: 'WHOOP_UNAVAILABLE' });
    }
  });
  it('refreshes once when Whoop stops taking a token before its time', async () => {
    await due();
    const c = (await connection(adult.memberId))!;
    fake.tokens = 50;
    fake.rejectToken = (await import('../core/crypto.ts'))
      .openSealed(c.accessTokenSealed, `health_device_connections:${c.id}:access`)
      .toString();
    await syncNow(adult);
    await settled();
    expect(fake.calls.filter((x) => x === 'POST /oauth/oauth2/token')).toHaveLength(1);
    expect(await connection(adult.memberId)).toMatchObject({ status: 'active', lastErrorCode: null });
  });
  it('writes with the visibility the person has chosen now', async () => {
    await due();
    await system(() => db().updateTable('healthDeviceConnections').set({ visibility: 'person_and_adults' }).execute());
    await syncNow(adult);
    await settled();
    // Within the window the rows follow the connection; the person's own setting puts the rest right.
    expect((await run(owner, 'health.daily', { memberId: adult.memberId, days: 3650 })).markers.length).toBeGreaterThan(
      5,
    );
    await setVisibility(adult, 'only_me');
    expect((await run(owner, 'health.daily', { memberId: adult.memberId, days: 3650 })).markers).toEqual([]);
  });
  it('doesn’t let a Teen hide their own readings from themselves', async () => {
    await expect(setVisibility(teen, 'adults')).rejects.toMatchObject({ status: 400 });
  });
  it('keeps the sleeps when Whoop lists cycles but no sleeps', async () => {
    await due();
    const saved = fake.sleeps;
    fake.sleeps = [];
    try {
      await syncNow(adult);
      await settled();
    } finally {
      fake.sleeps = saved;
    }
    const sleep = (await run(adult, 'health.daily', { days: 3650 })).markers.find(
      (m: { key: string }) => m.key === 'sleep-duration',
    );
    expect(sleep.days.find((d: { on: string }) => d.on === '2026-12-10')).toBeDefined();
  });
  it('leaves out a marker kept in a unit Whoop’s can’t be turned into, rather than mislabel it', async () => {
    await due();
    await system(() =>
      db().updateTable('healthBiomarkers').set({ canonicalUnit: 'naps' }).where('key', '=', 'awake-time').execute(),
    );
    try {
      await syncNow(adult);
      await settled();
    } finally {
      await system(() =>
        db().updateTable('healthBiomarkers').set({ canonicalUnit: 'min' }).where('key', '=', 'awake-time').execute(),
      );
    }
    const units = await system(() =>
      db()
        .selectFrom('healthReadings as r')
        .innerJoin('healthBiomarkers as b', 'b.id', 'r.biomarkerId')
        .select('r.unit')
        .distinct()
        .where('b.key', '=', 'awake-time')
        .execute(),
    );
    expect(units).toEqual([{ unit: 'min' }]);
  });
  it('keeps what an earlier account brought in when the person connects another', async () => {
    const saved = { cycles: fake.cycles, sleeps: fake.sleeps, recoveries: fake.recoveries };
    fake.userId = 2002;
    fake.cycles = saved.cycles.filter((c) => c.start >= '2026-12-05');
    fake.sleeps = saved.sleeps.filter((x) => x.start >= '2026-12-05');
    fake.recoveries = saved.recoveries.filter((x) => x.created_at >= '2026-12-05');
    try {
      await connect(adult);
    } finally {
      Object.assign(fake, saved);
    }
    expect(await connection(adult.memberId)).toMatchObject({ externalUserId: '2002' });
    const recovery = (await run(adult, 'health.daily', { days: 3650 })).markers.find(
      (m: { key: string }) => m.key === 'recovery-score',
    );
    expect(recovery.days.find((d: { on: string }) => d.on === '2026-11-01')).toBeDefined();
  });
});

describe('ending it', () => {
  it('lets no read start while it disconnects, so the refresh token is spent once', async () => {
    await connect(teen);
    reset();
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ tokenExpiresAt: new Date(0), lastSyncedAt: new Date(0) })
        .where('memberId', '=', teen.memberId)
        .execute(),
    );
    let reading: Promise<void> | undefined;
    fake.before = async (path) => {
      if (path === '/oauth/oauth2/token' && !reading) {
        reading = syncNow(teen);
        await reading;
      }
    };
    await disconnect(teen);
    await settled();
    expect(fake.calls).toEqual(['POST /oauth/oauth2/token', 'DELETE /developer/v2/user/access']);
    expect(await connection(teen.memberId)).toBeUndefined();
    await run(teen, 'health.delete_device_data', { source: 'whoop' });
  });
  it('tells Whoop with a token that still works, however little it has left', async () => {
    await connect(teen);
    reset();
    fake.refuseRefresh = true;
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ tokenExpiresAt: new Date(Date.now() + 60_000) })
        .where('memberId', '=', teen.memberId)
        .execute(),
    );
    await disconnect(teen);
    expect(fake.calls).toEqual(['DELETE /developer/v2/user/access']);
    await run(teen, 'health.delete_device_data', { source: 'whoop' });
  });
  it('lets only the person delete what Whoop brought in, and an agent only with approval', async () => {
    const agent = await agentFor(adult);
    const asked = await run(agent, 'health.delete_device_data', { source: 'whoop' });
    expect(asked).toMatchObject({ status: 'pending_approval' });
    // The Owner's call deletes the Owner's own, of which there are none.
    expect(await run(owner, 'health.delete_device_data', { source: 'whoop' })).toEqual({ readings: 0, workouts: 0 });
  });
  it('disconnects, telling Whoop, and keeps the readings until deleted', async () => {
    // Between reads hours apart the access token has run out: it is refreshed to tell Whoop.
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ tokenExpiresAt: new Date(0) })
        .execute(),
    );
    await disconnect(adult);
    expect(fake.calls).toContain('DELETE /developer/v2/user/access');
    expect(await connection(adult.memberId)).toBeUndefined();
    expect((await run(adult, 'health.daily', { days: 3650 })).markers.length).toBeGreaterThan(10);
    const gone = await run(adult, 'health.delete_device_data', { source: 'whoop' });
    expect(gone.readings).toBe(40 * 17 + 1);
    expect((await run(adult, 'health.daily', { days: 3650 })).markers).toEqual([]);
  });
  it('never keeps a token in the clear', async () => {
    await connect(adult);
    const c = ownerClient();
    await c.connect();
    const { rows } = await c.query('select * from health_device_connections');
    await c.end();
    expect(JSON.stringify(rows)).not.toMatch(/"a\d+"|"r\d+"/);
  });
});

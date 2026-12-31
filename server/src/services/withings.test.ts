import { afterEach, beforeAll, describe, expect, it } from 'vitest';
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
  myStatus,
  saveApp,
  setVisibility,
  settled,
  setWithingsFetch,
  setWithingsPause,
  syncNow,
  toReadings,
  type Group,
} from './withings.ts';

// Withings, against a stand-in that answers as the real one did: 200 to everything, and how it went in the body. Every
// figure is made up.
let owner: Ctx, adult: Ctx, teen: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
/** Straight at the tables, as an agent's own queries run. */
const asAgent = <T>(a: Ctx, fn: () => Promise<T>) =>
  withScope({ kind: 'member', householdId: a.householdId, memberId: a.memberId, agentScopes: a.agent!.scopes }, fn);
const DAY = 86_400_000,
  daysAgo = (n: number) => Math.floor((Date.now() - n * DAY) / 1000),
  dayOf = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

// ── The stand-in ──
type Kept = Group & { modified: number };
const fresh = () => ({
  tokens: 0,
  userId: '501' as string | number,
  pageSize: 100,
  /** What a refresh is answered with, in place of tokens. */
  refresh: null as { status: number; error?: string } | null,
  /** Whether a refresh gives a new refresh token too. */
  rotates: true,
  rejectToken: '',
  expiresIn: 10_800,
  /** What a read is answered with, in place of what there is. */
  answer: null as unknown,
  /** The last month comes back empty, and everything else doesn't. */
  monthEmpty: false,
  before: (async () => undefined) as (action: string) => Promise<unknown>,
  calls: [] as URLSearchParams[],
  refreshedWith: [] as string[],
});
const fake = { ...fresh(), groups: [] as Kept[] };
const reset = () => Object.assign(fake, fresh());
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
setWithingsPause(async () => undefined);
setWithingsFetch(async (input, init) => {
  const url = new URL(String(input)),
    q = new URLSearchParams(String(init?.body));
  fake.calls.push(q);
  await fake.before(q.get('action')!);
  if (url.pathname === '/v2/oauth2') {
    if (q.get('client_secret') !== 'secret')
      return json({ status: 503, body: {}, error: 'Invalid Params: invalid client id/secret' });
    if (q.get('grant_type') === 'refresh_token') {
      fake.refreshedWith.push(q.get('refresh_token')!);
      if (fake.refresh) return json({ body: {}, ...fake.refresh });
    } else if (q.get('code') !== 'code') return json({ status: 503, body: {}, error: 'Invalid Params: invalid code' });
    fake.tokens++;
    return json({
      status: 0,
      body: {
        userid: fake.userId,
        access_token: `withings-access-${fake.tokens}`,
        ...((fake.rotates || q.get('grant_type') !== 'refresh_token') && {
          refresh_token: `withings-refresh-${fake.tokens}`,
        }),
        scope: 'user.metrics',
        expires_in: fake.expiresIn,
        token_type: 'Bearer',
      },
    });
  }
  if (url.pathname !== '/measure') return json({ status: 503, body: {}, error: 'Invalid Params' });
  const bearer = String((init?.headers as Record<string, string> | undefined)?.['authorization']);
  if (!bearer.startsWith('Bearer withings-access-') || bearer === `Bearer ${fake.rejectToken}`)
    return json({ status: 401, body: {}, error: 'XRequestID: Not provided invalid_token' });
  if (fake.answer) return json(fake.answer);
  if (fake.monthEmpty && q.has('startdate')) return json({ status: 0, body: { measuregrps: [] } });
  const since = Number(q.get('lastupdate') ?? 0),
    [from, to] = [Number(q.get('startdate') ?? 0), Number(q.get('enddate') ?? 9e9)],
    all = fake.groups.filter((g) => g.modified >= since && g.date >= from && g.date <= to),
    at = Number(q.get('offset') ?? 0),
    more = at + fake.pageSize < all.length;
  return json({
    status: 0,
    body: {
      updatetime: daysAgo(0),
      timezone: 'America/New_York',
      measuregrps: all.slice(at, at + fake.pageSize),
      ...(more && { more: 1, offset: at + fake.pageSize }),
    },
  });
});

/** A weigh-in at noon-ish UTC, some days ago: a full one, or only a weight. */
function weighIn(id: number, ago: number, kg: number, more: Partial<Kept> = {}, full = true): Kept {
  const date = Math.floor(Date.parse(`${dayOf(daysAgo(ago))}T12:00:00Z`) / 1000);
  return {
    grpid: id,
    attrib: 0,
    category: 1,
    date,
    modified: date,
    model: 'Body Comp',
    timezone: 'America/New_York',
    measures: [
      { type: 1, value: Math.round(kg * 1000), unit: -3 },
      ...(full
        ? [
            { type: 6, value: 2050, unit: -2 },
            { type: 8, value: Math.round(kg * 20.5), unit: -2 },
            { type: 76, value: Math.round(kg * 75.5), unit: -2 },
            { type: 88, value: 31, unit: -1 },
            { type: 77, value: Math.round(kg * 57), unit: -2 },
            { type: 170, value: 34, unit: -1 },
            { type: 226, value: 1712, unit: 0 },
            { type: 227, value: 38, unit: 0 },
          ]
        : []),
    ],
    ...more,
  };
}
async function connect(ctx: Ctx): Promise<void> {
  const url = new URL(await authorizationUrl(ctx));
  await finishConnecting(ctx, 'code', url.searchParams.get('state')!);
  await settled();
}
async function read(ctx: Ctx): Promise<void> {
  await syncNow(ctx);
  await settled();
}
const connection = (memberId: string) =>
  system(() =>
    db().selectFrom('healthDeviceConnections').selectAll().where('memberId', '=', memberId).executeTakeFirst(),
  );
const expire = (memberId: string) =>
  system(() =>
    db()
      .updateTable('healthDeviceConnections')
      .set({ tokenExpiresAt: new Date(0) })
      .where('memberId', '=', memberId)
      .execute(),
  );
const weighIns = (ctx: Ctx, more = {}) => run(ctx, 'health.list_weigh_ins', more);
const markerOf = async (ctx: Ctx, key: string, more = {}) =>
  (await run(ctx, 'health.daily', { days: 36_500, ...more })).markers.find((m: { key: string }) => m.key === key);

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen] = [await addMember(owner, 'Ash', 'adult'), await addMember(owner, 'Tee', 'teen')];
  fake.groups = [
    weighIn(1, 400, 84, { model: 'Body Cardio' }),
    weighIn(2, 390, 83.5, { model: null }, false),
    weighIn(3, 100, 81),
    weighIn(4, 20, 80.5, {}, false),
    weighIn(5, 10, 80),
    // The scale couldn't tell whose this was.
    weighIn(6, 9, 55, { attrib: 1 }),
    // A target typed in, not a weigh-in.
    weighIn(7, 8, 70, { category: 2 }),
  ];
});
afterEach(() => {
  reset();
  forgetTries();
});

describe('reading a weigh-in', () => {
  it('works each value out from its power of ten', () => {
    const of = (value: number, unit: number, type = 1) =>
      toReadings({ grpid: 1, date: daysAgo(1), measures: [{ type, value, unit }] }, 'UTC')[0]?.value;
    expect(of(72_500, -3)).toBe(72.5);
    expect(of(725, -1)).toBe(72.5);
    expect(of(7, 1)).toBe(70);
    expect(of(1712, 0, 226)).toBe(1712);
  });
  it('goes on the day it was where the person was, or on the household’s', () => {
    const g = {
      grpid: 1,
      date: Date.parse('2026-03-02T03:00:00Z') / 1000,
      measures: [{ type: 1, value: 70, unit: 0 }],
    };
    expect(toReadings({ ...g, timezone: 'America/New_York' }, 'UTC')[0]!.measuredOn).toBe('2026-03-01');
    expect(toReadings({ ...g, timezone: 'Not/AZone' }, 'UTC')[0]!.measuredOn).toBe('2026-03-02');
    expect(toReadings(g, 'America/New_York')[0]!.measuredOn).toBe('2026-03-01');
  });
  it('leaves out what isn’t surely the person’s, and what makes no sense', () => {
    expect(toReadings(weighIn(1, 1, 70, { attrib: 1 }), 'UTC')).toEqual([]);
    expect(toReadings(weighIn(1, 1, 70, { attrib: '1' as never }), 'UTC')).toEqual([]);
    expect(toReadings(weighIn(1, 1, 70, { category: 2 }), 'UTC')).toEqual([]);
    expect(toReadings(weighIn(1, 1, 7000, {}, false), 'UTC')).toEqual([]);
    expect(toReadings(weighIn(1, 1, 0, {}, false), 'UTC')).toEqual([]);
    expect(toReadings({ ...weighIn(1, 1, 70), date: 'soon' as never }, 'UTC')).toEqual([]);
    expect(toReadings({ ...weighIn(1, 1, 70), grpid: {} as never }, 'UTC')).toEqual([]);
    expect(toReadings({ ...weighIn(1, 1, 70), measures: [null, { type: 1 }] as never }, 'UTC')).toEqual([]);
    // A measure this doesn't know, such as an electrodermal one, is passed over.
    expect(toReadings({ ...weighIn(1, 1, 70), measures: [{ type: 196, value: 60, unit: 0 }] }, 'UTC')).toEqual([]);
  });
});

describe('connecting', () => {
  it('needs the Owner’s app registration first, and never shows its secret', async () => {
    await expect(authorizationUrl(adult)).rejects.toMatchObject({ code: 'WITHINGS_NOT_SET_UP' });
    await saveApp(owner, { clientId: 'client-1', clientSecret: 'secret' });
    const status = await appStatus(owner.householdId);
    expect(status).toMatchObject({ configured: true, clientId: 'client-1' });
    expect(status.redirectUri).toMatch(/\/api\/withings\/callback$/);
    expect(JSON.stringify(status)).not.toContain('"secret"');
  });
  it('sends the person to Withings with a state that works once, for them', async () => {
    const url = new URL(await authorizationUrl(adult));
    expect(url.origin + url.pathname).toBe('https://account.withings.com/oauth2_user/authorize2');
    expect(url.searchParams.get('scope')).toBe('user.metrics');
    const state = url.searchParams.get('state')!;
    await expect(finishConnecting(teen, 'code', state)).rejects.toMatchObject({ code: 'WITHINGS_STATE' });
    await expect(finishConnecting(adult, 'code', state)).rejects.toMatchObject({ code: 'WITHINGS_STATE' });
    expect(fake.calls).toEqual([]);
  });
  it('is never an agent’s to do', async () => {
    await expect(authorizationUrl(await agentFor(adult))).rejects.toMatchObject({ status: 403 });
  });
  it('keeps nothing when Withings refuses the code', async () => {
    const url = new URL(await authorizationUrl(adult));
    await expect(finishConnecting(adult, 'late', url.searchParams.get('state')!)).rejects.toMatchObject({
      code: 'WITHINGS_REFUSED',
    });
    expect(await connection(adult.memberId)).toBeUndefined();
  });
  it('reads every weigh-in, a page at a time, private to the person, with the tokens sealed', async () => {
    fake.pageSize = 2;
    await connect(adult);
    const c = (await connection(adult.memberId))!;
    expect(c).toMatchObject({ status: 'active', visibility: 'only_me', externalUserId: '501', lastErrorCode: null });
    expect(c.backfilledAt).not.toBeNull();
    expect(c.accessTokenSealed + c.refreshTokenSealed).not.toContain('withings-');
    const reads = fake.calls.filter((q) => q.get('action') === 'getmeas');
    expect(reads.map((q) => q.get('offset'))).toEqual([null, '2', '4', '6']);
    expect(reads[0]!.get('lastupdate')).toBeNull();
    const list = await weighIns(adult);
    expect(list.map((w: { id: string }) => w.id)).toEqual(['5', '4', '3', '2', '1']);
    expect(list[0]).toMatchObject({ on: dayOf(daysAgo(10)), scale: 'Body Comp', change: -1.1 });
    expect(Object.fromEntries(list[0].measures.map((m: any) => [m.key, [m.value, m.unit]]))).toEqual({
      weight: [176.4, 'lb'],
      'body-fat-percent': [20.5, '%'],
      'fat-mass': [36.2, 'lb'],
      'muscle-mass': [133.2, 'lb'],
      'bone-mass': [6.8, 'lb'],
      'body-water': [100.5, 'lb'],
      'visceral-fat-index': [3.4, null],
      'basal-metabolic-rate': [1712, 'kcal'],
      'metabolic-age': [38, 'years'],
    });
    expect(list[1].measures).toHaveLength(1);
    expect(list.at(-1).change).toBeNull();
    // A page's last one is still compared with the one before it.
    expect((await weighIns(adult, { limit: 1, offset: 1 }))[0]).toMatchObject({ id: '4', change: -1.1 });
  });
  it('takes a user id sent as a number, and refuses the same account for a second person', async () => {
    fake.userId = 501;
    await expect(connect(owner)).rejects.toMatchObject({ code: 'WITHINGS_TAKEN' });
  });
  it('tells the Owner who is connected, without anything private', async () => {
    const { people } = await appStatus(owner.householdId);
    expect(people.map((p) => Object.keys(p))).toEqual([['name', 'status', 'lastSyncedAt']]);
  });
});

describe('who sees it', () => {
  it('is the person’s alone until they share it', async () => {
    expect(await weighIns(owner, { memberId: adult.memberId })).toEqual([]);
    expect(await markerOf(owner, 'weight', { memberId: adult.memberId })).toBeUndefined();
    await setVisibility(adult, 'person_and_adults');
    expect(await weighIns(owner, { memberId: adult.memberId })).toHaveLength(5);
    await setVisibility(adult, 'only_me');
    expect(await weighIns(owner, { memberId: adult.memberId })).toEqual([]);
    await expect(weighIns(teen, { memberId: adult.memberId })).rejects.toMatchObject({ status: 403 });
  });
  it('is never shown to an agent, whatever it asks', async () => {
    const agent = await agentFor(adult);
    await setVisibility(adult, 'everyone');
    await expect(weighIns(agent)).rejects.toMatchObject({ status: 403 });
    expect(await markerOf(agent, 'weight')).toBeUndefined();
    expect(await markerOf(agent, 'fat-mass')).toBeUndefined();
    const seen = await asAgent(agent, () =>
      db().selectFrom('healthReadings').select('id').where('memberId', '=', adult.memberId).execute(),
    );
    expect(seen).toEqual([]);
    await setVisibility(adult, 'only_me');
    expect((await markerOf(adult, 'weight')).days).toHaveLength(5);
  });
  it('is never an agent’s to add, change or delete', async () => {
    const agent = await agentFor(adult),
      { id } = await markerOf(adult, 'weight');
    await expect(
      asAgent(agent, () =>
        db()
          .insertInto('healthReadings')
          .values({
            memberId: adult.memberId,
            biomarkerId: id,
            measuredOn: '2026-01-01',
            value: '1',
            source: 'withings',
            externalId: 'x',
          })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    const gone = await asAgent(agent, () =>
      db().deleteFrom('healthReadings').where('memberId', '=', adult.memberId).executeTakeFirst(),
    );
    expect(Number(gone.numDeletedRows)).toBe(0);
    await expect(run(agent, 'health.delete_device_data', { source: 'withings' })).rejects.toMatchObject({
      status: 403,
    });
    expect(await weighIns(adult)).toHaveLength(5);
  });
});

describe('beside other sources', () => {
  it('counts the scale’s weight over the one typed into Whoop, and marks where the scale changed', async () => {
    const { id } = await markerOf(adult, 'weight');
    const on = [dayOf(daysAgo(10)), dayOf(daysAgo(5))];
    await system(() =>
      db()
        .insertInto('healthReadings')
        .values(
          on.map((day) => ({
            memberId: adult.memberId,
            biomarkerId: id,
            measuredOn: day,
            measuredAt: new Date(`${day}T15:00:00Z`),
            value: '200',
            unit: 'lb',
            source: 'whoop',
            externalId: `body:${day}`,
            visibility: 'only_me' as const,
          })),
        )
        .execute(),
    );
    const w = await markerOf(adult, 'weight');
    expect(w.days.find((d: { on: string }) => d.on === on[0]).value).toBe(176.4);
    // A day without a weigh-in has none: Whoop only repeats what was typed in there.
    expect(w.days.some((d: { value: number }) => d.value === 200)).toBe(false);
    expect(w.takeovers).toEqual([{ name: 'Body Comp', on: dayOf(daysAgo(100)) }]);
    expect((await markerOf(adult, 'fat-mass')).takeovers).toHaveLength(1);
    // The agent has what Whoop brought in, and only that.
    expect((await markerOf(await agentFor(adult), 'weight')).days.map((d: { value: number }) => d.value)).toEqual([
      200, 200,
    ]);
    await run(adult, 'health.delete_device_data', { source: 'whoop' });
    expect((await markerOf(adult, 'weight')).days).toHaveLength(5);
  });
  it('gives only one kind of marker where asked', async () => {
    const { markers, notMeasured } = await run(adult, 'health.daily', { days: 90, tab: 'body' });
    expect(new Set(markers.map((m: { category: string }) => m.category))).toEqual(new Set(['body_composition']));
    expect(notMeasured).toEqual([]);
  });
});

describe('the reads after the first', () => {
  it('asks for what changed and for the last month, and takes in edits and deletions', async () => {
    fake.groups = [
      ...fake.groups.filter((g) => g.grpid !== 4),
      weighIn(8, 1, 79.5, { attrib: 8 }),
      // Edited today, a year after it was made: the fat was taken out of it.
      weighIn(1, 400, 84.5, { model: 'Body Cardio', modified: daysAgo(0) }, false),
    ].filter((g, i, all) => all.findLastIndex((x) => x.grpid === g.grpid) === i);
    await read(adult);
    const reads = fake.calls.filter((q) => q.get('action') === 'getmeas');
    expect(reads).toHaveLength(2);
    // Half a day more than the month that is looked over.
    expect(Date.now() / 1000 - Number(reads[1]!.get('startdate'))).toBeGreaterThan(30.4 * 86_400);
    const status = await myStatus(adult);
    expect(status.changedAt!.getTime()).toBeGreaterThan(status.lastSyncedAt!.getTime());
    expect(reads[0]!.get('lastupdate')).not.toBeNull();
    expect(reads[1]!.get('startdate')).not.toBeNull();
    const list = await weighIns(adult);
    expect(list.map((w: { id: string }) => w.id)).toEqual(['8', '5', '3', '2', '1']);
    expect(list.at(-1).measures).toEqual([{ key: 'weight', value: 186.3, unit: 'lb' }]);
  });
  it('changes nothing when the same is read twice', async () => {
    const before = await weighIns(adult);
    await read(adult);
    expect(await weighIns(adult)).toEqual(before);
  });
  it('drops a weigh-in moved to someone else', async () => {
    const g = fake.groups.find((x) => x.grpid === 3)!;
    Object.assign(g, { attrib: 1, modified: daysAgo(0) });
    await read(adult);
    expect((await weighIns(adult)).map((w: { id: string }) => w.id)).toEqual(['8', '5', '2', '1']);
  });
  it('takes an answer it doesn’t know as a failure, not as nothing there', async () => {
    const before = await weighIns(adult);
    for (const answer of [
      { status: 0, body: {} },
      { status: 0, body: { measuregrps: null } },
      { status: 0 },
      { status: 601, body: {}, error: 'Too Many Requests' },
      { status: 2556, body: {} },
      { nothing: true },
      // Entries that aren't weigh-ins, whose place in the list may be that of ones that are still there.
      { status: 0, body: { measuregrps: [null, 5, 'x'] } },
      { status: 0, body: { measuregrps: [{ date: daysAgo(1), measures: [] }] } },
      // The same page over and over.
      { status: 0, body: { measuregrps: [], more: 1, offset: 5 } },
    ]) {
      fake.answer = answer;
      await read(adult);
      expect(await connection(adult.memberId), JSON.stringify(answer)).toMatchObject({
        status: 'active',
        lastErrorCode: 'WITHINGS_UNAVAILABLE',
      });
    }
    fake.answer = null;
    expect(await weighIns(adult)).toEqual(before);
  });
  it('leaves a weigh-in as it was when it comes in a shape it doesn’t know', async () => {
    const before = await weighIns(adult),
      at = fake.groups.findIndex((g) => g.grpid === 8),
      kept = fake.groups[at]!;
    for (const odd of [
      { measures: null },
      { measures: undefined },
      { measures: [{ type: 1, value: '79500', unit: -3 }] },
      { date: String(kept.date) },
      { category: '1' },
      { attrib: '1' },
      { measures: [] },
      { measures: [{ type: 1, value: 80_000, unit: 0 }] },
    ]) {
      fake.groups[at] = { ...kept, ...(odd as object) };
      await read(adult);
      expect(await weighIns(adult), JSON.stringify(odd)).toEqual(before);
    }
    fake.groups[at] = kept;
  });
  it('trusts an empty last month only where Withings still lists what is older', async () => {
    const before = await weighIns(adult),
      kept = fake.groups,
      ids = async () => (await weighIns(adult)).map((w: { id: string }) => w.id);
    fake.answer = { status: 0, body: { measuregrps: [] } };
    await read(adult);
    expect(await weighIns(adult)).toEqual(before);
    fake.answer = null;
    fake.groups = kept.filter((g) => dayOf(g.date) < dayOf(daysAgo(60)));
    await read(adult);
    expect(await ids()).toEqual(['2', '1']);
    fake.groups = kept.map((g) => ({ ...g, modified: daysAgo(0) }));
    await read(adult);
    expect(await weighIns(adult)).toEqual(before);
    // Listed among all of them, and not when asked for the last month: the empty answer was wrong.
    fake.groups = kept;
    fake.monthEmpty = true;
    await read(adult);
    fake.monthEmpty = false;
    expect(await weighIns(adult)).toEqual(before);
    fake.groups = kept;
  });
  it('keeps one whose scale had its clock days ahead, and says when each was where it was', async () => {
    fake.groups.push(weighIn(10, -5, 79, { modified: daysAgo(0), timezone: 'Asia/Tokyo' }));
    await read(adult);
    Object.assign(fake.groups.at(-1)!, { modified: daysAgo(3) });
    await read(adult);
    expect((await weighIns(adult))[0]).toMatchObject({ id: '10', timeZone: 'Asia/Tokyo' });
    fake.groups.pop();
    await system(() => db().deleteFrom('healthReadings').where('externalId', '=', '10').execute());
  });
  it('writes with the visibility the person has chosen by then', async () => {
    fake.before = async (action) => {
      if (action === 'getmeas') await setVisibility(adult, 'person_and_adults');
    };
    fake.groups.push(weighIn(9, 0.5, 79));
    await read(adult);
    expect(await weighIns(owner, { memberId: adult.memberId })).toHaveLength(5);
    fake.before = async () => undefined;
    await setVisibility(adult, 'only_me');
  });
});

describe('access', () => {
  it('renews an old token, keeping the refresh token where Withings gives no new one', async () => {
    fake.rotates = false;
    await expire(adult.memberId);
    await read(adult);
    await expire(adult.memberId);
    await read(adult);
    expect(fake.refreshedWith).toHaveLength(2);
    expect(fake.refreshedWith[1]).toBe(fake.refreshedWith[0]);
    fake.rotates = true;
    await expire(adult.memberId);
    await read(adult);
    await expire(adult.memberId);
    await read(adult);
    expect(fake.refreshedWith[3]).not.toBe(fake.refreshedWith[2]);
  });
  it('renews once when Withings stops taking a token before its time', async () => {
    fake.tokens = 100;
    await expire(adult.memberId);
    await read(adult);
    fake.rejectToken = 'withings-access-101';
    fake.calls = [];
    await read(adult);
    expect(await connection(adult.memberId)).toMatchObject({ status: 'active', lastErrorCode: null });
    expect(fake.calls.filter((q) => q.get('action') === 'requesttoken')).toHaveLength(1);
  });
  it('keeps the connection when a renewal fails for a reason that isn’t a refusal', async () => {
    for (const refresh of [{ status: 601 }, { status: 522 }, { status: 503, error: 'Service unavailable' }]) {
      fake.refresh = refresh;
      await expire(adult.memberId);
      await read(adult);
      expect(await connection(adult.memberId), JSON.stringify(refresh)).toMatchObject({
        status: 'active',
        lastErrorCode: 'WITHINGS_UNAVAILABLE',
      });
    }
  });
  it('keeps the connection when the saved client secret is wrong, which is the Owner’s to mend', async () => {
    await saveApp(owner, { clientId: 'client-1', clientSecret: 'mistyped' });
    await expire(adult.memberId);
    await read(adult);
    expect(await connection(adult.memberId)).toMatchObject({
      status: 'active',
      lastErrorCode: 'WITHINGS_APP_REFUSED',
    });
    await saveApp(owner, { clientId: 'client-1', clientSecret: 'secret' });
    await read(adult);
    expect(await connection(adult.memberId)).toMatchObject({ status: 'active', lastErrorCode: null });
  });
  it('asks the person to connect again when Withings ends the access, and goes on from there', async () => {
    fake.refresh = { status: 503, error: 'Invalid Params: invalid refresh_token' };
    await expire(adult.memberId);
    await read(adult);
    expect(await connection(adult.memberId)).toMatchObject({
      status: 'needs_reconnect',
      lastErrorCode: 'WITHINGS_RECONNECT',
    });
    await expect(syncNow(adult)).rejects.toMatchObject({ code: 'WITHINGS_RECONNECT' });
    const notices = await run(adult, 'notifications.list');
    expect(JSON.stringify(notices)).toContain('Connect Withings again');
    fake.refresh = null;
    await connect(adult);
    expect(await myStatus(adult)).toMatchObject({ connected: true, status: 'active', backfilled: true });
    expect(await weighIns(adult)).toHaveLength(5);
  });
});

describe('ending it', () => {
  it('lets the person delete what it brought in', async () => {
    const other = await run(owner, 'health.delete_device_data', { source: 'withings' });
    expect(other.readings).toBe(0);
    const { readings } = await run(adult, 'health.delete_device_data', { source: 'withings' });
    expect(readings).toBeGreaterThan(5);
    expect(await weighIns(adult)).toEqual([]);
    expect(await myStatus(adult)).toMatchObject({ connected: true, leftBehind: false });
  });
  it('disconnects, keeps what was read, and starts private again with another account', async () => {
    await disconnect(adult);
    await connect(adult);
    await setVisibility(adult, 'person_and_adults');
    await disconnect(adult);
    expect(await myStatus(adult)).toMatchObject({ connected: false, leftBehind: true });
    expect(await weighIns(adult)).toHaveLength(5);
    // Another account leaves all of the account before it.
    fake.groups = [weighIn(20, 3, 79)];
    fake.userId = '777';
    await connect(adult);
    expect((await weighIns(adult)).map((w: { id: string }) => w.id)).toEqual(['9', '8', '20', '5', '2', '1']);
    expect(await weighIns(owner, { memberId: adult.memberId })).toEqual([]);
    // Nor do the reads after it take those away, though this account never lists them. Its own it does.
    fake.groups = [weighIn(21, 2, 79)];
    await read(adult);
    expect((await weighIns(adult)).map((w: { id: string }) => w.id)).toEqual(['9', '8', '21', '5', '2', '1']);
  });
  it('keeps both accounts’ weigh-ins, whichever goes back further, and when the person returns to the first', async () => {
    const ids = async () => (await weighIns(adult)).map((w: { id: string }) => w.id);
    fake.groups = [weighIn(30, 5, 79), weighIn(31, 900, 88)];
    fake.userId = '778';
    await connect(adult);
    expect(await ids()).toEqual(['9', '8', '21', '30', '5', '2', '1', '31']);
    // Back to the first account, which has three of its own no more.
    fake.groups = [weighIn(5, 10, 80), weighIn(1, 400, 84.5, {}, false)];
    fake.userId = '501';
    await connect(adult);
    expect(await ids()).toEqual(['21', '30', '5', '1', '31']);
  });
  it('on connecting again, drops the oldest deleted there, but nothing when Withings lists nothing', async () => {
    const ids = async () => (await weighIns(adult)).map((w: { id: string }) => w.id);
    await disconnect(adult);
    fake.answer = { status: 0, body: { measuregrps: [] } };
    await connect(adult);
    expect(await ids()).toEqual(['21', '30', '5', '1', '31']);
    await disconnect(adult);
    fake.answer = null;
    fake.groups = [weighIn(5, 10, 80), weighIn(30, 5, 79)];
    await connect(adult);
    // The oldest of this account goes, and the one that is this account's now goes when it does.
    expect(await ids()).toEqual(['21', '30', '5', '31']);
    fake.groups = [weighIn(5, 10, 80)];
    await read(adult);
    expect(await ids()).toEqual(['21', '5', '31']);
  });
  it('shows every reading in the marker’s unit, after the household changes it', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'weight' })).biomarker;
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'kg' });
    const w = await markerOf(adult, 'weight');
    expect(w.unit).toBe('kg');
    expect(w.days.every((d: { value: number }) => d.value > 60 && d.value < 100)).toBe(true);
    expect(
      (await weighIns(adult)).every(
        (x: { measures: { key: string; unit: string }[] }) => x.measures.find((m) => m.key === 'weight')!.unit === 'kg',
      ),
    ).toBe(true);
  });
  it('shows them again when the household goes back to the first unit', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'basal-metabolic-rate' })).biomarker,
      set = (canonicalUnit: string | null) => run(owner, 'health.save_biomarker', { id, canonicalUnit }),
      values = async () => (await markerOf(adult, 'basal-metabolic-rate')).days.map((d: { value: number }) => d.value);
    await set('kJ');
    fake.userId = '501';
    fake.groups = [weighIn(5, 10, 80), weighIn(40, 4, 80)];
    await read(adult);
    expect((await values()).every((v: number) => v > 7000)).toBe(true);
    const days = (await values()).length;
    await set('kcal');
    expect(await values()).toHaveLength(days);
    expect((await values()).every((v: number) => v > 1500 && v < 2000)).toBe(true);
    // Without a unit, all of it is in the newest reading's.
    await set(null);
    expect((await values()).every((v: number) => v > 1500 && v < 2000)).toBe(true);
    await set('kcal');
  });
  it('keeps the real unit of what comes in while the marker’s is cleared', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'weight' })).biomarker,
      set = (canonicalUnit: string) => run(owner, 'health.save_biomarker', { id, canonicalUnit });
    // What the form sends, and what one cleared before now still says.
    for (const blank of [
      () => set(''),
      () =>
        system(() => db().updateTable('healthBiomarkers').set({ canonicalUnit: '' }).where('id', '=', id).execute()),
    ]) {
      await blank();
      fake.groups.push(weighIn(42, 0.5, 80));
      await read(adult);
      expect(await markerOf(adult, 'weight')).toMatchObject({ unit: 'lb', latest: { value: 176.4 } });
      expect((await weighIns(adult))[0].measures).toContainEqual({ key: 'weight', value: 176.4, unit: 'lb' });
      await set('kg');
      expect((await markerOf(adult, 'weight')).latest.value).toBeCloseTo(80, 1);
      fake.groups.pop();
      await system(() => db().deleteFrom('healthReadings').where('externalId', '=', '42').execute());
    }
  });
  it('says so when the marker is in a unit it can’t be turned into, and keeps what comes in', async () => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'weight' })).biomarker,
      set = (canonicalUnit: string) => run(owner, 'health.save_biomarker', { id, canonicalUnit });
    await set('furlongs');
    fake.groups.push(weighIn(41, 1, 78));
    await read(adult);
    expect(await markerOf(adult, 'weight')).toBeUndefined();
    const { otherUnit, notMeasured } = await run(adult, 'health.daily', { tab: 'body' });
    expect(otherUnit).toEqual([expect.objectContaining({ key: 'weight', unit: 'furlongs', measuredIn: 'kg' })]);
    expect(notMeasured.map((m: { key: string }) => m.key)).not.toContain('weight');
    // An agent isn't told that there is anything to show.
    expect((await run(await agentFor(adult), 'health.daily', { tab: 'body' })).otherUnit).toEqual([]);
    await set('lbs');
    expect((await markerOf(adult, 'weight')).unit).toBe('lbs');
    expect((await weighIns(adult)).find((w: { id: string }) => w.id === '41').measures).toContainEqual({
      key: 'weight',
      value: 172,
      unit: 'lbs',
    });
  });
  it('makes every mass in the unit the household weighs in, and knows a marker added by hand by its name', async () => {
    const biomarker = async (key: string) => (await run(owner, 'health.get_biomarker', { key })).biomarker,
      { id } = await biomarker('weight'),
      made: string[] = [];
    await run(owner, 'health.save_biomarker', { id, canonicalUnit: 'kg' });
    for (const key of ['bone-mass', 'metabolic-age']) made.push((await biomarker(key)).id);
    // As if they had never been read: the household has a "metabolic age" of its own, and no bone mass.
    await system(() =>
      db().updateTable('healthBiomarkers').set({ deletedAt: new Date() }).where('id', '=', made[0]!).execute(),
    );
    await system(() =>
      db().updateTable('healthBiomarkers').set({ key: 'my-age' }).where('id', '=', made[1]!).execute(),
    );
    await read(adult);
    expect((await biomarker('bone-mass')).canonicalUnit).toBe('kg');
    const latest = (await weighIns(adult)).find((w: { id: string }) => w.id === '40').measures;
    expect(latest).toContainEqual({ key: 'metabolic-age', value: 38, unit: 'years' });
    expect(latest.filter((m: { key: string }) => m.key === 'bone-mass').map((m: { unit: string }) => m.unit)).toEqual([
      'kg',
    ]);
  });
  it.each(['vital_sign', 'other'])('moves a marker added as %s to the Body tab', async (domain) => {
    const { id } = (await run(owner, 'health.get_biomarker', { key: 'weight' })).biomarker;
    await run(owner, 'health.save_biomarker', { id, domain });
    const keys = async () =>
      (await run(adult, 'health.daily', { tab: 'body' })).markers.map((m: { key: string }) => m.key);
    expect(await keys()).not.toContain('weight');
    await read(adult);
    expect(await keys()).toContain('weight');
  });
  it('never keeps a token in the clear', async () => {
    const o = ownerClient();
    await o.connect();
    try {
      const { rows } = await o.query(
        `select (select string_agg(c::text, '') from health_device_connections c) || (select string_agg(s::text, '') from system_settings s where key = 'withings_app') as all`,
      );
      expect(rows[0].all).not.toMatch(/withings-(access|refresh)|"secret"/);
    } finally {
      await o.end();
    }
  });
});

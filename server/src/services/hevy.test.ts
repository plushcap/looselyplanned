import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registry } from '../actions/registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, today, withScope } from '../db/db.ts';
import { addMember, agentFor, freshHousehold } from '../test/helpers.ts';
import {
  connect,
  disconnect,
  forgetTries,
  myStatus,
  setHevyFetch,
  setHevyPause,
  setSchedule,
  setVisibility,
  settled,
  syncDue,
  syncNow,
  toWorkout,
  type HevyEvent,
  type HevyTemplate,
  type HevyWorkout,
} from './hevy.ts';

// Hevy, against a stand-in: connecting with a key, the first full read, what changed after it, and one session put
// together from what Hevy and Whoop each recorded of it.
let owner: Ctx, adult: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
const KEY = 'made-up-key-for-tests';

const fake = {
  workouts: [] as HevyWorkout[],
  events: [] as HevyEvent[],
  templates: [] as HevyTemplate[],
  userId: 'hevy-user-1',
  unit: 'lbs',
  key: KEY,
  status: 0,
  /** An answer in place of the usual one, by path. */
  instead: new Map<string, unknown>(),
  before: (async () => undefined) as (path: string) => Promise<unknown>,
  calls: [] as string[],
  since: [] as (string | null)[],
  wrong: [] as string[],
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
setHevyPause(async () => undefined);
setHevyFetch(async (input, init) => {
  const url = new URL(String(input)),
    path = url.pathname.replace('/v1', '');
  // Only ever read, and nowhere else.
  if (url.origin !== 'https://api.hevyapp.com' || (init?.method ?? 'GET') !== 'GET') fake.wrong.push(String(input));
  fake.calls.push(path);
  await fake.before(path);
  if (fake.status) return json({}, fake.status);
  if (new Headers(init?.headers).get('api-key') !== fake.key) return json({ error: 'InvalidApiKey' }, 401);
  if (fake.instead.has(path)) return json(fake.instead.get(path));
  const page = Number(url.searchParams.get('page')),
    size = Number(url.searchParams.get('pageSize'));
  const paged = (name: string, all: unknown[]) =>
    json({ page, page_count: Math.ceil(all.length / size), [name]: all.slice((page - 1) * size, page * size) });
  switch (path) {
    case '/user/info':
      return json({ data: { id: fake.userId, name: 'x', weight_unit: fake.unit } });
    case '/workouts':
      if (size > 10) return json({}, 400);
      return paged('workouts', fake.workouts);
    case '/workouts/count':
      return json({ workout_count: fake.workouts.length });
    case '/workouts/events':
      fake.since.push(url.searchParams.get('since'));
      return paged('events', fake.events);
    case '/exercise_templates':
      return paged('exercise_templates', fake.templates);
  }
  return json({}, 404);
});

const kg = (lb: number) => lb / 2.2046226218;
type Sets = [lb: number | null, reps: number, kind?: string][];
const workout = (id: string, start: string, exercises: Record<string, Sets>, more: Partial<HevyWorkout> = {}) => ({
  id,
  title: 'Push day',
  description: '',
  start_time: start,
  end_time: new Date(Date.parse(start) + 3_600_000).toISOString(),
  exercises: Object.entries(exercises).map(([t, sets]) => ({
    title: `${t} in the workout`,
    notes: null,
    exercise_template_id: t,
    superset_id: null,
    sets: sets.map(([lb, reps, type = 'normal']) => ({ type, weight_kg: lb === null ? null : kg(lb), reps })),
  })),
  ...more,
});
const connection = (ctx: Ctx) =>
  system(() =>
    db()
      .selectFrom('healthDeviceConnections')
      .selectAll()
      .where('memberId', '=', ctx.memberId)
      .where('provider', '=', 'hevy')
      .executeTakeFirst(),
  );
const whoop = (ctx: Ctx, externalId: string, from: string, to: string, on: string) =>
  system(() =>
    db()
      .insertInto('healthWorkouts')
      .values({
        memberId: ctx.memberId,
        source: 'whoop',
        externalId,
        sport: 'functional fitness',
        measuredOn: on,
        startedAt: new Date(from),
        endedAt: new Date(to),
        strain: '9.4',
        averageHeartRate: 118,
        maxHeartRate: 161,
        energyKcal: '310',
        zoneSeconds: [60, 1200, 900, 300, 60, 0],
        visibility: 'only_me',
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
/** Reads again now, as Sync now does. */
const sync = async (ctx: Ctx) => {
  await syncNow(ctx);
  await settled();
};
const list = async (ctx: Ctx, input = {}) => (await run(ctx, 'health.list_workouts', input)).workouts;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await addMember(owner, 'Ash', 'adult');
  fake.templates = [
    {
      id: 'BENCH',
      title: 'Bench Press (Barbell)',
      type: 'weight_reps',
      primary_muscle_group: 'chest',
      secondary_muscle_groups: ['triceps', 'shoulders'],
      equipment: 'barbell',
    },
    { id: 'PULLUP', title: 'Pull Up', type: 'bodyweight_reps', primary_muscle_group: 'lats' },
    ...Array.from({ length: 120 }, (_, n) => ({ id: `T${n}`, title: `Other ${n}`, type: 'duration' })),
  ];
  fake.workouts = [
    workout('w3', '2026-12-08T12:00:00Z', {
      BENCH: [
        [45, 10, 'warmup'],
        [130, 8],
        [135, 8],
      ],
      PULLUP: [[null, 9]],
    }),
    workout('w2', '2026-12-04T12:00:00Z', {
      BENCH: [
        [135, 5],
        [125, 8],
      ],
    }),
    // Eleven more, so there is a second page, the earliest just past midnight in London and the day before in New York.
    ...Array.from({ length: 10 }, (_, n) => workout(`old${n}`, `2026-11-${20 - n}T12:00:00Z`, { T7: [] })),
    workout('w1', '2026-11-02T03:00:00Z', { BENCH: [[125, 8]], PULLUP: [[null, 7]] }),
  ];
});
beforeEach(() => {
  Object.assign(fake, { calls: [], since: [], status: 0, key: KEY, before: async () => undefined });
  fake.instead.clear();
});
afterEach(async () => {
  await settled();
  forgetTries();
  if (fake.wrong.length) throw new Error(`Asked for ${fake.wrong.join(', ')}`);
});

describe('connecting', () => {
  it('refuses a key Hevy refuses, and keeps nothing of it', async () => {
    await expect(connect(adult, 'not-the-key')).rejects.toMatchObject({ code: 'HEVY_REFUSED', status: 400 });
    expect(await connection(adult)).toBeUndefined();
  });
  it('says Hevy is down rather than blame the key', async () => {
    fake.status = 500;
    await expect(connect(adult, KEY)).rejects.toMatchObject({ code: 'HEVY_UNAVAILABLE' });
  });
  it('is never an agent’s to do', async () => {
    await expect(connect(await agentFor(adult), KEY)).rejects.toMatchObject({ status: 403 });
  });
  it('seals the key, reads everything, and says so', async () => {
    await connect(adult, KEY);
    expect(await myStatus(adult)).toMatchObject({ connected: true, syncing: true, backfilled: false });
    await settled();
    const c = (await connection(adult))!;
    expect(c.accessTokenSealed).not.toContain(KEY);
    expect(await myStatus(adult)).toMatchObject({
      status: 'active',
      syncing: false,
      backfilled: true,
      visibility: 'only_me',
      lastErrorCode: null,
      schedule: { everyMinutes: 60, times: [] },
    });
    expect(JSON.stringify(await myStatus(adult))).not.toContain('ealed');
    expect(await list(adult)).toHaveLength(13);
  });
  it('won’t feed two people from one account', async () => {
    await expect(connect(owner, KEY)).rejects.toMatchObject({ code: 'HEVY_TAKEN' });
  });
});

describe('what the tab shows', () => {
  it('has the sets in pounds as typed, on the household’s day', async () => {
    const all = await list(adult);
    expect(all[0]).toMatchObject({
      name: 'Push day',
      on: '2026-12-08',
      kind: 'lifting',
      minutes: 60,
      sources: ['hevy'],
      setCount: 4,
      lifted: 130 * 8 + 135 * 8,
      bests: 2,
      strain: null,
    });
    // Three in the morning in London was the night before at home.
    expect(all.at(-1).on).toBe('2026-11-01');
    const one = await run(adult, 'health.get_workout', { id: all[0].id });
    expect(one.unit).toBe('lb');
    expect(one.exercises[0]).toMatchObject({
      name: 'Bench Press (Barbell)',
      muscle: 'chest',
      // 125 × 8 the time before says more than 135 × 5. The warm-up never counts.
      best: 2,
      lastTime: { on: '2026-12-04', set: { weight: 125, reps: 8 } },
    });
    expect(one.exercises[0].sets[1]).toMatchObject({ weight: 130, reps: 8, kind: 'normal' });
    expect(one.exercises[1]).toMatchObject({ name: 'Pull Up', best: 0, lifted: 0 });
  });
  it('calls a first time no personal best', async () => {
    expect((await list(adult)).at(-1).bests).toBe(0);
  });
  it('follows one exercise', async () => {
    const { exercises } = await run(adult, 'health.list_exercises');
    // Only what was done, not everything Hevy has.
    expect(exercises.map((e: { name: string }) => e.name)).toEqual(['Bench Press (Barbell)', 'Other 7', 'Pull Up']);
    const bench = await run(adult, 'health.get_exercise', { id: exercises[0].id });
    expect(bench.best).toMatchObject({ on: '2026-12-08', set: { weight: 135, reps: 8 } });
    expect(bench.times.map((t: { oneRepMax: number }) => t.oneRepMax)).toEqual([171, 158.3, 158.3]);
    expect(bench.times.map((t: { on: string }) => t.on)).toEqual(['2026-12-08', '2026-12-04', '2026-11-01']);
  });
  it('adds up the weeks', async () => {
    const now = await system(today),
      t = await run(adult, 'health.workout_trends', { weeks: 104 });
    expect(t.weeks).toHaveLength(104);
    expect(new Date(t.weeks[0].on).getUTCDay()).toBe(1);
    expect(t.weeks.at(-1).on <= now).toBe(true);
    expect(t.bests[0]).toMatchObject({ on: '2026-12-08' });
  });
  it('filters by kind, a page at a time', async () => {
    expect(await list(adult, { kind: 'lifting' })).toHaveLength(3);
    expect(await list(adult, { kind: 'cardio', limit: 4, offset: 8 })).toHaveLength(2);
  });
});

describe('who sees it', () => {
  it('is the person’s alone until they share it, every part of it', async () => {
    const [w] = await list(adult),
      { exercises } = await run(adult, 'health.list_exercises'),
      as = { memberId: adult.memberId };
    const hidden = async () => {
      expect(await list(owner, as)).toEqual([]);
      expect((await run(owner, 'health.list_exercises', as)).exercises).toEqual([]);
      await expect(run(owner, 'health.get_workout', { ...as, id: w.id })).rejects.toMatchObject({ status: 404 });
      await expect(run(owner, 'health.get_exercise', { ...as, id: exercises[0].id })).rejects.toMatchObject({
        status: 404,
      });
      const rows = await withScope(
        { kind: 'member', householdId: owner.householdId, memberId: owner.memberId },
        async () => [
          ...(await db().selectFrom('healthWorkoutExercises').select('id').execute()),
          ...(await db().selectFrom('healthExercises').select('id').execute()),
        ],
      );
      expect(rows).toEqual([]);
    };
    await hidden();
    await setVisibility(adult, 'person_and_adults');
    expect((await run(owner, 'health.get_workout', { ...as, id: w.id })).exercises).toHaveLength(2);
    await setVisibility(adult, 'only_me');
    await hidden();
  });
  it('is open to the person’s own agent, without the key', async () => {
    const agent = await agentFor(adult);
    expect(await list(agent)).toHaveLength(13);
    await expect(run(agent, 'health.list_workouts', { memberId: owner.memberId })).rejects.toMatchObject({
      status: 403,
    });
  });
});

describe('later reads', () => {
  it('asks only for what changed, from a day before the last one', async () => {
    const last = (await connection(adult))!.lastSyncedAt!;
    fake.events = [
      { type: 'updated', workout: workout('w2', '2026-12-04T12:00:00Z', { PULLUP: [[null, 11]] }, { title: 'Fixed' }) },
      { type: 'deleted', id: 'old3' },
      // An older word on the same workout loses to the newer one above it.
      { type: 'updated', workout: workout('old3', '2026-11-17T12:00:00Z', {}) },
    ];
    await sync(adult);
    expect(fake.since).toEqual([new Date(last.getTime() - 86_400_000).toISOString()]);
    expect(fake.calls).not.toContain('/workouts');
    // Nothing new was done, so the names aren't read again.
    expect(fake.calls).not.toContain('/exercise_templates');
    const all = await list(adult);
    expect(all).toHaveLength(12);
    const fixed = all.find((w: { on: string }) => w.on === '2026-12-04');
    expect(fixed).toMatchObject({ name: 'Fixed', setCount: 1 });
    // What came after it is judged by it now: 9 pull-ups are no best after 11.
    expect(all[0].bests).toBe(1);
  });
  it('changes nothing when the same is read twice', async () => {
    const before = await list(adult);
    await sync(adult);
    expect(await list(adult)).toEqual(before);
  });
  it('waits for the schedule, and reads when it says so', async () => {
    await syncDue(owner.householdId);
    expect(fake.calls).toEqual([]);
    await setSchedule(adult, { everyMinutes: 30, times: [] });
    await system(() =>
      db()
        .updateTable('healthDeviceConnections')
        .set({ lastSyncedAt: new Date(Date.now() - 31 * 60_000) })
        .where('provider', '=', 'hevy')
        .execute(),
    );
    await syncDue(owner.householdId);
    expect(fake.calls).toContain('/workouts/events');
  });
  it('takes an answer it doesn’t know as a failure, not as nothing there', async () => {
    fake.instead.set('/workouts/events', { message: 'moved' });
    await sync(adult);
    expect((await myStatus(adult)).lastErrorCode).toBe('HEVY_UNAVAILABLE');
    expect(await list(adult)).toHaveLength(12);
  });
  it('leaves out a workout with no usable time and keeps the rest', async () => {
    fake.events = [
      { type: 'updated', workout: workout('bad', '2026-12-09T12:00:00Z', {}, { start_time: 'soon' }) },
      {
        type: 'updated',
        workout: workout('good', '2026-12-09T12:00:00Z', { NEW: [[null, 5]] }, { title: ' \u0000 ' }),
      },
    ];
    await sync(adult);
    const all = await list(adult);
    expect(all).toHaveLength(13);
    expect(all[0].name).toBe('Workout');
    // An exercise Hevy doesn't list has the name the workout gives it.
    const one = await run(adult, 'health.get_workout', { id: all[0].id });
    expect(one.exercises[0].name).toBe('NEW in the workout');
  });
  it('shows kilograms once the person lifts in them, for everything', async () => {
    fake.unit = 'kg';
    await sync(adult);
    expect((await run(adult, 'health.list_workouts')).unit).toBe('kg');
    fake.unit = 'lbs';
    await sync(adult);
    expect((await run(adult, 'health.list_workouts')).unit).toBe('lb');
  });
  it('asks for the key again when Hevy stops taking it, once', async () => {
    fake.key = 'another';
    await sync(adult);
    expect(await myStatus(adult)).toMatchObject({ status: 'needs_reconnect', lastErrorCode: 'HEVY_RECONNECT' });
    const told = await system(() =>
      db().selectFrom('notifications').select(['title', 'link']).where('memberId', '=', adult.memberId).execute(),
    );
    expect(told).toEqual([{ title: 'Connect Hevy again', link: '/wellness/workouts' }]);
    await expect(syncNow(adult)).rejects.toMatchObject({ code: 'HEVY_RECONNECT' });
    const { id } = (await connection(adult))!;
    await connect(adult, 'another');
    await settled();
    // The same connection, with its schedule.
    expect((await connection(adult))!.id).toBe(id);
    expect(await myStatus(adult)).toMatchObject({ status: 'active', schedule: { everyMinutes: 30 } });
    fake.key = KEY;
    await connect(adult, KEY);
  });
});

describe('one session from Hevy and Whoop', () => {
  let hevyId: string, whoopId: string;
  it('is listed once, with the sets of one and the heart rate of the other', async () => {
    const before = (await list(adult)).length;
    hevyId = (await list(adult)).find((w: { on: string }) => w.on === '2026-12-08').id;
    whoopId = (await whoop(adult, 'a', '2026-12-08T12:03:00Z', '2026-12-08T13:01:00Z', '2026-12-08')).id;
    const all = await list(adult);
    expect(all).toHaveLength(before);
    expect(all.find((w: { id: string }) => w.id === hevyId)).toMatchObject({
      name: 'Push day',
      sources: ['hevy', 'whoop'],
      averageHeartRate: 118,
      strain: 9.4,
      setCount: 4,
    });
    // A link to either record opens the session.
    expect((await run(adult, 'health.get_workout', { id: whoopId })).id).toBe(hevyId);
  });
  it('keeps the other’s part when Hevy changes its own', async () => {
    fake.events = [
      { type: 'updated', workout: workout('w3', '2026-12-08T12:00:00Z', { BENCH: [[140, 8]] }, { title: 'Heavy' }) },
    ];
    await sync(adult);
    expect(await run(adult, 'health.get_workout', { id: hevyId })).toMatchObject({
      name: 'Heavy',
      setCount: 1,
      averageHeartRate: 118,
      zoneSeconds: [60, 1200, 900, 300, 60, 0],
    });
  });
  it('comes apart when Hevy moves it to another time, and goes back to one record when it is deleted there', async () => {
    fake.events = [{ type: 'updated', workout: workout('w3', '2026-12-08T18:00:00Z', { BENCH: [[140, 8]] }) }];
    await sync(adult);
    expect((await list(adult)).filter((w: { on: string }) => w.on === '2026-12-08')).toHaveLength(2);
    fake.events = [{ type: 'deleted', id: 'w3' }];
    await sync(adult);
    expect((await list(adult)).filter((w: { on: string }) => w.on === '2026-12-08')).toEqual([
      expect.objectContaining({ id: whoopId, name: 'Functional fitness', sources: ['whoop'], kind: 'lifting' }),
    ]);
  });
  it('tells the journal of one workout, and a day looked over stays so when Hevy adds its part', async () => {
    const day = await system(today),
      at = (h: string) => `${day}T${h}:00Z`;
    await run(adult, 'journal.start');
    await whoop(adult, 'b', at('15:10'), at('15:50'), day);
    const tag = async () =>
      (await run(adult, 'journal.get_day', { date: day })).topics
        .flatMap((t: { items: unknown[] }) => t.items)
        .find((x: { name: string }) => x.name === 'Worked out');
    expect(await tag()).toMatchObject({ offered: true, recorded: [{ sport: 'Functional fitness', minutes: 40 }] });
    await run(adult, 'journal.confirm_day', { date: day });
    expect(await tag()).toMatchObject({ on: false, offered: false });
    fake.events = [
      { type: 'updated', workout: workout('today', at('15:10'), { BENCH: [[100, 5]] }, { end_time: at('15:52') }) },
    ];
    await sync(adult);
    expect(await tag()).toMatchObject({ offered: false, recorded: [{ sport: 'Push day', minutes: 42 }] });
    // Another adult who may see Hevy's part and not Whoop's isn't told the day has news either.
    await run(adult, 'journal.set_visibility', { visibility: 'person_and_adults' });
    await setVisibility(adult, 'person_and_adults');
    const theirs = (await run(owner, 'journal.get_day', { memberId: adult.memberId, date: day })).topics.flatMap(
      (t: { items: unknown[] }) => t.items,
    );
    expect(theirs.find((x: { name: string }) => x.name === 'Worked out')).toMatchObject({ offered: false });
    await setVisibility(adult, 'only_me');
  });
});

describe('ending it', () => {
  it('deletes what Hevy brought in and nothing of Whoop’s, and only the person’s own', async () => {
    const gone = await run(adult, 'health.delete_device_data', { source: 'hevy' });
    expect(gone.workouts).toBeGreaterThan(5);
    expect((await list(adult)).every((w: { sources: string[] }) => w.sources.join() === 'whoop')).toBe(true);
    expect((await run(adult, 'health.list_exercises')).exercises).toEqual([]);
  });
  it('disconnects, and what comes back after is whole', async () => {
    await disconnect(adult);
    expect(await myStatus(adult)).toMatchObject({ connected: false });
    fake.events = [];
    await connect(adult, KEY);
    await settled();
    expect((await list(adult)).filter((w: { sources: string[] }) => w.sources.includes('hevy'))).toHaveLength(13);
  });
  it('on a full read, drops what was deleted at Hevy, but not where the answer isn’t whole', async () => {
    const all = fake.workouts;
    fake.workouts = all.filter((w) => w.id !== 'old5');
    fake.instead.set('/workouts/count', { workout_count: 13 });
    const again = async () => {
      await disconnect(adult);
      await connect(adult, KEY);
      await settled();
      return (await list(adult)).filter((w: { sources: string[] }) => w.sources.includes('hevy')).length;
    };
    expect(await again()).toBe(13);
    fake.instead.clear();
    expect(await again()).toBe(12);
    fake.workouts = all;
  });
  it('misses nothing when a workout is deleted at Hevy between two pages of a full read', async () => {
    const all = fake.workouts;
    let asked = 0;
    // After the first page of ten, one on it goes: the eleventh slides onto the page already read.
    fake.before = async (path) => {
      if (path === '/workouts' && ++asked === 2) fake.workouts = all.filter((w) => w.id !== 'old0');
    };
    await disconnect(adult);
    await connect(adult, KEY);
    await settled();
    const days = (await list(adult))
      .filter((w: { sources: string[] }) => w.sources.includes('hevy'))
      .map((w: { on: string }) => w.on);
    expect(days).toHaveLength(12);
    expect(days).toContain('2026-11-12');
    expect(days).not.toContain('2026-11-20');
    fake.workouts = all;
  });
  it('leaves out what it can’t keep, and saves the rest', async () => {
    const at = '2026-12-10T12:00:00Z',
      odd = (id: unknown, more: object = {}) => ({
        type: 'updated',
        workout: { ...workout('x', at, { BENCH: [[100, 5]] }), id, ...more },
      });
    fake.events = [
      null,
      odd('nul\u0000'),
      { type: 'deleted', id: 'gone\u0000' },
      odd('half \ud800'),
      odd('no times', { start_time: null, end_time: null }),
      odd('long ago', { start_time: '0050-01-01T00:00:00Z' }),
      odd('shapes', { exercises: { a: 1 } }),
      odd('sets', {
        exercises: [null, { exercise_template_id: 7, sets: { a: 1 } }, { exercise_template_id: 'a\u0000' }],
      }),
      odd('many', {
        exercises: Array.from({ length: 9000 }, () => ({ exercise_template_id: 'BENCH', sets: [null, { reps: 5 }] })),
      }),
      odd('good'),
    ] as HevyEvent[];
    fake.templates.unshift(null as never, {
      id: '7',
      title: 'Seven',
      type: 'x',
      secondary_muscle_groups: 'chest' as never,
    });
    await sync(adult);
    fake.templates.splice(0, 2);
    expect((await myStatus(adult)).lastErrorCode).toBeNull();
    const day = (await list(adult)).filter((w: { on: string }) => w.on === '2026-12-10');
    // The same time four times over: one source's workouts are never put together.
    expect(day.map((w: { setCount: number }) => w.setCount).sort()).toEqual([0, 0, 1, 200]);
  });
  it('reads a history with odd ones in it to its end', async () => {
    const all = fake.workouts,
      twin = workout('5', '2026-12-11T12:00:00Z', {});
    fake.workouts = [
      ...Array.from({ length: 10 }, () => null as never),
      { ...twin, id: 5 as never },
      twin,
      { ...twin, id: { a: 1 } as never },
      { ...workout('open', '2026-12-12T12:00:00Z', {}), end_time: null as never },
      ...all,
    ];
    await disconnect(adult);
    await connect(adult, KEY);
    await settled();
    fake.workouts = all;
    expect(await myStatus(adult)).toMatchObject({ backfilled: true, lastErrorCode: null });
    const days = (await list(adult)).map((w: { on: string }) => w.on);
    expect(days.filter((d: string) => d === '2026-12-11' || d === '2026-12-12')).toHaveLength(2);
  });
  it('gives up on an answer that never ends', async () => {
    fake.instead.set('/workouts/events', { page_count: 1e9, events: [] });
    await sync(adult);
    expect(fake.calls.length).toBeLessThan(5);
  });
  it('starts private again, with what an earlier connection left shared', async () => {
    await setVisibility(adult, 'everyone');
    await disconnect(adult);
    fake.userId = 'hevy-user-2';
    fake.workouts = [];
    await connect(adult, KEY);
    await settled();
    expect((await myStatus(adult)).visibility).toBe('only_me');
    expect((await list(adult)).length).toBeGreaterThan(5);
    expect(await list(owner, { memberId: adult.memberId })).toEqual([]);
  });
  it('writes nothing for a connection that ended during the read', async () => {
    await run(adult, 'health.delete_device_data', { source: 'hevy' });
    fake.before = async (path) => {
      if (path === '/exercise_templates')
        await system(() => db().deleteFrom('healthDeviceConnections').where('provider', '=', 'hevy').execute());
    };
    await disconnect(adult);
    await connect(adult, KEY);
    await settled();
    expect((await list(adult)).every((w: { sources: string[] }) => !w.sources.includes('hevy'))).toBe(true);
  });
});

describe('a workout as it is kept', () => {
  it('drops what makes no sense', () => {
    const w = toWorkout(
      {
        id: 'x',
        title: 'T',
        start_time: '2026-12-01T10:00:00Z',
        end_time: '2026-12-01T09:00:00Z',
        exercises: [
          {
            exercise_template_id: 'A',
            sets: [{ type: 'odd', weight_kg: -4, reps: Number.NaN, distance_meters: 1500, duration_seconds: 600 }],
          },
        ],
      },
      'America/New_York',
    )!;
    expect(w.endedAt).toEqual(w.startedAt);
    expect(w).toMatchObject({ sport: 'activity', distanceM: '1500' });
    expect(w.exercises[0]!.sets[0]).toEqual({
      kind: 'normal',
      weightKg: null,
      reps: null,
      distanceM: 1500,
      seconds: 600,
      rpe: null,
      count: null,
    });
  });
});

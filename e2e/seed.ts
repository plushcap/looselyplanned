import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { addDays } from '@lp/shared';
import { expect, type Page } from '@playwright/test';

/** Run an action as the signed-in person, the way the app does. */
export async function act(page: Page, name: string, input: unknown = {}): Promise<any> {
  return page.evaluate(
    async ([action, body]) => {
      const { csrf } = await (await fetch('/api/session')).json();
      const r = await fetch(`/api/actions/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify(body),
      });
      const answer = await r.json().catch(() => null);
      if (!r.ok) throw new Error(`${action}: ${r.status} ${JSON.stringify(answer)}`);
      return answer;
    },
    [name, input] as const,
  );
}
/** Choose in a picker: open the search, type, and take what it finds (or, for `own`, what was typed). */
export async function pick(page: Page, label: string, typed: string, own = false): Promise<void> {
  await page.getByRole('button', { name: `${label}: ` }).click();
  const window = page.getByRole('dialog', { name: label, exact: true });
  await window.getByRole('combobox').fill(typed);
  await window.getByRole('option', { name: own ? new RegExp(`^(Use|Add) “${typed}”`) : typed }).click();
  await expect(window).toBeHidden();
}
/**
 * Runs in the test database: for what only a connected tracker can write, and for more rows than a person may ask the
 * app to save in five minutes.
 */
export const inDatabase = (query: string): void => {
  execFileSync('docker', ['exec', '-i', 'lp_test_pg', 'psql', '-U', 'lp_owner', '-d', 'lp_e2e', '-Xq'], {
    input: `\\set ON_ERROR_STOP on\n${query}`,
  });
};
/**
 * Fitness data, every figure made up: an old tracker's days as an import saves them, one draw a day, then months with
 * none, then Whoop's readings up to today.
 */
async function seedFitness(page: Page, me: string, on: (days: number) => string): Promise<void> {
  const markers: [
    key: string,
    name: string,
    unit: string,
    usual: number,
    swing: number,
    from: 'old' | 'both' | 'whoop',
  ][] = [
    ['resting-heart-rate', 'Resting Heart Rate', 'bpm', 58, 4, 'both'],
    ['steps', 'Steps', 'steps', 8000, 3500, 'both'],
    ['sleep-duration', 'Sleep Duration', 'min', 420, 40, 'both'],
    ['deep-sleep-duration', 'Deep Sleep', 'min', 80, 20, 'both'],
    ['rem-sleep-duration', 'REM Sleep', 'min', 100, 20, 'both'],
    ['light-sleep-duration', 'Light Sleep', 'min', 240, 30, 'both'],
    ['vo2max', 'VO2 Max', 'mL/kg/min', 42, 2, 'old'],
    ['floors-climbed', 'Floors Climbed', 'floors', 9, 6, 'old'],
    ['recovery-score', 'Recovery Score', '%', 60, 30, 'whoop'],
    ['heart-rate-variability', 'Heart Rate Variability (RMSSD)', 'ms', 55, 15, 'whoop'],
    ['day-strain', 'Day Strain', 'score', 11, 5, 'whoop'],
  ];
  const ids = new Map<string, string>();
  for (const [key, name, canonicalUnit] of markers)
    ids.set(
      key,
      (await act(page, 'health.save_biomarker', { key, name, domain: 'fitness', category: 'other', canonicalUnit })).id,
    );
  const weight = (
    await act(page, 'health.save_biomarker', {
      key: 'weight',
      name: 'Weight',
      domain: 'body_composition',
      category: 'body_composition',
      canonicalUnit: 'lb',
    })
  ).id as string;
  // The same figures each time: a slow wave with a little noise on it.
  const value = (usual: number, swing: number, day: number) =>
    Math.round((usual + swing * (Math.sin(day / 9) * 0.6 + Math.sin(day * 12.9898) * 0.4)) * 10) / 10;
  const old = Array.from({ length: 300 }, (_, i) => i - 560);
  for (let i = 0; i < old.length; i += 100)
    await act(page, 'health.import_results', {
      days: old.slice(i, i + 100).map((day) => ({
        importKey: `watch:day:${day}`,
        test: { collectedOn: on(day), name: 'Watch daily data', sourceType: 'device' },
        results: markers
          .filter(([, , , , , from]) => from !== 'whoop')
          .map(([key, , unit, usual, swing]) => ({
            importKey: `watch:${day}:${key}`,
            biomarkerKey: key,
            value: value(usual, swing, day),
            unit,
          })),
      })),
    });
  for (const [day, lb] of [
    [-500, 171.2],
    [-320, 168.4],
    [-60, 165],
  ] as const) {
    const { id } = await act(page, 'health.save_test', {
      collectedOn: on(day),
      name: 'Home scale',
      sourceType: 'self_reported',
    });
    await act(page, 'health.save_result', { testId: id, biomarkerId: weight, value: lb, unit: 'lb' });
  }
  const rows = markers
    .filter(([, , , , , from]) => from !== 'old')
    .flatMap(([key, , unit, usual, swing]) =>
      Array.from({ length: 160 }, (_, i) => i - 159).map(
        (day) => `('${ids.get(key)}', '${on(day)}', ${value(usual, swing, day)}, '${unit}', 'e2e:${day}')`,
      ),
    );
  inDatabase(`INSERT INTO health_readings (household_id, member_id, biomarker_id, measured_on, value, unit, source, external_id)
    SELECT m.household_id, m.id, v.b::uuid, v.d::date, v.n, v.u, 'whoop', v.x
    FROM members m, (VALUES ${rows.join(',')}) AS v (b, d, n, u, x) WHERE m.id = '${me}';`);
}
/**
 * A year and a half on two scales, made up: the first tells weight and body fat, the second muscle, bone and the rest
 * too, and every third time the person steps off before it has measured more than the weight.
 */
async function seedWeighIns(page: Page, me: string, on: (days: number) => string) {
  const measures: [key: string, name: string, unit: string | null, of: (lb: number) => number][] = [
    ['weight', 'Weight', 'lb', (lb) => lb],
    ['body-fat-percent', 'Body Fat Percentage', '%', (lb) => 12 + (lb - 150) / 2],
    ['fat-mass', 'Fat Mass', 'lb', (lb) => (lb * (12 + (lb - 150) / 2)) / 100],
    ['muscle-mass', 'Muscle Mass', 'lb', (lb) => lb * (0.83 - (lb - 150) / 200)],
    ['bone-mass', 'Bone Mass', 'lb', (lb) => lb * 0.05],
    ['body-water', 'Body Water', 'lb', (lb) => lb * 0.55],
    ['visceral-fat-index', 'Visceral Fat Index', null, (lb) => (lb - 150) / 5],
    ['basal-metabolic-rate', 'Basal Metabolic Rate', 'kcal', (lb) => lb * 10.4],
    ['metabolic-age', 'Metabolic Age', 'years', (lb) => 30 + Math.round((lb - 150) / 3)],
  ];
  const ids = new Map<string, string>();
  for (const [key, name, canonicalUnit] of measures.slice(1))
    ids.set(
      key,
      (
        await act(page, 'health.save_biomarker', {
          key,
          name,
          domain: 'body_composition',
          category: 'body_composition',
          canonicalUnit,
        })
      ).id,
    );
  const rows = Array.from({ length: 170 }, (_, i) => -3 * i).flatMap((day, i) => {
    const lb = 165 - day / 70 + Math.sin(day / 25) * 1.5 + Math.sin(day * 12.9898),
      cardio = day < -300;
    return measures
      .slice(0, i % 3 === 1 ? 1 : cardio ? 2 : undefined)
      .map(
        ([key, , unit, of]) =>
          `('${key}', '${on(day)}', ${of(lb).toFixed(1)}, ${unit ? `'${unit}'` : 'NULL'}, '${1000 + i}', '${cardio ? 'Body Cardio' : 'Body Comp'}')`,
      );
  });
  inDatabase(`INSERT INTO health_readings (household_id, member_id, biomarker_id, measured_on, measured_at, value, unit, source, external_id, device)
    SELECT m.household_id, m.id, b.id, v.d::date, v.d::date + interval '11 hours 40 minutes', v.n, v.u, 'withings', v.x, v.s
    FROM members m JOIN health_biomarkers b USING (household_id)
    JOIN (VALUES ${rows.join(',')}) AS v (k, d, n, u, x, s) ON v.k = b.key WHERE m.id = '${me}';`);
}
/** Twelve weeks of lifting in a log, each session recorded by the tracker too, with a walk each week only it has. */
function seedWorkouts(me: string, on: (days: number) => string) {
  const uuid = (kind: number, n: number) => `01900000-0000-7000-800${kind}-${String(n).padStart(12, '0')}`,
    exercises: [name: string, measure: string, muscle: string, others: string][] = [
      ['Bench Press (Barbell)', 'weight_reps', 'chest', '{triceps,shoulders}'],
      ['Pull Up', 'bodyweight_reps', 'lats', '{biceps}'],
      ['Squat (Barbell)', 'weight_reps', 'quadriceps', '{glutes}'],
      ['Plank', 'duration', 'abdominals', '{}'],
      ['Treadmill', 'distance_duration', 'cardio', '{}'],
    ],
    workouts: string[] = [],
    done: string[] = [];
  const workout = (source: string, n: number, title: string | null, sport: string, day: number, more: string) =>
    workouts.push(
      `('${uuid(source === 'hevy' ? 1 : 2, n)}', '${source}', 'e2e:w${n}', ${title ? `'${title}'` : 'NULL'}, '${sport}', '${on(day)}', '${on(day)}T21:05Z', '${on(day)}T22:0${n % 9}Z', ${more})`,
    );
  const body = (n: number) =>
    `${(8 + (n % 5)).toFixed(1)}, ${300 + n * 3}, ${112 + (n % 9)}, ${150 + (n % 11)}, '{120,1300,1100,700,200,40}'`;
  for (let n = 0; n < 24; n++) {
    const day = -2 - Math.floor(n * 3.5),
      upper = n % 2 === 0,
      up = Math.floor((24 - n) / 4) * 5,
      set = (kind: string, lb: number | null, reps: number | null, seconds = 'null', distance = 'null') =>
        `{"kind":"${kind}","weightKg":${lb && lb / 2.2046226218},"reps":${reps},"distanceM":${distance},"seconds":${seconds},"rpe":null,"count":null}`;
    workout('hevy', n, upper ? 'Upper body' : 'Lower body', 'strength', day, 'NULL, NULL, NULL, NULL, NULL');
    workout('whoop', n, null, 'functional fitness', day, body(n));
    const sets = upper
      ? [
          [
            1,
            set('warmup', 45, 10),
            set('normal', 115 + up, 8),
            set('normal', 115 + up, 7),
            set('failure', 105 + up, 8),
          ],
          [2, set('normal', null, 6 + Math.floor((24 - n) / 5)), set('normal', null, 6)],
          [4, set('normal', null, null, '75')],
        ]
      : [
          [3, set('warmup', 95, 8), set('normal', 155 + up, 8), set('normal', 155 + up, 8), set('dropset', 115, 12)],
          [5, set('normal', null, null, '1260', '3218')],
        ];
    sets.forEach(([x, ...list], i) =>
      done.push(`('${uuid(1, n)}', '${uuid(3, Number(x))}', ${i}, '[${list.join(',')}]')`),
    );
    if (n % 2) workout('whoop', 100 + n, null, 'walking', day - 1, body(n));
  }
  inDatabase(`INSERT INTO health_exercises (id, household_id, member_id, source, external_id, name, measure, muscle, other_muscles)
    SELECT v.i::uuid, m.household_id, m.id, 'hevy', v.n, v.n, v.me, v.mu, v.o::text[] FROM members m,
      (VALUES ${exercises.map(([n, me_, mu, o], i) => `('${uuid(3, i + 1)}', '${n}', '${me_}', '${mu}', '${o}')`).join(',')}) AS v (i, n, me, mu, o)
    WHERE m.id = '${me}';
    INSERT INTO health_workouts (id, household_id, member_id, source, external_id, title, sport, measured_on, started_at, ended_at,
      strain, energy_kcal, average_heart_rate, max_heart_rate, zone_seconds, weight_unit)
    SELECT v.i::uuid, m.household_id, m.id, v.s, v.x, v.t, v.sp, v.d::date, v.a::timestamptz, v.b::timestamptz, v.st::numeric, v.k::numeric,
      v.h::int, v.mh::int, v.z::integer[], CASE v.s WHEN 'hevy' THEN 'lb' END
    FROM members m, (VALUES ${workouts.join(',')}) AS v (i, s, x, t, sp, d, a, b, st, k, h, mh, z) WHERE m.id = '${me}';
    INSERT INTO health_workout_exercises (household_id, member_id, workout_id, exercise_id, position, sets)
    SELECT m.household_id, m.id, v.w::uuid, v.e::uuid, v.p, v.s::jsonb
    FROM members m, (VALUES ${done.join(',')}) AS v (w, e, p, s) WHERE m.id = '${me}';`);
  return { lifted: uuid(1, 0), tracked: uuid(2, 0), walked: uuid(2, 101), bench: uuid(3, 1) };
}
/** Eleven weeks of a journal, looked over but for today, with a tag that goes with a bad night and one that doesn't. */
/** Two cars, made up: one with everything on it, and one typed in by hand a while ago. */
async function seedAutos(page: Page, me: string, on: (days: number) => string) {
  const sharp = createRequire(new URL('../server/package.json', import.meta.url))('sharp') as typeof import('sharp'),
    photo = (color: string) =>
      sharp(
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="600"><rect width="960" height="600" fill="#bcd4e6"/><rect y="430" width="960" height="170" fill="#6b7280"/><path d="M130 430 L150 330 L300 300 L390 200 L650 200 L760 310 L840 340 L850 430 Z" fill="${color}"/><path d="M330 300 L405 220 L510 220 L510 300 Z M530 300 L530 220 L635 220 L715 300 Z" fill="#1f2937"/><circle cx="280" cy="430" r="66" fill="#111827"/><circle cx="700" cy="430" r="66" fill="#111827"/></svg>`,
        ),
      )
        .png()
        .toBuffer()
        .then((b) => b.toString('base64'));
  const make = async (name: string, input: object = {}) => (await act(page, name, input)).id as string;
  const car = await make('autos.create', {
      name: 'Wagon',
      description: '2022 Example Wagon Hybrid',
      serial: '1EXMPL00000000000',
    }),
    truck = await make('autos.create', { name: 'Truck', description: '2016 Example Pickup' });
  await act(page, 'autos.set_photo', { id: car, imageBase64: await photo('#7c2d12') });
  for (const [day, miles] of [
    [-300, 31_200],
    [-240, 32_300],
    [-180, 33_100],
    [-120, 34_400],
    [-60, 35_300],
    [0, 36_420],
  ] as const)
    await act(page, 'autos.set_mileage', { id: car, miles, on: on(day) });
  await act(page, 'autos.set_mileage', { id: truck, miles: 118_000, on: on(-200) });
  await act(page, 'autos.set_mileage', { id: truck, miles: 121_000, on: on(-40) });
  await act(page, 'specs.save', {
    assetId: car,
    version: (await act(page, 'autos.get', { id: car })).specsVersion,
    cards: [
      {
        name: 'Engine oil',
        lines: [
          { name: 'Oil', value: '0W-20 full synthetic' },
          { name: 'How much', value: '4.8 qt' },
          { name: 'Drain plug', value: '14 mm socket' },
          { name: 'Drain plug torque', value: '30 ft-lb' },
        ],
      },
      {
        name: 'Wheels and tires',
        lines: [
          { name: 'Tire size', value: '225/65R17' },
          { name: 'Pressure, cold', value: '35 psi' },
          { name: 'Lug nuts', value: '' },
        ],
      },
      { name: 'Wipers', lines: [{ name: 'Driver', value: '26 in' }] },
    ],
  });
  const { specs } = await act(page, 'autos.get', { id: car }),
    lines = (specs as { lines: { id: string }[] }[])[0]!.lines.map((l) => l.id);
  const { id: oilChange, taskId: oilTask } = await act(page, 'maintenance.create_routine', {
    assetId: car,
    name: 'Change the oil and filter',
    everyMiles: 5000,
    repeat: { every: 12, unit: 'month' },
    steps:
      'Warm the engine, then turn it off.\nPut the pan under the drain plug and let it run until it drips.\nNew washer on the plug, then tighten it.\nOil the new gasket and turn the filter on by hand.\nPour in the oil, run it a minute and check the level.',
    notes: 'The panel under the engine has two bolts and a clip.',
    links: [
      { title: 'Oil change, start to finish', url: 'https://www.youtube.com/watch?v=example' },
      { url: 'https://manuals.example.com/wagon/oil' },
    ],
    parts: [{ kind: 'Oil filter' }, { kind: 'Oil', quantity: 5 }],
    specs: lines,
  });
  const filter = await make('parts.create', {
    assetId: car,
    kind: 'Oil filter',
    name: 'Example Maker',
    partNo: '90915-EXMPL',
    onHand: 2,
    isUsual: true,
    stores: [
      { name: 'Walmart', url: 'https://www.walmart.com/ip/example', priceCents: 897 },
      { name: 'Amazon', url: 'https://www.amazon.com/dp/example', priceCents: 1099 },
    ],
  });
  for (const [kind, name, partNo, onHand] of [
    ['Oil filter', 'Second Brand', 'WL-EXMPL', 0],
    ['Oil filter', 'Third Brand', 'EA-EXMPL', 1],
    ['Oil', 'Full synthetic 0W-20, 1 qt', '', 1],
    ['Engine air filter', 'Example Maker', '17801-EXMPL', 0],
  ] as const)
    await make('parts.create', {
      assetId: car,
      kind,
      name,
      partNo,
      onHand,
      stores: [{ name: 'Amazon', url: 'https://www.amazon.com/dp/example-2', priceCents: 1249 }],
    });
  const airFilter = await make('maintenance.create_routine', {
    assetId: car,
    name: 'Replace the engine air filter',
    everyMiles: 30_000,
    sinceMiles: 5000,
    sinceOn: on(-900),
    parts: [{ kind: 'Engine air filter' }],
  });
  await make('maintenance.create_routine', { assetId: car, name: 'Replace the coolant', onceMiles: 100_000 });
  await make('maintenance.create_routine', {
    assetId: car,
    name: 'Rotate the tires',
    everyMiles: 5000,
    sinceMiles: 34_400,
  });
  await make('maintenance.create_routine', {
    assetId: truck,
    name: 'Change the oil and filter',
    everyMiles: 5000,
    repeat: { every: 6, unit: 'month' },
    sinceMiles: 116_500,
    sinceOn: on(-230),
  });
  await make('maintenance.add_history', {
    assetId: car,
    doneOn: on(-200),
    miles: 32_800,
    routineId: oilChange,
    memberId: me,
    costCents: 3895,
    parts: [{ partId: filter, quantity: 1 }],
  });
  const shopWork = await make('maintenance.add_history', {
    assetId: car,
    doneOn: on(-90),
    miles: 34_900,
    other: 'Brake fluid and an inspection',
    atShop: true,
    shop: 'Lakeside Garage',
    costCents: 21_400,
    notes: 'Front pads have about half left.',
  });
  const tires = await make('purchases.create', {
    item: 'Four tires',
    store: 'Example Tires',
    purchasedOn: on(-150),
    priceCents: 64_000,
    assetIds: [car],
  });
  await act(page, 'warranties.add', { assetId: car, name: 'Powertrain', coveredUntil: on(700), endsMiles: 60_000 });
  await act(page, 'warranties.add', { assetId: car, name: 'Tires', purchaseId: tires, lengthMonths: 60 });
  await act(page, 'tasks.create', {
    title: 'Renew the Wagon’s registration',
    dueOn: on(40),
    links: [{ type: 'auto', id: car }],
  });
  const repair = await make('projects.create', { name: 'Replace the front struts', status: 'planned' });
  await act(page, 'projects.link', { id: repair, to: { type: 'auto', id: car } });
  return { car, truck, oilChange, oilTask, airFilter, shopWork };
}
/** A house, made up: rooms and their paint, filters in three places, appliances, and work that was done. */
async function seedHouse(page: Page, me: string, home: string, dishwasher: string, on: (days: number) => string) {
  const make = async (name: string, input: object = {}) => (await act(page, name, input)).id as string;
  const kitchen = await make('house.create_room', { homeId: home, name: 'Kitchen' }),
    basement = await make('house.create_room', { homeId: home, name: 'Basement' }),
    outside = await make('house.create_room', { homeId: home, name: 'Outside', isOutside: true });
  for (const [roomId, place, color, code, finish, swatch] of [
    [kitchen, 'Walls', 'Example Gray', 'EX 7015', 'Satin', '#ccc9c0'],
    [kitchen, 'Trim', 'Example White', 'EX 7005', 'Semi-gloss', '#f1f0ea'],
    [outside, 'Siding', 'Example Navy', 'EX 6244', 'Flat', '#2f3d4c'],
  ])
    await make('house.create_paint', {
      roomId,
      place,
      brand: 'Example Paints',
      color,
      code,
      finish,
      swatch,
      paintedOn: on(-600),
      leftOver: 'A quart, on the garage shelf',
    });
  const furnace = await make('stuff.create', { name: 'Furnace', model: 'EX-90', homeId: home, roomId: basement });
  await act(page, 'stuff.update', { id: dishwasher, homeId: home, roomId: kitchen });
  const cleaning = await act(page, 'links.add', {
    on: { type: 'stuff', id: dishwasher },
    title: 'How to clean its filter',
    url: 'https://www.youtube.com/watch?v=example',
  });
  await act(page, 'links.put_on', { id: cleaning.id, on: { type: 'house', id: home } });
  const large = await make('parts.create', {
    assetId: home,
    kind: 'Furnace filter 16 x 25 x 1',
    name: 'Example MERV 11',
    partNo: 'EX1625',
    onHand: 2,
    stores: [
      { name: 'Walmart', url: 'https://www.example.com/16x25', priceCents: 1497 },
      { name: 'Amazon', url: 'https://www.example.com/amazon/16x25', priceCents: 1599 },
    ],
  });
  const small = await make('parts.create', {
    assetId: home,
    kind: 'Furnace filter 20 x 25 x 1',
    name: 'Example MERV 11',
    onHand: 1,
    stores: [{ name: 'Walmart', url: 'https://www.example.com/20x25', priceCents: 1597 }],
  });
  await make('parts.create', {
    assetId: home,
    kind: 'Dishwasher rack wheel',
    name: 'Example wheels, 8 pack',
    applianceId: dishwasher,
  });
  const { id: filters, taskId: filterTask } = await act(page, 'maintenance.create_routine', {
    assetId: furnace,
    name: 'Change the furnace filters',
    repeat: { unit: 'day', every: 90 },
    sinceOn: on(-190),
    dueOn: on(-100),
    steps: 'Turn the furnace off at the switch.\nSlide the old filter out.\nPoint the arrow toward the furnace.',
    links: [{ title: 'Changing a furnace filter', url: 'https://www.youtube.com/watch?v=example' }],
    parts: [
      { kind: 'Furnace filter 16 x 25 x 1', place: 'Furnace' },
      { kind: 'Furnace filter 16 x 25 x 1', place: 'Upstairs hall' },
      { kind: 'Furnace filter 20 x 25 x 1', place: 'Living room' },
    ],
  });
  await act(page, 'maintenance.add_history', {
    assetId: furnace,
    routineId: filters,
    doneOn: on(-84),
    notes: 'The hall one is tight: tilt it in.',
    parts: [
      { partId: large, place: 'Furnace' },
      { partId: large, place: 'Upstairs hall' },
      { partId: small, place: 'Living room' },
    ],
  });
  await act(page, 'maintenance.create_routine', {
    assetId: dishwasher,
    name: 'Clean the filter',
    repeat: { unit: 'month', every: 1 },
    sinceOn: on(-50),
  });
  await act(page, 'maintenance.create_routine', {
    assetId: home,
    name: 'Clean the gutters',
    repeat: { unit: 'year', every: 1 },
    sinceOn: on(-60),
    roomIds: [outside],
  });
  await act(page, 'specs.save', {
    assetId: home,
    version: (await act(page, 'house.get', { id: home })).specsVersion,
    cards: [
      {
        name: 'Shut-offs',
        lines: [
          { name: 'Water', value: 'Basement, front wall' },
          { name: 'Gas', value: 'Outside, by the meter' },
        ],
      },
    ],
  });
  await make('projects.create', {
    name: 'Replace the dishwasher pump',
    status: 'done',
    startedOn: on(-40),
    targetDate: on(-39),
    notes: 'Two screws are behind the kick plate.',
    links: [
      { type: 'house', id: home },
      { type: 'stuff', id: dishwasher },
      { type: 'room', id: kitchen },
    ],
    webLinks: [{ title: 'Pump replacement', url: 'https://www.youtube.com/watch?v=example' }],
  });
  // A repair that took a purchase, done, and one still to do.
  const repair = await make('tasks.create', {
    title: 'Fix the drain',
    notes: 'The pump was blocked. Turn the water off first.',
    assigneeId: me,
    links: [{ type: 'stuff', id: dishwasher }],
  });
  const pump = await make('purchases.create', {
    item: 'Drain pump',
    store: 'Example Parts',
    purchasedOn: on(-20),
    priceCents: 4250,
  });
  await act(page, 'tasks.link', { id: repair, to: { type: 'purchase', id: pump } });
  await act(page, 'links.add', {
    on: { type: 'task', id: repair },
    title: 'Replacing the drain pump',
    url: 'https://www.youtube.com/watch?v=example-2',
  });
  await act(page, 'tasks.complete', { id: repair, doneOn: on(-18) });
  const drip = await make('tasks.create', {
    title: 'Stop the door dripping',
    dueOn: on(5),
    assigneeId: me,
    links: [{ type: 'stuff', id: dishwasher }],
  });
  const roof = await make('maintenance.add_history', {
    assetId: home,
    doneOn: on(-700),
    other: 'New roof',
    atShop: true,
    shop: 'Example Roofing',
    costCents: 980_000,
    notes: 'Thirty-year shingles.',
  });
  // What was just logged leaves another task in its place.
  const now = (await act(page, 'stuff.get', { id: furnace })) as { routines: { id: string; taskId: string }[] };
  return {
    kitchen,
    furnace,
    repair,
    drip,
    roof,
    filterTask: now.routines.find((r) => r.id === filters)?.taskId ?? filterTask,
  };
}
async function seedJournal(page: Page, me: string, on: (days: number) => string) {
  await act(page, 'journal.start');
  const topics = (await act(page, 'journal.list_items')) as { items: { id: string; name: string }[] }[],
    ids = new Map(topics.flatMap((t) => t.items).map((x) => [x.name, x.id])),
    rows: string[] = [],
    put = (name: string, day: number, value: number | null = null) =>
      rows.push(`('${ids.get(name)}', '${on(day)}', ${value === null ? 'NULL::numeric' : value})`);
  for (let day = -77; day < 0; day++) {
    const n = day + 77;
    for (const [name, each] of [
      ['Late coffee', 5],
      ['Family time', 3],
      ['Morning walk', 4],
      ['Worked late', 6],
      ['Had sex', 9],
      ['Travel day', 30],
    ] as const)
      if (n % each === 0) put(name, day);
    put('Work stress', day, 1 + ((n * 3) % 5));
    put('Coffees', day, n % 5 === 0 ? 3 : 1 + (n % 2));
    put('Mood', day, 2 + (n % 4));
    put('Time zone', day, n > 40 && n < 45 ? -3 : 0);
  }
  for (const name of ['Happy', 'Packed schedule', 'Family time']) put(name, 0);
  inDatabase(`INSERT INTO journal_entries (household_id, member_id, item_id, entry_date, value)
    SELECT m.household_id, m.id, v.i::uuid, v.d::date, v.n FROM members m, (VALUES ${rows.join(',')}) AS v (i, d, n)
    WHERE m.id = '${me}';
    INSERT INTO journal_reviews (household_id, member_id, entry_date)
    SELECT m.household_id, m.id, d::date FROM members m, generate_series('${on(-77)}'::date, '${on(-1)}'::date, '1 day') d
    WHERE m.id = '${me}';
    INSERT INTO journal_notes (household_id, member_id, entry_date, body, agent_name, changes)
    SELECT m.household_id, m.id, '${on(0)}', 'You told me your shoulder felt tight, and that you had family over.', 'Atlas',
      '[{"itemId": "${ids.get('Family time')}", "after": null}]' FROM members m WHERE m.id = '${me}';
    UPDATE health_readings r SET value = r.value - 18 FROM health_biomarkers b, journal_entries e
    WHERE b.id = r.biomarker_id AND b.key = 'recovery-score' AND e.item_id = '${ids.get('Late coffee')}'
      AND r.measured_on = e.entry_date + 1;`);
  inDatabase(`INSERT INTO health_workouts (household_id, member_id, source, external_id, sport, measured_on, started_at, ended_at)
    SELECT m.household_id, m.id, 'whoop', 'e2e:run', 'running', '${on(0)}', '${on(0)}T07:00Z', '${on(0)}T07:42Z'
    FROM members m WHERE m.id = '${me}';`);
  await act(page, 'journal.save_note', { body: 'Long afternoon in the garage, finished the shelves.' });
  return ids.get('Late coffee')!;
}
/** A household to look at: one of everything, dated around today. */
export async function seed(page: Page, today: string) {
  const on = (days: number): string => addDays(today, days),
    monthDay = (d: string) => ({ month: Number(d.slice(5, 7)), day: Number(d.slice(8)) });
  const me = (await act(page, 'family.list'))[0].id as string;
  const person = async (name: string, tint: number) => (await act(page, 'members.create', { name, tint })).id as string;
  const sam = await person('Sam', 1),
    noah = await person('Noah', 2),
    ellie = await person('Ellie', 3);
  await act(page, 'agents.save', { memberId: me, name: 'Atlas' });
  await act(page, 'agents.save', { memberId: noah, name: 'Scout' });
  const categories = await act(page, 'categories.list');
  const category = (i: number) => categories[i % categories.length].id as string;
  const contact = async (input: object) => (await act(page, 'contacts.create', input)).id as string;
  const gran = await contact({
    displayName: 'Ruth Alder',
    firstName: 'Ruth',
    lastName: 'Alder',
    tags: ['family'],
    notes: 'Alex’s grandmother',
    methods: [
      { kind: 'phone', label: 'Mobile', value: '(555) 010-0142', isPrimary: true },
      { kind: 'email', value: 'ruth@example.com', isPrimary: true },
    ],
  });
  const company = await contact({
    displayName: 'Diaz Plumbing and Heating',
    kind: 'organization',
    tags: ['home-services'],
    methods: [{ kind: 'url', value: 'https://plumbing.example.com' }],
  });
  const plumber = await contact({
    displayName: 'Marco Diaz',
    tags: ['home-services'],
    methods: [{ kind: 'phone', value: '(555) 010-0177', isPrimary: true }],
  });
  await act(page, 'contacts.add_job', { contactId: plumber, organizationId: company, jobTitle: 'Owner' });
  await act(page, 'contacts.add_address', {
    contactId: company,
    street: '40 Mill Road',
    city: 'Dover',
    region: 'Delaware',
    postalCode: '19901',
  });
  const household = (await act(page, 'contacts.save_household', { name: 'The Alder family', cardList: true })).id;
  await act(page, 'contacts.update', { id: gran, contactHouseholdId: household });
  await act(page, 'contacts.add_address', {
    contactHouseholdId: household,
    street: '12 Orchard Lane',
    city: 'Dover',
    region: 'DE',
    postalCode: '19904',
    isMailing: true,
  });
  const grandpa = await contact({ displayName: 'Walt Alder', tags: ['family'], contactHouseholdId: household });
  const spouse = (await act(page, 'contacts.list_relationship_types')).find(
    (t: { key: string }) => t.key === 'spouse-of',
  ).id;
  await act(page, 'contacts.relate', { fromContactId: gran, toContactId: grandpa, typeId: spouse });
  await act(page, 'notes.save', { contactId: gran, noteType: 'gift_idea', body: 'Loves crossword books' });
  await contact({ displayName: 'Robin Hale-Park', tags: ['friends'] });
  await act(page, 'contacts.add_date', {
    contactId: gran,
    kind: 'birthday',
    ...monthDay(today),
    year: 1948,
    dayOfNudge: true,
    taskTitle: 'Send Ruth a card',
    taskLeadDays: 10,
    taskAssigneeId: me,
  });
  await act(page, 'contacts.add_date', {
    contactId: plumber,
    kind: 'other',
    label: 'Boiler service',
    ...monthDay(on(12)),
    notifyDaysBefore: 7,
  });
  const trip = (
    await act(page, 'trips.create', {
      name: 'Lake week',
      destination: 'Deep Creek Lake, Maryland',
      startDate: on(20),
      endDate: on(26),
      budgetCents: 240000,
      travelerIds: [me, sam, noah, ellie],
    })
  ).id as string;
  await act(page, 'trips.add_itinerary_item', {
    tripId: trip,
    day: on(20),
    kind: 'drive',
    title: 'Drive to the lake',
    startsAt: '09:30',
  });
  await act(page, 'trips.add_itinerary_item', {
    tripId: trip,
    day: on(20),
    kind: 'stay',
    title: 'Check in at the cabin',
    startsAt: '16:00',
    confirmationCode: 'HMXK42Q9',
    details: 'The key is in the lockbox',
  });
  await act(page, 'trips.add_itinerary_item', {
    tripId: trip,
    day: on(21),
    kind: 'ticket',
    title: 'Ski lift passes',
    confirmationCode: 'WISP-88213',
  });
  for (const name of ['Snow boots', 'Board games', 'First aid kit'])
    await act(page, 'trips.add_packing_item', { tripId: trip, name });
  await act(page, 'trips.add_budget_line', { id: trip, name: 'Cabin deposit', amountCents: 60000 });
  await act(page, 'trips.create', { name: 'Grandparents in spring', travelerIds: [me, sam] });
  const project = (
    await act(page, 'projects.create', {
      name: 'Finish the basement',
      categoryId: category(0),
      startedOn: on(-40),
      targetDate: on(60),
      budgetPlannedCents: 850000,
      ownerIds: [me, sam],
      notes: 'Permit first, then framing.',
    })
  ).id as string;
  await act(page, 'projects.link', { id: project, to: { type: 'contact', id: plumber } });
  await act(page, 'projects.add_budget_line', { id: project, name: 'Lumber', amountCents: 213050 });
  const framing = await act(page, 'links.add', {
    on: { type: 'project', id: project },
    title: 'Framing a basement wall',
    url: 'https://www.youtube.com/watch?v=example-framing',
  });
  await act(page, 'links.put_on', { id: framing.id, on: { type: 'trip', id: trip } });
  await act(page, 'links.add', {
    on: { type: 'project', id: project },
    title: '',
    url: 'https://permits.example.org/how-to-apply-for-a-residential-basement-permit',
  });
  const kinds: { id: string; name: string }[] = await act(page, 'purchases.list_categories');
  const kept = (name: string) => kinds.find((c) => c.name === name)!.id;
  const purchase = (
    await act(page, 'purchases.create', {
      item: 'Dishwasher',
      categoryId: kept('Appliances'),
      store: 'Harbor Home',
      purchasedOn: on(-340),
      priceCents: 84900,
      orderNo: 'HH-20931',
    })
  ).id as string;
  const dishwasher = (
    await act(page, 'stuff.create', {
      name: 'Dishwasher',
      categoryId: kept('Appliances'),
      make: 'Example',
      model: 'DW80',
      serial: 'SN4471B902',
      notes: 'The breaker is the third one down.',
    })
  ).id as string;
  await act(page, 'purchases.update', { id: purchase, assetIds: [dishwasher] });
  await act(page, 'warranties.add', {
    assetId: dishwasher,
    purchaseId: purchase,
    name: 'Manufacturer, parts and labor',
    lengthMonths: 12,
    claimContactId: plumber,
  });
  await act(page, 'purchases.create', {
    item: 'Cordless drill',
    categoryId: kept('Tools'),
    store: 'Tool Shed',
    purchasedOn: on(-30),
    priceCents: 12900,
  });
  const home = (
    await act(page, 'house.create', { name: 'The house on Alder Street', place: '18 Alder Street, Dover, DE 19904' })
  ).id as string;
  await act(page, 'purchases.create', {
    item: 'The house on Alder Street',
    store: 'The Marsh family',
    purchasedOn: on(-900),
    priceCents: 41250000,
    assetIds: [home],
  });
  await act(page, 'purchases.create', { item: 'Piano stool', purchasedOn: on(-60), priceCents: 8000 });
  const task = async (input: object) => (await act(page, 'tasks.create', input)).id as string;
  const first = await task({
    title: 'Call about the framing quote',
    categoryId: category(0),
    dueOn: on(2),
    priority: 'high',
    assigneeId: me,
    links: [
      { type: 'project', id: project },
      { type: 'contact', id: plumber },
    ],
  });
  await task({
    title: 'Change the furnace filter',
    categoryId: category(1),
    dueOn: today,
    assigneeId: me,
    repeat: { unit: 'month', every: 1, day: Number(today.slice(8)) },
  });
  await task({
    title: 'Book a kennel for the lake week',
    categoryId: category(2),
    dueOn: on(9),
    assigneeId: me,
    links: [{ type: 'trip', id: trip }],
  });
  await task({ title: 'Return library books', categoryId: category(1), dueOn: on(-1), assigneeId: me });
  await task({ title: 'Practice spelling words', categoryId: category(1), dueOn: on(1), assigneeId: ellie });
  const done = await task({
    title: 'Get the building permit',
    categoryId: category(0),
    assigneeId: me,
    links: [{ type: 'project', id: project }],
  });
  await act(page, 'tasks.complete', { id: done });
  // The project's milestones: one complete, one that runs late, and one that waits for it.
  const milestone = async (input: object) =>
    (await act(page, 'milestones.create', { projectId: project, ...input })).id as string;
  const permit = await milestone({ name: 'Plans and permit', targetDate: on(-12), ownerIds: [me] }),
    wiring = await milestone({
      name: 'Wiring and plumbing in',
      description: 'Everything that goes inside the walls, before they close.',
      completedWhen: 'The county inspector signs off on the rough-in.',
      targetDate: on(20),
      budgetPlannedCents: 180000,
      ownerIds: [sam],
    }),
    walls = await milestone({ name: 'Walls and floor', targetDate: on(45), budgetPlannedCents: 400000 });
  await act(page, 'tasks.set_milestone', { id: done, projectId: project, milestoneId: permit });
  await act(page, 'milestones.complete', { id: permit });
  const circuits = await task({
    title: 'Run the electrical circuits',
    categoryId: category(0),
    startOn: on(12),
    dueOn: on(24),
    assigneeId: sam,
    milestoneId: wiring,
  });
  const drywall = await task({
    title: 'Hang the drywall',
    categoryId: category(0),
    startOn: on(26),
    dueOn: on(34),
    assigneeId: null,
    milestoneId: walls,
  });
  await act(page, 'tasks.wait_for', { id: drywall, on: { type: 'milestone', id: wiring } });
  await act(page, 'projects.add_budget_line', {
    id: project,
    name: 'Wire and boxes',
    amountCents: 191500,
    milestoneId: wiring,
  });
  const workItem = async (input: object) =>
    (await act(page, 'work_items.create', { projectId: project, ...input })).id as string;
  await workItem({ title: 'Four outlets along the desk wall', taskId: circuits });
  const work = await workItem({
    title: 'Quieter sump pump',
    details: 'Look at a pump with a check valve, and whether the lid can be sealed.',
    milestoneId: wiring,
  });
  await workItem({ title: 'A window well cover' });
  await act(page, 'projects.create', {
    name: 'Finish the attic',
    status: 'on_hold',
    startedOn: on(-90),
    ownerIds: [me],
  });
  await act(page, 'ids.create', {
    memberId: me,
    type: 'passport',
    number: 'X12345678',
    expiresOn: on(50),
    issuedOn: on(-3600),
    remindMonthsBefore: 9,
    fields: { form: 'book', country: 'United States', surname: 'Alder', givenNames: 'Alex', placeOfBirth: 'Dover' },
  });
  await act(page, 'ids.create', {
    memberId: me,
    type: 'social_security',
    number: '123456789',
    fields: {},
  });
  await act(page, 'family.update_profile', {
    id: ellie,
    birthDate: on(-9 * 365),
    schoolOrWork: 'Hillcrest Elementary',
    allergies: 'Peanuts',
  });
  // Files in folders: in the library, in a purchase and in a home, and one kept in the library that shows on the home too.
  const folder = async (name: string, input: object = {}) =>
      (await act(page, 'documents.create_folder', { name, ...input })).id as string,
    file = async (name: string, input: object = {}) =>
      (
        await act(page, 'documents.upload', {
          name,
          contentBase64: Buffer.from('%PDF-1.7 made up').toString('base64'),
          ...input,
        })
      ).id as string;
  const papers = await folder('House papers'),
    policies = await folder('Insurance policies', { parentId: papers });
  // A path far longer than a phone is wide.
  let deep = await folder('Kitchen renovation appliances, cabinets and countertops 2026');
  const quote = await file('Quote_from_the_contractor_for_the_kitchen_renovation_second_round_signed.pdf', {
    folderId: deep,
  });
  for (const name of ['Quotes from the contractors', 'Cabinets and countertops', 'Second round of revisions'])
    deep = await folder(name, { parentId: deep });
  await file('Recycling calendar.pdf');
  const policy = await file('Homeowners policy.pdf', { folderId: policies, kind: 'insurance' });
  const ofHome = { for: { type: 'house', id: home } },
    closing = await folder('Closing', ofHome),
    deeds = await folder('Deeds and title', { parentId: closing });
  await act(page, 'documents.link', { id: quote, to: ofHome.for });
  await file('Lot survey.pdf', ofHome);
  await file('Closing disclosure.pdf', { folderId: closing, kind: 'closing' });
  await file('Warranty deed.pdf', { folderId: deeds, kind: 'deed' });
  await act(page, 'documents.link', { id: policy, to: ofHome.for });
  await file('Receipt.pdf', { for: { type: 'purchase', id: purchase }, kind: 'receipt' });
  await file('Quote.pdf', { for: { type: 'project', id: project } });
  // Health: made-up figures, a year of draws for two markers, a medicine that moves one, an eye exam and a question.
  const marker = async (input: object) => (await act(page, 'health.save_biomarker', input)).id as string;
  const ldl = await marker({
    key: 'ldl-c',
    name: 'LDL cholesterol',
    domain: 'blood',
    category: 'lipids',
    defaultPanel: 'Lipid panel',
    canonicalUnit: 'mg/dL',
    direction: 'lower_is_better',
    conventionalHigh: 99,
    defaultOptimalHigh: 70,
    whyItMatters: 'Carries cholesterol into artery walls.',
  });
  const vitD = await marker({
    key: 'vitamin-d',
    name: 'Vitamin D, 25-OH',
    domain: 'blood',
    category: 'vitamins_minerals',
    canonicalUnit: 'ng/mL',
    conventionalLow: 30,
    conventionalHigh: 100,
    defaultOptimalLow: 40,
    defaultOptimalHigh: 80,
  });
  const ferritin = await marker({
    key: 'ferritin',
    name: 'Ferritin',
    domain: 'blood',
    category: 'hematology',
    canonicalUnit: 'ng/mL',
    conventionalLow: 30,
    conventionalHigh: 400,
  });
  const urine = await marker({ key: 'urine-glucose', name: 'Glucose, urine', domain: 'urine', category: 'kidney' });
  const lab = (await act(page, 'health.save_provider', { name: 'Lakeside Lab', kind: 'performing_lab' })).id as string;
  let draw = '';
  for (const [i, [l, d, iron]] of [
    [138, 24, 41],
    [121, 31, 33],
    [96, 38, 26],
    [82, 45, 18],
  ].entries()) {
    draw = (
      await act(page, 'health.save_test', {
        collectedOn: on(-90 * (3 - i) - 5),
        name: 'Annual panel',
        performingLabId: lab,
        fasting: true,
      })
    ).id;
    await act(page, 'health.save_result', {
      testId: draw,
      biomarkerId: ldl,
      panel: 'Lipid panel',
      value: l,
      unit: 'mg/dL',
      refHigh: 99,
    });
    await act(page, 'health.save_result', {
      testId: draw,
      biomarkerId: vitD,
      panel: 'Vitamins',
      value: d,
      unit: 'ng/mL',
      refLow: 30,
      refHigh: 100,
    });
    await act(page, 'health.save_result', { testId: draw, biomarkerId: ferritin, value: iron, unit: 'ng/mL' });
  }
  await act(page, 'health.save_result', { testId: draw, biomarkerId: urine, valueText: 'Negative' });
  const statin = (
    await act(page, 'health.save_medication', {
      key: 'rosuvastatin',
      name: 'Rosuvastatin',
      kind: 'prescription',
      affectsBiomarkers: ['ldl-c'],
    })
  ).id as string;
  await act(page, 'health.save_course', {
    medicationId: statin,
    startedOn: on(-200),
    doseAmount: 5,
    doseUnit: 'mg',
    frequency: 'Once a day',
    dailyDose: 5,
  });
  for (const eye of ['right', 'left'])
    await act(page, 'health.save_vision', {
      eye,
      examinedOn: on(-60),
      sphere: -1.75,
      cylinder: -0.5,
      axis: 90,
      pdDistance: 63,
    });
  await act(page, 'notes.save', {
    notedOn: on(-3),
    noteType: 'question_for_doctor',
    body: 'Should the dose change now that LDL is under 90?',
    biomarkerId: ldl,
  });
  // Visits: one done, with a draw and the answer to a question, one planned with a prep sheet, and doctors from
  // Contacts, one of them archived.
  const hale = await contact({ firstName: 'Rowan', lastName: 'Hale', tags: ['medical'] });
  await act(page, 'contacts.update', {
    id: hale,
    phone: '+1 555 0140',
    website: 'https://hale.example.com',
    booking: 'https://hale.example.com/book',
  });
  const harbor = await contact({ displayName: 'Harbor Dental', kind: 'organization', tags: ['medical'] });
  // Where Hale works, with a second doctor there and someone at the desk; and a doctor whose practice nobody has set.
  const practice = await contact({
    displayName: 'Marlow Family Practice',
    kind: 'organization',
    phone: '+1 555 0150',
    booking: 'https://marlow.example.com/book',
    tags: ['medical'],
  });
  await act(page, 'contacts.add_address', {
    contactId: practice,
    street: '12 Harbor St',
    city: 'Charleston',
    region: 'SC',
    postalCode: '29401',
  });
  await act(page, 'health.set_practice', { contactId: hale, practiceId: practice, specialty: 'Family medicine' });
  const quill = await contact({ firstName: 'Marta', lastName: 'Quill', tags: ['medical'] });
  await act(page, 'health.set_practice', { contactId: quill, practiceId: practice, specialty: 'Pediatrics' });
  const desk = await contact({ firstName: 'Devon', lastName: 'Shaw' });
  await act(page, 'contacts.add_job', { contactId: desk, organizationId: practice, jobTitle: 'Office manager' });
  const eyes = await contact({ firstName: 'Kenji', lastName: 'Arden', tags: ['medical'] });
  await act(page, 'health.save_care_team', { contactId: eyes, role: 'eye_care' });
  const oldDoc = await contact({ firstName: 'Ines', lastName: 'Marsh', tags: ['medical'] });
  await act(page, 'health.save_care_team', { contactId: hale, role: 'primary_care', isPrimary: true });
  await act(page, 'health.save_care_team', { contactId: harbor, role: 'dentist' });
  const marsh = (await act(page, 'health.save_care_team', { contactId: oldDoc, role: 'specialist' })).id as string;
  await act(page, 'health.archive_care_team', { id: marsh });
  const providers = (await act(page, 'health.list_providers', {})) as { id: string; contactId: string | null }[];
  const doctor = providers.find((p) => p.contactId === hale)!.id,
    dentist = providers.find((p) => p.contactId === harbor)!.id;
  const past = (
    await act(page, 'health.save_visit', {
      visitOn: on(-5),
      kind: 'checkup',
      providerId: doctor,
      reason: 'Yearly physical',
    })
  ).id as string;
  await act(page, 'health.save_test', { collectedOn: on(-5), name: 'In-office panel', visitId: past });
  const asked = (
    await act(page, 'notes.save', {
      notedOn: on(-20),
      noteType: 'question_for_doctor',
      body: 'Is the vitamin D dose still right?',
    })
  ).id as string;
  await act(page, 'health.complete_visit', {
    id: past,
    summary: 'Lipids improving. Keep the statin. Recheck in six months.',
    answers: [{ questionId: asked, answer: 'Yes, keep 2,000 IU a day.' }],
  });
  const visit = (
    await act(page, 'health.save_visit', {
      visitOn: on(12),
      visitTime: '10:15',
      kind: 'dental',
      providerId: dentist,
      reason: 'Cleaning',
    })
  ).id as string;
  for (const [vaccine, organization, days] of [
    ['Influenza', 'Corner Pharmacy', -40],
    ['Tdap', 'Lakeside Clinic', -900],
  ] as const)
    await act(page, 'health.save_vaccine', { vaccine, organization, givenOn: on(days) });
  await act(page, 'health.save_insurance', {
    insurer: 'Example Mutual',
    groupName: 'Acme Robotics',
    planName: 'Gold Plan',
    network: 'Example PPO',
    memberName: 'ALEX EXAMPLE',
    memberPrefix: 'XYZ',
    memberNumber: '000111222',
    memberSuffix: '01',
    groupNumber: '7654321',
    planCode: '999',
    rxGroup: 'ACMERX',
    rxBin: '000001',
    rxPcn: 'Z9',
    primaryCareCents: 2500,
    preventiveCents: 0,
    specialistCents: 5000,
    urgentCareCents: 4000,
    emergencyCents: 25_000,
    deductibleIndividualInCents: 0,
    deductibleIndividualOutCents: 100_000,
    outOfPocketFamilyInCents: 600_000,
    outOfPocketFamilyOutCents: 1_200_000,
    contactLines: 'Customer service: 800-555-0100\nPharmacy: www.example.com/rx',
    claimsAddress: 'Example Mutual Claims\nP.O. Box 100\nSpringfield, IL 62701',
    printedOn: on(-300),
  });
  await seedFitness(page, me, on);
  await seedWeighIns(page, me, on);
  const lateCoffee = await seedJournal(page, me, on);
  const autos = await seedAutos(page, me, on);
  const house = await seedHouse(page, me, home, dishwasher, on);
  const { lifted, tracked, walked, bench } = seedWorkouts(me, on);
  return {
    ...autos,
    ...house,
    lateCoffee,
    lifted,
    tracked,
    walked,
    bench,
    me,
    sam,
    noah,
    ellie,
    gran,
    plumber,
    trip,
    project,
    wiring,
    circuits,
    work,
    purchase,
    dishwasher,
    home,
    first,
    draw,
    visit,
    past,
    hale,
    practice,
    papers,
    deep,
  };
}

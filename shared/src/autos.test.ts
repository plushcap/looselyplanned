import { describe, expect, it } from 'vitest';
import { byUrgency, everyText, mi, mileageOn, milesByMonth, routineDue, type RoutineRule } from './autos.ts';

const every = (n: number, unit: 'day' | 'month' = 'month') => ({ every: n, unit }),
  open = { chosenOn: null, chosenFrom: null, done: false };
const routine = (r: Partial<RoutineRule>): RoutineRule => ({
  everyMiles: null,
  repeat: null,
  onceMiles: null,
  sinceMiles: 40_000,
  sinceOn: '2026-01-01',
  ...r,
});
const car = (miles: number, today = '2026-06-01', perDay: number | null = 30) => ({
  mileage: { miles, perDay },
  today,
  remindMiles: 500,
  remindDays: 14,
});

describe('a car’s mileage', () => {
  it('is written one way everywhere', () => expect(mi(45_120)).toBe('45,120 mi'));
  const readings = [
    { readOn: '2026-03-01', miles: 11_000 },
    { readOn: '2026-01-30', miles: 10_100 },
    { readOn: '2026-01-01', miles: 9_230 },
  ];
  it('moves one typed in by hand on by its usual miles a day', () => {
    const m = mileageOn(readings, true, '2026-03-11')!;
    expect(m.perDay).toBe(30);
    expect(m).toMatchObject({ miles: 11_300, estimated: true, read: 11_000, readOn: '2026-03-01' });
  });
  it('leaves one that is read for us as it was read', () =>
    expect(mileageOn(readings, false, '2026-03-11')).toMatchObject({ miles: 11_000, estimated: false }));
  it('guesses nothing from one reading, or from two too close together', () => {
    expect(mileageOn(readings.slice(0, 1), true, '2026-05-01')).toMatchObject({ miles: 11_000, perDay: null });
    expect(mileageOn([readings[0]!, { readOn: '2026-03-03', miles: 11_500 }], true, '2026-05-01')).toMatchObject({
      miles: 11_500,
      estimated: false,
    });
  });
  it('goes by the higher of two on one day', () =>
    expect(mileageOn([{ readOn: '2026-03-01', miles: 11_050 }, ...readings], false, '2026-03-01')!.miles).toBe(11_050));
  it('stops guessing after half a year', () =>
    expect(mileageOn(readings, true, '2030-01-01')!.miles).toBe(11_000 + 30 * 180));
  it('knows nothing of a car with no readings, or of a day before the first', () => {
    expect(mileageOn([], true, '2026-01-01')).toBeNull();
    expect(mileageOn(readings, true, '2025-12-31')).toBeNull();
  });
  it('shares what was driven between two readings by the days in each month', () =>
    expect(milesByMonth(readings, 12, '2026-03-11')).toEqual([
      { month: '2026-01', miles: 930 },
      { month: '2026-02', miles: 840 },
      { month: '2026-03', miles: 0 },
    ]));
});

describe('when routine maintenance is due', () => {
  it('counts miles from when it was last done', () =>
    expect(
      routineDue(routine({ everyMiles: 5000 }), open, { miles: 42_000, doneOn: '2026-03-01' }, car(44_000)),
    ).toMatchObject({
      state: 'ok',
      dueMiles: 47_000,
      milesLeft: 3000,
      aboutOn: '2026-09-09',
      used: 0.4,
    }));
  it('counts from when it was added until it is first done', () =>
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, car(44_700))).toMatchObject({
      state: 'soon',
      dueMiles: 45_000,
    }));
  it('goes by miles or by date, whichever comes first', () => {
    const rule = routine({ everyMiles: 5000, repeat: every(6) });
    expect(routineDue(rule, open, null, car(41_000, '2026-06-25'))).toMatchObject({
      state: 'soon',
      aboutOn: '2026-07-01',
    });
    expect(routineDue(rule, open, null, car(41_000, '2026-07-02'))).toMatchObject({ state: 'late', daysLeft: -1 });
    expect(routineDue(rule, open, null, car(45_001, '2026-02-01'))).toMatchObject({
      state: 'late',
      aboutOn: '2026-02-01',
    });
  });
  it('that comes round often is quiet for half its wait', () => {
    const often = routine({ everyMiles: 400 });
    expect(routineDue(often, open, { miles: 44_000, doneOn: '2026-03-01' }, car(44_000)).state).toBe('ok');
    expect(routineDue(often, open, { miles: 44_000, doneOn: '2026-03-01' }, car(44_200)).state).toBe('soon');
  });
  it('is due, not late, on the mile itself', () =>
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, car(45_000)).state).toBe('soon'));
  it('comes once at a mileage, and is finished when done', () => {
    const once = routine({ onceMiles: 50_000 });
    expect(routineDue(once, open, null, car(49_600))).toMatchObject({ state: 'soon', dueMiles: 50_000, dueOn: null });
    // Work of long ago, written down now, isn't it: its task says.
    expect(routineDue(once, open, { miles: 20_000, doneOn: '2024-05-01' }, car(49_600)).state).toBe('soon');
    expect(routineDue(once, { chosenOn: null, chosenFrom: null, done: true }, null, car(90_000)).state).toBe('done');
  });
  it('is due soon from the day the car’s notice says', () => {
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, car(43_000)).soonOn).toBe('2026-07-21');
    const both = routine({ everyMiles: 5000, repeat: every(6) });
    expect(routineDue(both, open, null, car(41_000))).toMatchObject({ soonOn: '2026-06-17', aboutOn: '2026-07-01' });
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, car(44_800)).soonOn).toBe('2026-06-01');
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, car(41_000, '2026-06-01', null)).soonOn).toBeNull();
  });
  it('goes by the day someone chose while it counts from the same day, and only when a date alone says', () => {
    const moved = { chosenOn: '2026-07-20', chosenFrom: '2026-01-01', done: false };
    expect(routineDue(routine({ repeat: every(6) }), moved, null, car(41_000)).dueOn).toBe('2026-07-20');
    expect(routineDue(routine({ repeat: every(6), everyMiles: 9000 }), moved, null, car(41_000)).dueOn).toBe(
      '2026-07-01',
    );
    // Done again, or the date it counts from corrected: the choice was for another turn.
    const later = { miles: 41_000, doneOn: '2026-05-01' };
    expect(routineDue(routine({ repeat: every(6) }), moved, later, car(41_000)).dueOn).toBe('2026-11-01');
  });
  it('says how often it comes round', () => {
    expect(everyText({ everyMiles: 5000, repeat: null })).toBe('Every 5,000 mi');
    expect(everyText({ everyMiles: 5000, repeat: every(6) })).toBe('Every 5,000 mi or 6 months');
    expect(everyText({ everyMiles: 5000, repeat: { every: 1, unit: 'year' } })).toBe('Every 5,000 mi or year');
    expect(everyText({ everyMiles: null, repeat: every(90, 'day') })).toBe('Every 90 days');
  });
  it('waits for a mileage before it judges one by miles, and still goes by the date', () => {
    const none = { ...car(0), mileage: null };
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, none)).toMatchObject({
      state: 'ok',
      milesLeft: null,
      aboutOn: null,
    });
    expect(routineDue(routine({ everyMiles: 5000, repeat: every(1) }), open, null, none).state).toBe('late');
  });
  it('gives no date for a car that isn’t driven', () =>
    expect(routineDue(routine({ everyMiles: 5000 }), open, null, car(41_000, '2026-06-01', 0)).aboutOn).toBeNull());
  it('puts the most pressing first', () => {
    const late = routineDue(routine({ everyMiles: 1000 }), open, null, car(44_000)),
      soon = routineDue(routine({ everyMiles: 4200 }), open, null, car(44_000)),
      ok = routineDue(routine({ everyMiles: 9000 }), open, null, car(44_000)),
      done = routineDue(routine({ onceMiles: 1 }), { chosenOn: null, chosenFrom: null, done: true }, null, car(44_000));
    expect([done, ok, late, soon].toSorted(byUrgency)).toEqual([late, soon, ok, done]);
  });
});

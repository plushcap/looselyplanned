import { describe, expect, it } from 'vitest';
import { byUrgency, jobDue, mi, mileageOn, milesByMonth, type JobRule } from './autos.ts';

const job = (r: Partial<JobRule>): JobRule => ({
  everyMiles: null,
  everyMonths: null,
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

describe('when a job is due', () => {
  it('counts miles from when it was last done', () =>
    expect(jobDue(job({ everyMiles: 5000 }), { miles: 42_000, doneOn: '2026-03-01' }, car(44_000))).toMatchObject({
      state: 'ok',
      dueMiles: 47_000,
      milesLeft: 3000,
      aboutOn: '2026-09-09',
      used: 0.4,
    }));
  it('counts from when it was added until it is first done', () =>
    expect(jobDue(job({ everyMiles: 5000 }), null, car(44_700))).toMatchObject({ state: 'soon', dueMiles: 45_000 }));
  it('goes by miles or by date, whichever comes first', () => {
    const rule = job({ everyMiles: 5000, everyMonths: 6 });
    expect(jobDue(rule, null, car(41_000, '2026-06-25'))).toMatchObject({ state: 'soon', aboutOn: '2026-07-01' });
    expect(jobDue(rule, null, car(41_000, '2026-07-02'))).toMatchObject({ state: 'late', daysLeft: -1 });
    expect(jobDue(rule, null, car(45_001, '2026-02-01'))).toMatchObject({ state: 'late', aboutOn: '2026-02-01' });
  });
  it('that comes round often is quiet for half its wait', () => {
    const often = job({ everyMiles: 400 });
    expect(jobDue(often, { miles: 44_000, doneOn: '2026-03-01' }, car(44_000)).state).toBe('ok');
    expect(jobDue(often, { miles: 44_000, doneOn: '2026-03-01' }, car(44_200)).state).toBe('soon');
  });
  it('that used to come round isn’t done once by its old work', () => {
    const once = job({ onceMiles: 100_000, sinceOn: '2026-05-01' });
    expect(jobDue(once, { miles: 40_000, doneOn: '2026-03-01' }, car(44_000)).state).toBe('ok');
    expect(jobDue(once, { miles: 97_000, doneOn: '2026-03-01' }, car(98_000)).state).toBe('done');
    expect(jobDue(once, { miles: 60_000, doneOn: '2026-05-02' }, car(60_000)).state).toBe('done');
  });
  it('is due, not late, on the mile itself', () =>
    expect(jobDue(job({ everyMiles: 5000 }), null, car(45_000)).state).toBe('soon'));
  it('comes once at a mileage, and is finished when done', () => {
    const once = job({ onceMiles: 50_000 });
    expect(jobDue(once, null, car(49_600))).toMatchObject({ state: 'soon', dueMiles: 50_000, dueOn: null });
    expect(jobDue(once, { miles: 50_100, doneOn: '2026-05-01' }, car(90_000)).state).toBe('done');
  });
  it('waits for a mileage before it judges one by miles, and still goes by the date', () => {
    const none = { ...car(0), mileage: null };
    expect(jobDue(job({ everyMiles: 5000 }), null, none)).toMatchObject({
      state: 'ok',
      milesLeft: null,
      aboutOn: null,
    });
    expect(jobDue(job({ everyMiles: 5000, everyMonths: 1 }), null, none).state).toBe('late');
  });
  it('gives no date for a car that isn’t driven', () =>
    expect(jobDue(job({ everyMiles: 5000 }), null, car(41_000, '2026-06-01', 0)).aboutOn).toBeNull());
  it('puts the most pressing first', () => {
    const late = jobDue(job({ everyMiles: 1000 }), null, car(44_000)),
      soon = jobDue(job({ everyMiles: 4200 }), null, car(44_000)),
      ok = jobDue(job({ everyMiles: 9000 }), null, car(44_000)),
      done = jobDue(job({ onceMiles: 1 }), { miles: 1, doneOn: '2026-01-01' }, car(44_000));
    expect([done, ok, late, soon].toSorted(byUrgency)).toEqual([late, soon, ok, done]);
  });
});

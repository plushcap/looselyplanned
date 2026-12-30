import type { WorkoutSet } from '@lp/shared';
import { describe, expect, it } from 'vitest';
import { distanceText, figuresOf, muscleName, setText, timeText, totalText } from './workouts.ts';

const set = (s: Partial<WorkoutSet>): WorkoutSet => ({
  kind: 'normal',
  weight: null,
  reps: null,
  distanceM: null,
  seconds: null,
  rpe: null,
  count: null,
  ...s,
});
describe('a set in words', () => {
  it('says only what was recorded', () => {
    const cases: [string, Partial<WorkoutSet>, string, string][] = [
      ['weight_reps', { weight: 137.5, reps: 8 }, '137.5 × 8', '137.5 lb × 8'],
      ['bodyweight_reps', { reps: 1 }, '1', '1 rep'],
      ['bodyweight_assisted_reps', { weight: 40, reps: 6 }, '−40 × 6', '−40 lb × 6'],
      ['duration', { seconds: 90 }, '1:30', '1:30'],
      ['distance_duration', { distanceM: 5000, seconds: 3725 }, '3.11 mi in 1:02:05', '3.11 mi in 1:02:05'],
      ['short_distance_weight', { weight: 100, distanceM: 36.576 }, '100, 40 yd', '100 lb, 40 yd'],
      ['floors_duration', { count: 60, seconds: 600 }, '60 in 10:00', '60 in 10:00'],
      ['weight_reps', {}, 'Done', 'Done'],
    ];
    for (const [measure, s, short, long] of cases) {
      expect(setText(measure, set(s), 'lb')).toBe(short);
      expect(setText(measure, set(s), 'lb', true)).toBe(long);
    }
    expect(distanceText(5000, 'kg')).toBe('5.00 km');
    expect(timeText(59.6)).toBe('1:00');
  });
  it('adds an exercise up by what it has, without the warm-ups', () => {
    const warm = set({ kind: 'warmup', reps: 10 });
    expect(totalText([set({ weight: 100, reps: 5 })], 500, 'lb')).toBe('500 lb');
    expect(totalText([warm, set({ reps: 8 }), set({ reps: 7 })], 0, 'lb')).toBe('15 reps');
    expect(totalText([set({ distanceM: 1000 }), set({ distanceM: 500 })], 0, 'kg')).toBe('1.50 km');
    expect(totalText([set({ seconds: 45 })], 0, 'lb')).toBe('0:45');
    expect(totalText([warm], 0, 'lb')).toBe('');
  });
  it('names a muscle', () => {
    expect([muscleName('upper_back'), muscleName(null)]).toEqual(['Upper back', 'Other']);
  });
});
describe('what a chart can follow', () => {
  const time = (...sets: Partial<WorkoutSet>[]) => ({ sets: sets.map(set), lifted: 0, oneRepMax: null });
  it('leaves warm-ups out, and a time with nothing to show', () => {
    const [, top] = figuresOf('weight_reps', 'lb');
    expect(top!.of(time({ kind: 'warmup', weight: 200 }, { weight: 150 }))).toBe(150);
    expect(top!.of(time({ reps: 3 }))).toBeNull();
    expect(top!.text(150)).toBe('150 lb');
  });
  it('has a figure for every kind of exercise', () => {
    const s = { weight: 20, reps: 5, distanceM: 1609.344, seconds: 60 };
    const said = (m: string) => figuresOf(m, 'lb').map((f) => f.text(f.of(time(s))!));
    expect(said('weight_duration')).toEqual(['20 lb', '1:00']);
    expect(said('short_distance_weight')).toEqual(['20 lb']);
    expect(said('duration')).toEqual(['1:00']);
    expect(said('distance_duration')).toEqual(['1.00 mi', '1:00']);
    expect(said('bodyweight_assisted_reps')).toEqual(['20 lb']);
    expect(said('something_new')).toEqual(['5 reps']);
  });
});

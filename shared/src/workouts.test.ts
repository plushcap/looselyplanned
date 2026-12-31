import { describe, expect, it } from 'vitest';
import {
  bestSet,
  liftedIn,
  oneRepMax,
  sessionsOf,
  weightIn,
  type Recorded,
  type WorkoutSet,
  type WorkoutSource,
} from './workouts.ts';

const at = (source: WorkoutSource, from: string, to: string): Recorded => ({
  source,
  startedAt: new Date(`2026-12-20T${from}:00Z`),
  endedAt: new Date(`2026-12-20T${to}:00Z`),
});
const set = (weight: number | null, reps: number | null, more: Partial<WorkoutSet> = {}): WorkoutSet => ({
  kind: 'normal',
  weight,
  reps,
  distanceM: null,
  seconds: null,
  rpe: null,
  count: null,
  ...more,
});

describe('one session from several records', () => {
  it('puts the same time together, even where one started late', () => {
    const lift = at('hevy', '10:00', '11:00'),
      watch = at('whoop', '10:25', '11:02');
    expect(sessionsOf([watch, lift])).toEqual([[lift, watch]]);
  });
  it('keeps a short walk inside an hour of lifting apart, and what only touches', () => {
    const lift = at('hevy', '10:00', '11:00');
    expect(sessionsOf([lift, at('whoop', '10:00', '10:05')])).toHaveLength(2);
    expect(sessionsOf([lift, at('whoop', '11:00', '11:30')])).toHaveLength(2);
    expect(sessionsOf([lift, at('whoop', '10:50', '11:50')])).toHaveLength(2);
  });
  it('takes the closest match, one of each source', () => {
    const lift = at('hevy', '10:00', '11:00'),
      half = at('whoop', '10:00', '10:28'),
      most = at('whoop', '10:28', '11:00');
    const found = sessionsOf([half, lift, most]);
    expect(found).toHaveLength(2);
    expect(found.find((g) => g.includes(lift))).toContain(most);
  });
  it('never joins two of one source, or a record with no length', () => {
    expect(sessionsOf([at('hevy', '10:00', '11:00'), at('hevy', '10:00', '11:00')])).toHaveLength(2);
    expect(sessionsOf([at('hevy', '10:00', '10:00'), at('whoop', '10:00', '11:00')])).toHaveLength(2);
    expect(sessionsOf([])).toEqual([]);
  });
  it('stays quick when many of one source overlap', () => {
    const many = Array.from({ length: 5000 }, () => at('hevy', '10:00', '11:00')),
      start = performance.now();
    expect(sessionsOf([...many, at('whoop', '10:00', '11:00')])).toHaveLength(5000);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
describe('sets', () => {
  it('gives back the weight a person typed', () => {
    for (const lb of [2.5, 45, 62.5, 135, 141.25, 315])
      expect(weightIn(Math.round((lb / 2.2046226218) * 100) / 100, 'lb')).toBe(lb);
    expect(weightIn(62.5, 'kg')).toBe(62.5);
    expect(weightIn(61.1, 'kg')).toBe(61.1);
  });
  it('estimates one rep from several', () => {
    expect(oneRepMax(100, 1)).toBe(100);
    expect(oneRepMax(120, 10)).toBe(160);
  });
  it('finds the best set by what the exercise is measured in, never a warm-up', () => {
    expect(bestSet('weight_reps', [set(200, 5, { kind: 'warmup' }), set(100, 10), set(110, 8), set(130, 1)])).toBe(2);
    expect(bestSet('bodyweight_reps', [set(null, 8), set(null, 12), set(null, 12)])).toBe(1);
    // With a machine's help, less of it is better.
    expect(bestSet('bodyweight_assisted_reps', [set(40, 10), set(25, 6)])).toBe(1);
    expect(bestSet('duration', [set(null, null, { seconds: 60 }), set(null, null, { seconds: 90 })])).toBe(1);
    expect(bestSet('distance_duration', [set(null, null), set(null, null)])).toBe(-1);
  });
  it('adds up what was lifted', () => {
    expect(liftedIn('weight_reps', [set(45, 10, { kind: 'warmup' }), set(100, 10), set(110, 5)])).toBe(1550);
    expect(liftedIn('bodyweight_reps', [set(null, 10)])).toBe(0);
    expect(liftedIn('bodyweight_assisted_reps', [set(40, 10)])).toBe(0);
  });
});

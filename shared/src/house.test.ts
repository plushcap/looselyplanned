import { describe, expect, it } from 'vitest';
import { byDue, houseDue, showsFrom } from './house.ts';

const every = (n: number, unit: 'day' | 'month' = 'day') => ({ every: n, unit });

describe('a house’s routine maintenance', () => {
  it('shows two weeks before it is due, or half its wait when it comes round sooner', () => {
    expect(showsFrom(every(3, 'month'), '2026-06-30')).toBe('2026-06-16');
    expect(showsFrom(null, '2026-06-30')).toBe('2026-06-16');
    expect(showsFrom(every(10), '2026-06-30')).toBe('2026-06-25');
    expect(showsFrom(every(1), '2026-06-30')).toBe('2026-06-30');
    // From a Saturday the second Monday on is 9 days, and from a Monday 14.
    const mondays = { unit: 'week' as const, every: 2, weekday: 1 };
    expect(showsFrom(mondays, '2026-06-27')).toBe('2026-06-23');
    expect(showsFrom(mondays, '2026-06-29')).toBe('2026-06-22');
    expect(showsFrom({ unit: 'year', every: 365 }, '9999-12-31')).toBe('9999-12-17');
  });
  it('is on track, then soon, then late', () => {
    const at = (today: string, startOn: string | null = null) =>
      houseDue({ dueOn: '2026-04-11', startOn, done: false }, '2026-01-01', today);
    expect(at('2026-02-20')).toEqual({ state: 'ok', daysLeft: 50, used: 0.5 });
    expect(at('2026-03-28')).toMatchObject({ state: 'soon', daysLeft: 14 });
    expect(at('2026-03-28', '2026-04-01')).toMatchObject({ state: 'ok' });
    expect(at('2026-04-11')).toMatchObject({ state: 'soon', daysLeft: 0, used: 1 });
    expect(at('2026-04-12')).toMatchObject({ state: 'late', daysLeft: -1 });
    // Done on a day still to come, it has used none of its wait.
    expect(at('2025-12-30').used).toBe(0);
  });
  it('that won’t come back, or has no day, has nothing left to count', () => {
    const task = { dueOn: '2026-04-11', startOn: null };
    expect(houseDue({ ...task, done: true }, '2026-01-01', '2026-05-01')).toEqual({
      state: 'done',
      daysLeft: null,
      used: 1,
    });
    expect(houseDue({ ...task, dueOn: null, done: false }, '2026-01-01', '2026-05-01')).toEqual({
      state: 'ok',
      daysLeft: null,
      used: 0,
    });
  });
  it('is in order of what presses most', () => {
    const list = [
      { state: 'done' as const, daysLeft: null },
      { state: 'ok' as const, daysLeft: null },
      { state: 'ok' as const, daysLeft: 40 },
      { state: 'late' as const, daysLeft: -3 },
    ];
    expect(list.toSorted(byDue).map((x) => x.daysLeft ?? x.state)).toEqual([-3, 40, 'ok', 'done']);
    expect(byDue(list[1]!, list[1]!)).toBe(0);
  });
});

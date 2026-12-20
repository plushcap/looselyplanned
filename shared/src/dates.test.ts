import { describe, expect, it } from 'vitest';
import { addMonths, dateIn, daysBetween, isDate, nextOccurrence } from './dates.ts';
import { describeRepeat, nextDate, previewDates } from './repeat.ts';

describe('dates', () => {
  it('keeps to the last day of short months', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-12-31', 2)).toBe('2027-02-28');
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15');
  });
  it('counts days across a clock change', () => expect(daysBetween('2026-03-07', '2026-03-09')).toBe(2));
  it('finds the next birthday, today included, with February 29 on the 28th', () => {
    expect(nextOccurrence(12, 19, '2026-12-19')).toBe('2026-12-19');
    expect(nextOccurrence(12, 18, '2026-12-19')).toBe('2027-12-18');
    expect(nextOccurrence(2, 29, '2026-12-19')).toBe('2027-02-28');
    expect(dateIn(2028, 2, 29)).toBe('2028-02-29');
  });
  it('refuses dates that don’t exist', () => {
    expect(isDate('2026-02-29')).toBe(false);
    expect(isDate('2028-02-29')).toBe(true);
    expect(isDate('2026-13-01')).toBe(false);
  });
});
describe('repeats', () => {
  it('returns to day 31 after a short month', () =>
    expect(previewDates({ unit: 'month', every: 1, day: 31 }, '2026-01-31')).toEqual([
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]));
  it('is always after the date it counts from', () => {
    for (const unit of ['day', 'week', 'month', 'year'] as const)
      for (const every of [1, 3])
        for (const from of ['2026-01-31', '2028-02-29', '2026-12-31'])
          expect(nextDate({ unit, every }, from) > from).toBe(true);
  });
  it('lands on the weekday', () => {
    expect(nextDate({ unit: 'week', every: 1, weekday: 1 }, '2026-12-19')).toBe('2026-12-21');
    expect(nextDate({ unit: 'week', every: 2, weekday: 6 }, '2026-12-19')).toBe('2027-01-02');
  });
  it('stops at its end date', () =>
    expect(previewDates({ unit: 'week', every: 1 }, '2026-12-19', 3, '2026-12-30')).toEqual(['2026-12-26']));
  it('reads as words', () => {
    expect(describeRepeat({ unit: 'month', every: 3, day: 1 })).toBe('Every 3 months on day 1');
    expect(describeRepeat(null)).toBe('Never');
  });
});

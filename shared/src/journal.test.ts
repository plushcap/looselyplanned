import { describe, expect, it } from 'vitest';
import { compareDays, hoursOf, isOffset, moreFrom, offsetText, stepOf, usual } from './journal.ts';

describe('compareDays', () => {
  it('says nothing with too few days on either side', () => {
    expect(compareDays([50, 51, 52, 53], [60, 61, 62, 63, 64])).toEqual({
      withDays: 4,
      withoutDays: 5,
      with: null,
      without: null,
      difference: null,
      clear: false,
    });
  });
  it('tells a difference that stands out from one that days vary by anyway', () => {
    const c = compareDays([40, 42, 41, 43, 39, 41], [60, 62, 61, 59, 63, 61]);
    expect(c).toMatchObject({ with: 41, without: 61, difference: -20, clear: true });
    expect(compareDays([30, 70, 45, 62, 38], [35, 75, 50, 60, 41]).clear).toBe(false);
  });
  it('shows a difference that fits the averages beside it', () => {
    const c = compareDays([50, 50, 51, 51, 50.4], [52, 52, 53, 53, 52.6]);
    expect(c.difference).toBe(c.with! - c.without!);
  });
  it('calls two averages that round to the same number no difference', () => {
    expect(compareDays([50, 50, 50, 50, 50], [50.2, 50.2, 50.2, 50.2, 50.2]).clear).toBe(false);
  });
});

describe('moreFrom', () => {
  it('divides at the lowest step no more than half the days reach', () => {
    expect(moreFrom([0, 1, 2, 3, 4], [0, 1, 2, 2, 3, 3])).toBe(3);
    expect(moreFrom([1, 2, 3, 4, 5], [1, 1, 1, 2])).toBe(2);
    expect(moreFrom([1, 2, 3, 4, 5], [5, 5, 5])).toBe(5);
  });
});

describe('stepOf', () => {
  it('takes the steps, and more than the last only when it is open', () => {
    expect(stepOf(3, [0, 1, 2, 3, 4], false)).toBe(3);
    expect(stepOf(7, [0, 1, 2, 3, 4], true)).toBe(4);
    expect(stepOf(7, [0, 1, 2, 3, 4], false)).toBeNull();
    expect(stepOf(5, [0, 4, 6, 8, 10], true)).toBeNull();
  });
});

describe('an offset', () => {
  it('is read as people type it, and shown as a clock would say it', () => {
    expect(['6', ' 10.5 ', '10,5', '10:30', '5:45', '0'].map(hoursOf)).toEqual([6, 10.5, 10.5, 10.5, 5.75, 0]);
    expect(['', '-3', 'six', '5:75', '1.234'].map(hoursOf)).toEqual([null, null, null, null, null]);
    expect([0, 6, -3, 10.5, -0.75].map(offsetText)).toEqual(['0', '+6', '−3', '+10:30', '−0:45']);
  });
  it('goes by the quarter hour, no further than clocks do', () => {
    expect([-14, -3, 5.75, 14].every(isOffset)).toBe(true);
    expect([15, -14.25, 5.1].some(isOffset)).toBe(false);
  });
});

describe('usual', () => {
  it('is the most common, the latest of a tie', () => {
    expect(usual([])).toBeNull();
    expect(usual([2, 2, 3])).toBe(2);
    expect(usual([2, 3])).toBe(3);
    expect(usual([3, 2, 3, 2])).toBe(2);
  });
});

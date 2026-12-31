import { describe, expect, it } from 'vitest';
import { dateRange, dueText, fromCents, initials, ordinal, toCents, timeOfDay } from './format.ts';

describe('format', () => {
  it('reads money without rounding', () => {
    expect([toCents('1,234.5'), toCents('$0.29'), toCents('.5'), toCents(''), toCents('19.99')]).toEqual([
      123450,
      29,
      50,
      null,
      1999,
    ]);
    for (const bad of ['abc', '1.234', '1,23', '-5', '.']) expect(() => toCents(bad), bad).toThrow();
    expect(fromCents(5)).toBe('0.05');
  });
  it('says dates the short way', () => {
    expect(dueText('2026-12-19', '2026-12-19')).toBe('Today');
    expect(dueText('2026-12-25', '2026-12-19')).toBe('Fri, Dec 25');
    expect(dueText('2027-01-10', '2026-12-19')).toBe('Jan 10');
    expect(dateRange('2027-03-14', '2027-03-18', '2026-12-19')).toBe('Mar 14–18');
  });
  it('says a time where it was, or here where this browser doesn’t know the zone', () => {
    const at = '2026-12-19T15:30:00Z';
    expect(timeOfDay(at, 'Asia/Tokyo')).toMatch(/^12:30\sAM$/);
    expect(timeOfDay(at, 'Not/AZone')).toBe(timeOfDay(at));
  });
  it('makes initials and ordinals', () => {
    expect([initials('Dr. Alan Brooks'), initials('Mike and Dana Ruiz'), initials('Josh'), initials('')]).toEqual([
      'AB',
      'MD',
      'J',
      '?',
    ]);
    expect([1, 2, 3, 11, 22, 25].map(ordinal)).toEqual(['1st', '2nd', '3rd', '11th', '22nd', '25th']);
  });
});

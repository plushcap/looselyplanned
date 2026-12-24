import { describe, expect, it } from 'vitest';
import { ahead, byDue, compare, dueGroup, endOfWeek, rowsFor } from './days.ts';

const today = '2026-12-23'; // A Wednesday.
describe('due dates', () => {
  it('ends a week on Sunday, a Sunday’s own included', () => {
    expect(endOfWeek(today)).toBe('2026-12-27');
    expect(endOfWeek('2026-12-27')).toBe('2026-12-27');
    expect(endOfWeek('2026-12-28')).toBe('2027-01-03');
  });
  it('puts each date under one heading', () => {
    expect(
      ['2026-12-22', today, '2026-12-27', '2026-12-28', '2027-01-03', '2027-01-04', null].map((d) =>
        dueGroup(d, today),
      ),
    ).toEqual(['Overdue', 'Today', 'This week', 'Next week', 'Next week', 'Later', 'No date']);
  });
  it('leaves out empty headings and keeps the order within one', () => {
    const items = [{ dueOn: null }, { dueOn: '2027-02-01' }, { dueOn: '2027-01-20' }];
    expect(byDue(items, today)).toEqual([
      ['Later', [items[1], items[2]]],
      ['No date', [items[0]]],
    ]);
  });
});
describe('what is ahead', () => {
  it('lists a trip under way from today, and drops what is over or too far', () => {
    const trip = { on: '2026-12-20', until: '2026-12-26' };
    expect(
      ahead(
        [trip, { on: '2026-12-22', until: null }, { on: '2027-01-06', until: null }, { on: '2027-01-05', until: null }],
        today,
        '2027-01-05',
      ),
    ).toEqual([
      { ...trip, on: today },
      { on: '2027-01-05', until: null },
    ]);
  });
});
it('gives overlapping bars rows of their own, and uses a row again', () => {
  expect(
    rowsFor([
      { from: 0, to: 3 },
      { from: 2, to: 5 },
      { from: 4, to: 6 },
      { from: 6, to: 8 },
    ]),
  ).toEqual([0, 1, 0, 1]);
});
it('sorts a column either way, with what is missing last', () => {
  const sort = (down: boolean) => [10, null, 9].sort((a, b) => compare(a, b, down));
  expect(sort(false)).toEqual([9, 10, null]);
  expect(sort(true)).toEqual([10, 9, null]);
  expect(['b', '', 'A'].sort((a, b) => compare(a, b, false))).toEqual(['A', 'b', '']);
});

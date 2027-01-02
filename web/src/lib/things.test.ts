import type { RoutineDue } from '@lp/shared';
import { describe, expect, it } from 'vitest';
import { carPath, milesOf } from './autos.ts';
import { changed } from './changed.ts';
import {
  about,
  costOf,
  costOfAll,
  isVideo,
  leftText,
  rhythm,
  seriesOf,
  siteOf,
  thingPath,
  type Line,
} from './things.ts';

const due = (d: Partial<RoutineDue>): RoutineDue => ({
  state: 'ok',
  dueMiles: null,
  dueOn: null,
  milesLeft: null,
  daysLeft: null,
  aboutOn: null,
  soonOn: null,
  used: 0,
  ...d,
});
describe('upkeep in words', () => {
  it('say how often they come round', () => {
    const r = { everyMiles: null, repeat: null, onceMiles: null };
    expect(rhythm({ ...r, everyMiles: 5000, repeat: { every: 6, unit: 'month' } })).toBe('Every 5,000 mi or 6 months');
    expect(rhythm({ ...r, repeat: { every: 3, unit: 'year' } })).toBe('Every 3 years');
    expect(rhythm({ ...r, onceMiles: 50_000 })).toBe('Once, at 50,000 mi');
  });
  it('say what is left, by whichever comes first', () => {
    expect(leftText(due({ milesLeft: 420, daysLeft: 90, dueOn: '2027-03-30', aboutOn: '2027-01-15' }))).toBe(
      '420 mi left',
    );
    expect(leftText(due({ milesLeft: 4200, daysLeft: 1, dueOn: '2026-12-31', aboutOn: '2026-12-31' }))).toBe(
      '1 day left',
    );
    expect(leftText(due({ milesLeft: -1500 }))).toBe('1,500 mi over');
    expect(leftText(due({ milesLeft: 0 }))).toBe('Due now');
    expect(leftText(due({ milesLeft: null, dueMiles: 9000 }))).toBe('No mileage yet');
    expect(leftText(due({}))).toBe('No date');
    expect(leftText(due({ state: 'late', daysLeft: -19 }))).toBe('19 days over');
    expect(leftText(due({ state: 'soon', daysLeft: 0 }))).toBe('Due today');
    expect(leftText(due({ state: 'done' }))).toBe('Done');
  });
  it('say whether a mileage is a guess', () => {
    const m = { miles: 61_480, estimated: false, readOn: '2026-12-30', read: 61_480, perDay: null };
    expect(milesOf(m)).toBe('61,480 mi');
    expect(milesOf({ ...m, estimated: true })).toBe('About 61,480 mi');
    expect(milesOf(null)).toBe('No mileage yet');
    expect(about({ miles: 5000, milesGuessed: true })).toBe('About 5,000 mi');
    expect(about({ miles: 5000, milesGuessed: false })).toBe('5,000 mi');
  });
});
describe('the history', () => {
  const line = (id: string, more: object): Line =>
    ({ id, jobs: [], other: '', purchases: [], costCents: null, ...more }) as unknown as Line;
  it('counts a bill for several jobs once, and a typed cost only without one', () => {
    const bill = { id: 'p', name: 'Plumber', priceCents: 20_000, viaTask: true },
      a = line('a', { purchases: [bill], costCents: 500 }),
      b = line('b', { purchases: [bill, { ...bill, id: 'q', priceCents: 1000 }] }),
      c = line('c', { costCents: 300 }),
      unpriced = line('d', { purchases: [{ ...bill, id: 'r', priceCents: null }], costCents: 70 });
    expect([a, b, c, unpriced, line('e', {})].map(costOf)).toEqual([20_000, 21_000, 300, 70, null]);
    expect(costOfAll([a, b, c, unpriced])).toBe(21_370);
  });
  it('puts together what came round, and leaves the rest as it was done', () => {
    const job = { routineId: 'r', taskId: 't', name: 'Filter' };
    const list = [
      line('a', { jobs: [job] }),
      line('b', { jobs: [{ ...job, routineId: null, name: 'Drain' }] }),
      line('c', { jobs: [job], other: 'and the belt' }),
      line('d', { jobs: [job] }),
    ];
    expect(seriesOf(list).map((s) => [s.name, s.lines.map((l) => l.id)])).toEqual([
      ['Filter', ['a', 'd']],
      ['Drain', ['b']],
      ['Filter, and the belt', ['c']],
    ]);
  });
});
describe('links', () => {
  it('are named by their site', () => {
    expect(siteOf('https://www.walmart.com/ip/1')).toBe('walmart.com');
    expect(siteOf('nonsense')).toBe('nonsense');
    expect(isVideo('https://www.youtube.com/watch?v=x')).toBe(true);
    expect(isVideo('https://youtu.be/x')).toBe(true);
    expect(isVideo('https://notyoutube.com/x')).toBe(false);
  });
  it('to a page name its tab and what is open in it', () => {
    expect(carPath('a')).toBe('/autos/a');
    expect(carPath('a', 'maintenance', 'b')).toBe('/autos/a/maintenance/b');
    expect(thingPath('stuff', 'a')).toBe('/stuff/a');
  });
});

describe('what a form sends', () => {
  it('is only what differs from how it was opened', () =>
    expect(
      changed({ name: 'A', notes: null, stores: [{ url: 'x' }] }, { name: 'B', notes: '', stores: [{ url: 'x' }] }),
    ).toEqual({
      name: 'B',
    }));
});

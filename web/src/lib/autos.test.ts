import type { RoutineDue } from '@lp/shared';
import { describe, expect, it } from 'vitest';
import { about, carPath, isVideo, leftText, milesOf, rhythm, siteOf, toUrl } from './autos.ts';
import { changed } from './changed.ts';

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
describe('a car’s routine maintenance in words', () => {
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
    expect(leftText(due({}))).toBe('No mileage yet');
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
describe('links', () => {
  it('are named by their site, and take their https when it is left out', () => {
    expect(siteOf('https://www.walmart.com/ip/1')).toBe('walmart.com');
    expect(siteOf('nonsense')).toBe('nonsense');
    expect(isVideo('https://www.youtube.com/watch?v=x')).toBe(true);
    expect(isVideo('https://youtu.be/x')).toBe(true);
    expect(isVideo('https://notyoutube.com/x')).toBe(false);
    expect(toUrl(' amazon.com/dp/1 ')).toBe('https://amazon.com/dp/1');
    expect(toUrl('http://a.test')).toBe('http://a.test');
    expect(toUrl('javascript:alert(1)')).toBe('javascript:alert(1)');
    expect(toUrl('')).toBe('');
  });
  it('to a car name its tab and what is open in it', () => {
    expect(carPath('a')).toBe('/autos/a');
    expect(carPath('a', 'maintenance', 'b')).toBe('/autos/a/maintenance/b');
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

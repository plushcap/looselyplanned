import { describe, expect, it } from 'vitest';
import { syncIsDue, type SyncSchedule } from './sync-schedule.ts';

const NY = 'America/New_York';
const due = (s: Partial<SyncSchedule>, last: string | null, now: string, zone = NY) =>
  syncIsDue({ everyMinutes: null, times: [], ...s }, last ? new Date(last) : null, new Date(now), zone);

describe('syncIsDue', () => {
  it('is due when nothing was read yet', () => {
    expect(due({ times: ['07:00'] }, null, '2026-12-10T05:00:00Z')).toBe(true);
  });
  it('counts an interval from the last read, on the tick nearest to it', () => {
    const every = { everyMinutes: 180 };
    expect(due(every, '2026-12-10T12:00:00Z', '2026-12-10T14:58:00Z')).toBe(false);
    expect(due(every, '2026-12-10T12:00:00Z', '2026-12-10T14:59:30Z')).toBe(true);
  });
  it('reads at a set time of the household’s day, once', () => {
    const at = { times: ['07:00', '21:30'] };
    // 7:00 in New York is 12:00 UTC in December.
    expect(due(at, '2026-12-10T03:00:00Z', '2026-12-10T11:59:00Z')).toBe(false);
    expect(due(at, '2026-12-10T03:00:00Z', '2026-12-10T12:00:10Z')).toBe(true);
    expect(due(at, '2026-12-10T12:00:10Z', '2026-12-10T12:01:10Z')).toBe(false);
    expect(due(at, '2026-12-10T12:00:10Z', '2026-12-11T02:30:00Z')).toBe(true);
    expect(due(at, '2026-12-10T12:00:10Z', '2026-12-10T12:01:10Z', 'UTC')).toBe(false);
  });
  it('catches up on a time that passed while the server was off, yesterday’s last included', () => {
    const at = { times: ['07:00', '21:30'] };
    expect(due(at, '2026-12-10T12:00:10Z', '2026-12-10T19:00:00Z')).toBe(false);
    expect(due(at, '2026-12-10T12:00:10Z', '2026-12-11T06:00:00Z')).toBe(true);
    expect(due(at, '2026-12-01T12:00:10Z', '2026-12-10T19:00:00Z')).toBe(true);
  });
  it('goes by whichever comes first when there are both', () => {
    const both = { everyMinutes: 720, times: ['07:00'] };
    expect(due(both, '2026-12-10T11:00:00Z', '2026-12-10T12:00:00Z')).toBe(true);
    expect(due(both, '2026-12-10T12:00:00Z', '2026-12-10T20:00:00Z')).toBe(false);
    expect(due(both, '2026-12-10T12:00:00Z', '2026-12-11T00:00:00Z')).toBe(true);
  });
  it('reads just after a time the clocks skip, and once at one they repeat', () => {
    const at = { times: ['02:30'] };
    // March 8, 2026: 1:59 EST (06:59 UTC) is followed by 3:00 EDT.
    expect(due(at, '2026-03-07T12:00:00Z', '2026-03-08T06:59:00Z')).toBe(false);
    expect(due(at, '2026-03-07T12:00:00Z', '2026-03-08T07:00:00Z')).toBe(true);
    // November 1, 2026: 1:30 comes at 05:30 UTC and again at 06:30 UTC.
    const early = { times: ['01:30'] };
    expect(due(early, '2026-10-31T12:00:00Z', '2026-11-01T05:30:00Z')).toBe(true);
    for (const now of ['2026-11-01T06:00:00Z', '2026-11-01T06:30:00Z', '2026-11-01T07:00:00Z'])
      expect(due(early, '2026-11-01T05:30:10Z', now)).toBe(false);
  });
});

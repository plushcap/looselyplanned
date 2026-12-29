import { addDays } from './dates.ts';

/** When a tracker is read by itself: every so many minutes, at set times of the household's day, or both. */
export interface SyncSchedule {
  /** Null when it is only read at set times. */
  everyMinutes: number | null;
  /** 'HH:MM', in order, each once. */
  times: string[];
}
export const SYNC_EVERY = [30, 60, 120, 180, 240, 360, 480, 720, 1440] as const;
export const SYNC_TIMES_MAX = 6;

/** 'YYYY-MM-DD HH:MM' on the clock of a time zone. */
const wallClock = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(at);

/**
 * Whether a read is due, given the last one. A set time that passed while the server was off counts, once.
 * Set times are compared as the clock shows them: one the clocks skip in spring comes just after, and one they repeat in
 * autumn comes once.
 */
export function syncIsDue(s: SyncSchedule, last: Date | null, now: Date, timeZone: string): boolean {
  if (!last) return true;
  // A minute early rather than late: the job clock ticks each minute, and would else drift by one every time.
  if (s.everyMinutes !== null && last.getTime() < now.getTime() - (s.everyMinutes - 1) * 60_000) return true;
  if (!s.times.length) return false;
  const clock = wallClock(now, timeZone),
    today = clock.slice(0, 10),
    passed = s.times.filter((t) => t <= clock.slice(11)).at(-1);
  const latest = passed ? `${today} ${passed}` : `${addDays(today, -1)} ${s.times.at(-1)!}`;
  return wallClock(last, timeZone) < latest;
}

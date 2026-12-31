/** Calendar dates are 'YYYY-MM-DD' text, worked on in UTC so no time zone can move them. */
const DAY = 86_400_000;
/** The days the app takes. */
export const FIRST_DAY = '1800-01-01';
export const LAST_DAY = '2200-12-31';
export const toUtc = (d: string): Date => new Date(`${d}T00:00:00Z`);
export const fromUtc = (d: Date): string => d.toISOString().slice(0, 10);
export const addDays = (d: string, n: number): string => fromUtc(new Date(toUtc(d).getTime() + n * DAY));
export const daysBetween = (from: string, to: string): number =>
  Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / DAY);
export const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();
export const isDate = (d: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(toUtc(d).getTime()) && fromUtc(toUtc(d)) === d;
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
/** February 29 becomes February 28 in other years. */
export const dateIn = (year: number, month: number, day: number): string =>
  `${pad(year, 4)}-${pad(month)}-${pad(Math.min(day, daysInMonth(year, month)))}`;
export function addMonths(d: string, n: number, day = Number(d.slice(8))): string {
  const total = Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1 + n;
  return dateIn(Math.floor(total / 12), (total % 12) + 1, day);
}
/** The next time a month and day come round, today included. */
export function nextOccurrence(month: number, day: number, today: string): string {
  const year = Number(today.slice(0, 4));
  const thisYear = dateIn(year, month, day);
  return thisYear >= today ? thisYear : dateIn(year + 1, month, day);
}

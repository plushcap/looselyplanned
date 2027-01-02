import { addDays, daysBetween, toUtc } from '@lp/shared';

const fmt = (o: Intl.DateTimeFormatOptions) => {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...o });
  return (d: string) => f.format(toUtc(d));
};
const weekdayDay = fmt({ weekday: 'short', month: 'short', day: 'numeric' }),
  monthDay = fmt({ month: 'short', day: 'numeric' }),
  full = fmt({ month: 'short', day: 'numeric', year: 'numeric' });
export const longDay = fmt({ weekday: 'long', month: 'short', day: 'numeric' });
/** Short, with its weekday: "Wed, Dec 30". */
export const dayAndDate = (d: string, today: string): string => `${longDay(d).slice(0, 3)}, ${shortDate(d, today)}`;
/** The time of a moment, in this device's time zone unless another is given. */
export function timeOfDay(iso: string, timeZone?: string | null): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeStyle: 'short', ...(timeZone && { timeZone }) }).format(
      new Date(iso),
    );
  } catch (err) {
    // A zone newer than this browser, or written in a way it doesn't know.
    if (!timeZone) throw err;
    return timeOfDay(iso);
  }
}
export const weekday = fmt({ weekday: 'long' });
export const monthName = fmt({ month: 'long', year: 'numeric' });
export const fullDate = (d: string | null | undefined): string => (d ? full(d) : 'None');
/** Short, with the year only when it isn't this one. */
export const shortDate = (d: string, today: string): string =>
  d.slice(0, 4) === today.slice(0, 4) || Math.abs(daysBetween(today, d)) < 180 ? monthDay(d) : full(d);
export function dueText(d: string | null, today: string): string {
  if (!d) return 'No date';
  if (d === today) return 'Today';
  if (d === addDays(today, 1)) return 'Tomorrow';
  const n = daysBetween(today, d);
  return n > 0 && n < 7 ? weekdayDay(d) : shortDate(d, today);
}
export const inDays = (n: number): string =>
  n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n < 0 ? `${-n} days ago` : `in ${n} days`;
export function dateRange(a: string | null, b: string | null, today: string): string {
  if (!a) return 'No dates yet';
  if (!b || a === b) return shortDate(a, today);
  return a.slice(0, 7) === b.slice(0, 7)
    ? `${monthDay(a)}–${Number(b.slice(8))}${a.slice(0, 4) === today.slice(0, 4) || (daysBetween(today, a) < 180 && a > today) ? '' : `, ${a.slice(0, 4)}`}`
    : `${shortDate(a, today)} – ${shortDate(b, today)}`;
}
export const money = (cents: number | null | undefined): string =>
  cents === null || cents === undefined
    ? 'None'
    : new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: cents % 100 ? 2 : 0,
      }).format(cents / 100);
export const clock = (t: string): string => {
  const [h, m] = t.split(':').map(Number) as [number, number];
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
export const fileSize = (n: number): string =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${Math.round(n / 1024)} KB`
      : n < 1073741824
        ? `${(n / 1048576).toFixed(1)} MB`
        : `${(n / 1073741824).toFixed(1)} GB`;
export const fileType = (mime: string): string =>
  ({ 'application/pdf': 'PDF', 'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/webp': 'WebP', 'text/plain': 'Text' })[
    mime
  ] ?? (mime.split('/')[1] ?? 'File').split('.').pop()!.toUpperCase().slice(0, 12);
/** A moment, in this device's time zone. */
export function ago(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const d = new Date(iso),
    min = Math.round((Date.now() - d.getTime()) / 60_000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.round(min / 60)} h ago`;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    ...(min > 300 * 1440 ? { year: 'numeric' } : {}),
  }).format(d);
}
export const moment = (iso: string): string =>
  new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
export const initials = (name: string): string => {
  const w = name
    .replace(/^(dr|mr|mrs|ms)\.?\s+/i, '')
    .split(/\s+/)
    .filter((x) => /^[\p{L}\p{N}]/u.test(x) && x !== 'and');
  return ((w[0]?.[0] ?? '?') + (w.length > 1 ? w[1]![0]! : '')).toUpperCase();
};
export const ordinal = (n: number): string =>
  `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`;
/** Dollars as typed, to whole cents, without floating point. */
export function toCents(text: string): number | null {
  const m = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!text.trim()) return null;
  if (!m || (!m[1] && !m[2])) throw new Error('Enter an amount like 49.95.');
  return Number((m[1] ?? '0').replaceAll(',', '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}
export const fromCents = (n: number | null | undefined): string =>
  n === null || n === undefined ? '' : `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;
/** “Dec 31 · in 12 days”, or just “Today”. */
export const dueIn = (d: string, days: number, today: string): string =>
  Math.abs(days) <= 1 ? inDays(days).replace(/^./, (c) => c.toUpperCase()) : `${shortDate(d, today)} · ${inDays(days)}`;

/** “One, two and three.” */
export const listed = (words: string[]): string => new Intl.ListFormat('en-US').format(words);

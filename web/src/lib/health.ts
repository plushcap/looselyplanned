import { addDays, average, daysBetween, type DayValue } from '@lp/shared';
import { fullDate } from './format.ts';

// What the Healthcare pages and the contact form both say about a health record.

/** A stored value's label, or the value itself when the list has none for it. */
export const label = (o: Record<string, string>, v: string): string => o[v] ?? v;
export const opts = (o: Record<string, string>) => Object.entries(o) as [string, string][];
export const VISIBILITY: [string, string][] = [
  ['person_and_adults', 'The person and the adults'],
  ['adults', 'Adults only'],
  ['everyone', 'Everyone with health access'],
  ['only_me', 'Only me'],
];
/** A line from the back of an insurance card, "Customer service: 800-555-0100", with a link for a number or a website. */
export function contactLine(line: string): { name: string; value: string; href: string | null } {
  // The first colon that isn't a website's own.
  const at = line.search(/:(?!\/\/)/),
    name = at < 0 ? '' : line.slice(0, at).trim(),
    value = (at < 0 ? line : line.slice(at + 1)).trim();
  // "800-555-CARE (2273) ext. 5" is dialed by its capitals' keys, without the digits that spell them again or the
  // extension. Only what has a phone number's length is one: hours, dates and addresses aren't.
  const number = value.replace(/\s*(?:ext\.?|x)\s*\d+$/i, '').replace(/\s*\(\d+\)$/, ''),
    dial = number
      .replace(/[A-Z]/g, (c) => '22233344455566677778889999'[c.charCodeAt(0) - 65]!)
      .replace(/[\s().-]/g, '');
  const phone = /^[+(]?\d/.test(number) && !/\s[A-Z]/.test(number) && /^(?:[2-9]11|1?\d{10}|\+\d{8,15})$/.test(dial),
    site = /^(?:https?:\/\/)?((?:[a-z\d-]+\.)+[a-z]{2,}(?:\/\S*)?)$/i.exec(value);
  return { name, value, href: phone ? `tel:${dial}` : site ? `https://${site[1]}` : null };
}

/** A number to one decimal, and a large one whole. */
export const number = (v: number): string =>
  Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : String(Math.round(v * 10) / 10);
/** A tracker's value with its unit. Minutes read as hours and minutes: 412 is "6 h 52 min". A weight keeps its tenth, as a scale shows it. */
export function valueOf(v: number, unit: string | null): string {
  if (unit === 'min' && Math.round(v) >= 60) return `${Math.floor(Math.round(v) / 60)} h ${Math.round(v) % 60} min`;
  if (!unit || unit === 'score') return number(v);
  if (unit === '%') return `${number(v)}%`;
  if (unit === 'lb' || unit === 'kg') return `${v.toFixed(1)} ${unit}`;
  if (unit === 'years') return `${number(v)} ${number(v) === '1' ? 'year' : unit}`;
  return `${number(v)} ${{ C: '°C', F: '°F' }[unit] ?? unit}`;
}
/** Each day with the average of the week that ends on it, so a trend shows through the day-to-day noise. */
export const trailingWeek = (days: readonly DayValue[]): DayValue[] =>
  days.map((d, i) => ({
    on: d.on,
    value: average(
      days
        .slice(Math.max(0, i - 6), i + 1)
        .filter((x) => x.on > addDays(d.on, -7))
        .map((x) => x.value),
    ),
  }));
/**
 * How much something changed over the days given: the average of the last week measured against the first's, as two
 * single weigh-ins would compare two days' water. Null where there aren't two days a week apart.
 */
export function change(days: readonly DayValue[]): { to: number; by: number } | null {
  const first = days[0]?.on,
    last = days.at(-1)?.on;
  if (!first || !last || daysBetween(first, last) < 7) return null;
  const mean = (list: readonly DayValue[]) => average(list.map((d) => d.value)),
    to = mean(days.filter((d) => d.on > addDays(last, -7)));
  return { to, by: to - mean(days.filter((d) => d.on < addDays(first, 7))) };
}
/** Whether a marker is measured now and then, such as a weight typed in by hand, and not by something worn each day. */
export function isSparse(days: readonly DayValue[]): boolean {
  const gaps = days
    .slice(1)
    .map((d, i) => daysBetween(days[i]!.on, d.on))
    .sort((a, b) => a - b);
  return days.length < 8 || gaps[Math.floor(gaps.length / 2)]! > 7;
}
/** A break in the line wherever more than two weeks went by with nothing measured. */
export const withBreaks = (days: readonly DayValue[]): { on: string; value: number | null }[] =>
  days.flatMap((d, i) =>
    i && daysBetween(days[i - 1]!.on, d.on) > 14 ? [{ on: addDays(days[i - 1]!.on, 1), value: null }, d] : [d],
  );
/** Every slot from the first day to the last, `step` days apart, so a missing one leaves its space. */
export function slots(first: string, last: string, step: number): string[] {
  return Array.from({ length: Math.floor(daysBetween(first, last) / step) + 1 }, (_, i) => addDays(first, i * step));
}
/** Round steps for an axis from zero, at most five of them. */
export function axisFromZero(max: number, steps: readonly number[]): number[] {
  const step = steps.find((s) => max / s <= 5) ?? 10 ** Math.ceil(Math.log10(max / 5));
  return Array.from({ length: Math.max(1, Math.ceil(max / step)) + 1 }, (_, i) => i * step);
}
/** Days to name under a chart, evenly spread and in from its ends, where a label would be cut off. */
export function dayTicks(first: string, last: string, count: number): string[] {
  const span = daysBetween(first, last);
  return [...new Set(Array.from({ length: count }, (_, i) => addDays(first, Math.round((span * (i + 0.5)) / count))))];
}
/** How a chart names a day: the month and year over a long time. By the calendar, whatever the browser's time zone. */
export const tickLabel = (on: string, long: boolean): string => fullDate(on).replace(long ? / \d+,/ : /, \d{4}$/, '');

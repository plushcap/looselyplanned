import { z } from 'zod';
import { LAST_DAY, addDays, addMonths, toUtc } from './dates.ts';

/** "Every 3 months on day 1" is { unit: 'month', every: 3, day: 1 }. Weekdays: 0 is Sunday. */
export const repeatRule = z.strictObject({
  unit: z.enum(['day', 'week', 'month', 'year']),
  every: z.number().int().min(1).max(365).default(1),
  day: z
    .number()
    .int()
    .min(1)
    .max(31)
    .optional()
    .describe('Month and year rules: the day of the month. Short months use their last day.'),
  weekday: z.number().int().min(0).max(6).optional().describe('Week rules: the weekday, 0 is Sunday.'),
});
export type RepeatRule = z.infer<typeof repeatRule>;

/** A month or year rule with its day written in, so the 31st comes back after a short month. */
export const keepDay = (rule: RepeatRule, from: string): RepeatRule =>
  rule.day === undefined && (rule.unit === 'month' || rule.unit === 'year')
    ? { ...rule, day: Number(from.slice(8)) }
    : rule;
/** How many days after `from` the next one is, for a rule by days or weeks. */
export function daysAhead(rule: RepeatRule, from: string): number {
  if (rule.unit === 'day') return rule.every;
  const ahead = rule.weekday === undefined ? 0 : (rule.weekday - toUtc(from).getUTCDay() + 7) % 7;
  return ahead === 0 ? 7 * rule.every : ahead + 7 * (rule.every - 1);
}
/** The next date strictly after `from`. */
export function nextDate(rule: RepeatRule, from: string): string {
  if (rule.unit === 'day' || rule.unit === 'week') return addDays(from, daysAhead(rule, from));
  return addMonths(from, rule.unit === 'month' ? rule.every : 12 * rule.every, rule.day ?? Number(from.slice(8)));
}
export function previewDates(rule: RepeatRule, from: string, count = 3, until?: string | null): string[] {
  const dates: string[] = [],
    kept = keepDay(rule, from);
  let d = from;
  while (dates.length < count) {
    d = nextDate(kept, d);
    if (d > (until ?? LAST_DAY)) break;
    dates.push(d);
  }
  return dates;
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function describeRepeat(rule: RepeatRule | null | undefined): string {
  if (!rule) return 'Never';
  const plain = { day: 'Daily', week: 'Weekly', month: 'Monthly', year: 'Yearly' }[rule.unit];
  const base = rule.every === 1 ? plain : `Every ${rule.every} ${rule.unit}s`;
  if (rule.unit === 'week' && rule.weekday !== undefined) return `${base} on ${WEEKDAYS[rule.weekday]}`;
  return rule.day && rule.unit === 'month' ? `${base} on day ${rule.day}` : base;
}

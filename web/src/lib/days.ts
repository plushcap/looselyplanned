import { addDays, toUtc } from '@lp/shared';

/** The Sunday that ends this day's week, for a week that starts on Monday. */
export const endOfWeek = (d: string): string => addDays(d, (7 - toUtc(d).getUTCDay()) % 7);
export type DueGroup = 'Overdue' | 'Today' | 'This week' | 'Next week' | 'Later' | 'No date';
const GROUPS: DueGroup[] = ['Overdue', 'Today', 'This week', 'Next week', 'Later', 'No date'];
export function dueGroup(on: string | null, today: string): DueGroup {
  if (!on) return 'No date';
  if (on < today) return 'Overdue';
  if (on === today) return 'Today';
  const sunday = endOfWeek(today);
  return on <= sunday ? 'This week' : on <= addDays(sunday, 7) ? 'Next week' : 'Later';
}
/** Things with a due date, under headings in the order they come. */
export const byDue = <T extends { dueOn: string | null }>(items: readonly T[], today: string): [DueGroup, T[]][] =>
  GROUPS.map((g): [DueGroup, T[]] => [g, items.filter((i) => dueGroup(i.dueOn, today) === g)]).filter(
    ([, of]) => of.length,
  );

/** What is still ahead from a day on, to another. A trip already under way counts from the first day. */
export const ahead = <T extends { on: string; until: string | null }>(items: readonly T[], from: string, to: string) =>
  items
    .filter((i) => (i.until ?? i.on) >= from && i.on <= to)
    .map((i) => (i.on < from ? { ...i, on: from } : i))
    .sort((a, b) => a.on.localeCompare(b.on));

/** Bars that overlap go on rows of their own: each one's row, counted from 0. */
export function rowsFor(bars: readonly { from: number; to: number }[]): number[] {
  const ends: number[] = [];
  return bars.map(({ from, to }) => {
    const free = ends.findIndex((end) => end < from),
      row = free < 0 ? ends.length : free;
    ends[row] = to;
    return row;
  });
}
/** For a table's columns: numbers by size, words by letter, and what is missing always last. */
export function compare(a: string | number | null, b: string | number | null, down: boolean): number {
  if (a === null || a === '') return b === null || b === '' ? 0 : 1;
  if (b === null || b === '') return -1;
  const n = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return down ? -n : n;
}

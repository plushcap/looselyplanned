import type { RoutineState } from './autos.ts';
import { addDays, daysBetween } from './dates.ts';
import { daysAhead, type RepeatRule } from './repeat.ts';

/** How many days before it is due a house's routine maintenance shows in Tasks, at most. */
const NOTICE = 14;
/** The day it starts to show. What comes round often isn't due again the moment it is done: half its wait is quiet. */
export const showsFrom = (repeat: RepeatRule | null, dueOn: string): string =>
  addDays(
    dueOn,
    // A month is at least two notices long.
    repeat?.unit === 'day' || repeat?.unit === 'week'
      ? -Math.min(NOTICE, Math.floor(daysAhead(repeat, dueOn) / 2))
      : -NOTICE,
  );
export interface HouseDue {
  state: RoutineState;
  daysLeft: number | null;
  /** How much of the wait is behind it, from 0 to 1 and past it. */
  used: number;
}
/** Where a house's routine maintenance is: its task has the dates, and it counts from when it was last done. */
export function houseDue(
  task: { dueOn: string | null; startOn: string | null; done: boolean },
  from: string,
  today: string,
): HouseDue {
  if (task.done || !task.dueOn) return { state: task.done ? 'done' : 'ok', daysLeft: null, used: task.done ? 1 : 0 };
  const daysLeft = daysBetween(today, task.dueOn);
  return {
    state: daysLeft < 0 ? 'late' : (task.startOn ?? showsFrom(null, task.dueOn)) <= today ? 'soon' : 'ok',
    daysLeft,
    used: Math.max(0, daysBetween(from, today) / Math.max(1, daysBetween(from, task.dueOn))),
  };
}
/** The most pressing first: what is late, then soon, then later, then what won't come back. */
export const byDue = (
  a: { state: RoutineState; daysLeft: number | null },
  b: { state: RoutineState; daysLeft: number | null },
): number =>
  Number(a.state === 'done') - Number(b.state === 'done') || (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || 0;

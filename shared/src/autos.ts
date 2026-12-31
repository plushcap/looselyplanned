import { addDays, addMonths, daysBetween } from './dates.ts';
import { describeRepeat, nextDate, type RepeatRule } from './repeat.ts';

/** Miles, as they are written everywhere: "45,120 mi". */
export const mi = (n: number): string => `${n.toLocaleString('en-US')} mi`;

export interface Reading {
  readOn: string;
  miles: number;
}
export interface Mileage {
  miles: number;
  /** Worked out from the usual miles a day since it was last typed in. */
  estimated: boolean;
  /** The newest reading itself. */
  readOn: string;
  read: number;
  perDay: number | null;
}
/** How far back the usual miles a day look, and the fewest days they can come from. */
export const LOOK_BACK = 365;
const LEAST = 7,
  /** A guess goes no further than this without a reading. */
  GUESS_DAYS = 180;

/** Those up to a day, oldest first. Of two on one day the higher is the later: an odometer only goes up. */
const inOrder = (readings: readonly Reading[], on: string): Reading[] =>
  readings.filter((r) => r.readOn <= on).toSorted((a, b) => a.readOn.localeCompare(b.readOn) || a.miles - b.miles);
/**
 * Where a car's mileage is on a day, from its readings. One typed in by hand is moved on by the car's usual miles a
 * day; one that is read for us is as it was read.
 */
export function mileageOn(readings: readonly Reading[], byHand: boolean, on: string): Mileage | null {
  const known = inOrder(readings, on),
    last = known.at(-1);
  if (!last) return null;
  const first = known.find((r) => daysBetween(r.readOn, last.readOn) <= LOOK_BACK)!,
    span = daysBetween(first.readOn, last.readOn),
    perDay = span >= LEAST ? (last.miles - first.miles) / span : null,
    since = byHand && perDay ? Math.round(perDay * Math.min(daysBetween(last.readOn, on), GUESS_DAYS)) : 0;
  return { miles: last.miles + since, estimated: since > 0, readOn: last.readOn, read: last.miles, perDay };
}
/** Miles driven in each month, oldest first. A month between two readings shares what was driven by its days. */
export function milesByMonth(
  readings: readonly Reading[],
  months: number,
  on: string,
): { month: string; miles: number }[] {
  const known = inOrder(readings, on);
  if (known.length < 2) return [];
  const at = (day: string): number | null => {
    const after = known.findIndex((r) => r.readOn >= day);
    if (after === 0) return day === known[0]!.readOn ? known[0]!.miles : null;
    if (after < 0) return known.at(-1)!.miles;
    const a = known[after - 1]!,
      b = known[after]!;
    return a.miles + ((b.miles - a.miles) * daysBetween(a.readOn, day)) / daysBetween(a.readOn, b.readOn);
  };
  const made: { month: string; miles: number }[] = [];
  for (let n = months - 1; n >= 0; n--) {
    const start = addMonths(`${on.slice(0, 7)}-01`, -n),
      end = addMonths(start, 1),
      from = at(start) ?? (known[0]!.readOn < end ? known[0]!.miles : null),
      to = at(end);
    if (from !== null && to !== null) made.push({ month: start.slice(0, 7), miles: Math.round(to - from) });
  }
  return made;
}

export interface RoutineRule {
  /** Every so many miles, every so often, or both, whichever comes first. */
  everyMiles: number | null;
  repeat: RepeatRule | null;
  /** Once, at this mileage, in place of the two above. */
  onceMiles: number | null;
  /** What it counts from until it is first done. */
  sinceMiles: number;
  sinceOn: string;
}
/** How often it comes round: "Every 5,000 mi or 6 months". */
export function everyText({ everyMiles, repeat }: Pick<RoutineRule, 'everyMiles' | 'repeat'>): string {
  if (everyMiles === null) return describeRepeat(repeat);
  return `Every ${mi(everyMiles)}${repeat ? ` or ${repeat.every === 1 ? repeat.unit : `${repeat.every} ${repeat.unit}s`}` : ''}`;
}
export type RoutineState = 'late' | 'soon' | 'ok' | 'done';
export interface RoutineDue {
  state: RoutineState;
  dueMiles: number | null;
  dueOn: string | null;
  milesLeft: number | null;
  daysLeft: number | null;
  /** The day it comes due: by its date, or by the car's usual miles, whichever is first. */
  aboutOn: string | null;
  /** The day it is due soon from, by the car's notice. Null when nothing says. */
  soonOn: string | null;
  /** How much of the wait is behind it, from 0 to 1 and past it. */
  used: number;
}
const first = (a: string | null, b: string | null): string | null => (a && b ? (a < b ? a : b) : (a ?? b));
/**
 * When routine maintenance is next due, by miles or by date, whichever comes first. `task` is the task for this turn of
 * it: when it is due only by date, a person may have moved that task's own date, which holds while it still counts from
 * the day it did then.
 */
export function routineDue(
  rule: RoutineRule,
  task: { dueOn: string | null; chosenFrom: string | null; done: boolean },
  last: { miles: number | null; doneOn: string } | null,
  car: { mileage: Pick<Mileage, 'miles' | 'perDay'> | null; today: string; remindMiles: number; remindDays: number },
): RoutineDue {
  if (task.done)
    return {
      state: 'done',
      dueMiles: null,
      dueOn: null,
      milesLeft: null,
      daysLeft: null,
      aboutOn: null,
      soonOn: null,
      used: 1,
    };
  const from = { miles: last?.miles ?? rule.sinceMiles, doneOn: last?.doneOn ?? rule.sinceOn },
    { mileage, today } = car,
    dueMiles = rule.onceMiles ?? (rule.everyMiles === null ? null : from.miles + rule.everyMiles),
    dueOn =
      rule.repeat &&
      ((dueMiles === null && task.chosenFrom === from.doneOn && task.dueOn) || nextDate(rule.repeat, from.doneOn)),
    milesLeft = dueMiles === null || !mileage ? null : dueMiles - mileage.miles,
    daysLeft = dueOn === null ? null : daysBetween(today, dueOn);
  /** The day the car has gone so many miles more. */
  const after = (n: number): string | null => {
    if (n <= 0) return today;
    const days = mileage?.perDay ? Math.ceil(n / mileage.perDay) : Infinity;
    return days < 36_500 ? addDays(today, days) : null;
  };
  const start = rule.onceMiles === null ? from.miles : 0;
  const used = Math.max(
    milesLeft === null || dueMiles === start ? 0 : (dueMiles! - milesLeft - start) / (dueMiles! - start),
    dueOn === null ? 0 : daysBetween(from.doneOn, today) / Math.max(1, daysBetween(from.doneOn, dueOn)),
    0,
  );
  // What comes round often isn't due again the moment it is done: half its wait is quiet, whatever the car's own notice.
  const notice = (asked: number, wait: number | null): number =>
    wait === null ? asked : Math.max(0, Math.min(asked, Math.floor(wait / 2)));
  const miles = notice(car.remindMiles, rule.everyMiles),
    days = notice(car.remindDays, dueOn === null ? null : daysBetween(from.doneOn, dueOn));
  return {
    state:
      (milesLeft !== null && milesLeft < 0) || (daysLeft !== null && daysLeft < 0)
        ? 'late'
        : (milesLeft !== null && milesLeft <= miles) || (daysLeft !== null && daysLeft <= days)
          ? 'soon'
          : 'ok',
    dueMiles,
    dueOn,
    milesLeft,
    daysLeft,
    aboutOn: first(milesLeft === null ? null : after(milesLeft), dueOn),
    soonOn: first(milesLeft === null ? null : after(milesLeft - miles), dueOn && addDays(dueOn, -days)),
    used,
  };
}
/** Miles or days, whichever is nearer to due, for putting routines in order: the most pressing first. */
export const byUrgency = (a: RoutineDue, b: RoutineDue): number => {
  const order: Record<RoutineState, number> = { late: 0, soon: 1, ok: 2, done: 3 };
  return (
    order[a.state] - order[b.state] ||
    (a.aboutOn ?? '9999-12-31').localeCompare(b.aboutOn ?? '9999-12-31') ||
    b.used - a.used
  );
};

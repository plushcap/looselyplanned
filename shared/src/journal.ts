/** The journal in Fitness: what a day can have, and how days with something compare with days without it. */
import { average } from './health.ts';

export const JOURNAL_KINDS = { tag: 'Tag', number: 'Number', offset: 'Hours either way' } as const;
export type JournalKind = keyof typeof JOURNAL_KINDS;
export const JOURNAL_SUGGEST = {
  none: 'Nothing',
  usual: 'What I usually have',
  day_before: 'What the day before had',
  /** For a tag. The others are for numbers. */
  workout: 'A workout a tracker recorded',
} as const;
/** How far an offset goes. No clock is further off than half a day, but for a few islands. */
export const OFFSET = { min: -14, max: 14 } as const;
/** Whether an offset is one a time zone can have. Some are on the half or the quarter hour, as in India and Nepal. */
export const isOffset = (v: number): boolean => v >= OFFSET.min && v <= OFFSET.max && Number.isInteger(v * 4);
/** Hours as people type them, "6", "10.5" or "10:30", or null when it isn't that. */
export function hoursOf(text: string): number | null {
  const m = /^(\d{1,2})(?:[.,](\d{1,2})|:([0-5]\d))?$/.exec(text.trim());
  return m && Number(m[1]) + (m[2] ? Number(`0.${m[2]}`) : 0) + Number(m[3] ?? 0) / 60;
}
/** An offset as a clock would say it: 0, +6, −3, +10:30. */
export function offsetText(v: number): string {
  const size = Math.abs(v),
    minutes = Math.round((size % 1) * 60);
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.trunc(size)}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
}
/** What a journal is compared with: the night after a day and the morning after that, both kept on the morning's date. */
export const JOURNAL_MEASURES = {
  'recovery-score': { name: 'Recovery', when: 'the next morning', up: true },
  'sleep-duration': { name: 'Sleep', when: 'that night', up: true },
  'heart-rate-variability': { name: 'Heart rate variability', when: 'the next morning', up: true },
  'resting-heart-rate': { name: 'Resting heart rate', when: 'the next morning', up: false },
} as const;
export type JournalMeasure = keyof typeof JOURNAL_MEASURES;

/** Fewer days than this, with it or without it, say nothing. */
export const FEWEST_DAYS = 5;
/**
 * How many standard errors apart two averages have to be to stand out. Three, not the usual two: some thirty things are
 * compared at once, and at two one or two would stand out by chance alone.
 */
const CLEAR = 3;
export interface Comparison {
  withDays: number;
  withoutDays: number;
  /** The averages, as whole numbers, and how far apart those are, so what is shown adds up. Null with too few days. */
  with: number | null;
  without: number | null;
  difference: number | null;
  /** Whether the difference is more than how much days vary anyway would explain. */
  clear: boolean;
}
const spread = (v: readonly number[], mean: number): number =>
  v.reduce((s, x) => s + (x - mean) ** 2, 0) / (v.length - 1);
export function compareDays(on: readonly number[], off: readonly number[]): Comparison {
  const days = { withDays: on.length, withoutDays: off.length };
  if (on.length < FEWEST_DAYS || off.length < FEWEST_DAYS)
    return { ...days, with: null, without: null, difference: null, clear: false };
  const a = average([...on]),
    b = average([...off]),
    error = Math.sqrt(spread(on, a) / on.length + spread(off, b) / off.length);
  return {
    ...days,
    with: Math.round(a),
    without: Math.round(b),
    difference: Math.round(a) - Math.round(b),
    clear: Math.abs(a - b) > CLEAR * error && Math.round(a) !== Math.round(b),
  };
}

/**
 * Where a number divides a person's days into more and less: the lowest step above the first that no more than half their
 * days reach, or else the last. It looks only at what they log, never at what it is compared with.
 */
export function moreFrom(steps: readonly number[], values: readonly number[]): number {
  return steps.slice(1).find((s) => values.filter((v) => v >= s).length * 2 <= values.length) ?? steps.at(-1)!;
}

/** The step a value belongs to, or null when it isn't one. Above the last, it is the last if that is open. */
export function stepOf(value: number, steps: readonly number[], openEnded: boolean): number | null {
  if (steps.includes(value)) return value;
  return openEnded && value > steps.at(-1)! ? steps.at(-1)! : null;
}

/** The most common value, the latest of those that tie. The values come oldest first. */
export function usual(values: readonly number[]): number | null {
  const counts = new Map<number, number>();
  let best: number | null = null;
  for (const v of values) {
    counts.set(v, (counts.get(v) ?? 0) + 1);
    if (best === null || counts.get(v)! >= counts.get(best)!) best = v;
  }
  return best;
}

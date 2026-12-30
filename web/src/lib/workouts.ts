import { bestSet, type WeightUnit, type WorkoutSet } from '@lp/shared';
import { plural } from './format.ts';
import { number } from './health.ts';

// How the Workouts tab says what was done: a set, an exercise's total, and the figures its chart can follow.

const amount = (n: number): string => (Math.round(n * 10) / 10).toLocaleString();
export const whole = (n: number): string => Math.round(n).toLocaleString();
/** "1:30", or "1:02:05" past an hour. */
export function timeText(seconds: number): string {
  const s = Math.round(seconds),
    two = (n: number) => String(n).padStart(2, '0');
  return s < 3600
    ? `${Math.floor(s / 60)}:${two(s % 60)}`
    : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}
/** Miles for whoever lifts in pounds, and kilometers for kilograms. What is carried across a room is yards or meters. */
export function distanceText(meters: number, unit: WeightUnit, short = false): string {
  if (short) return unit === 'lb' ? `${whole(meters / 0.9144)} yd` : `${whole(meters)} m`;
  const far = meters / (unit === 'lb' ? 1609.344 : 1000);
  return `${far.toFixed(2)} ${unit === 'lb' ? 'mi' : 'km'}`;
}
const CARRIED = 'short_distance_weight',
  HELPED = 'bodyweight_assisted_reps';
/** A set in as few characters as say it: "135 × 8", "12", "1:30", "3.10 mi in 28:04". */
export function setText(measure: string, s: WorkoutSet, unit: WeightUnit, said = false): string {
  const weight = s.weight ? `${measure === HELPED ? '−' : ''}${amount(s.weight)}${said ? ` ${unit}` : ''}` : '',
    done = [
      s.distanceM && distanceText(s.distanceM, unit, measure === CARRIED),
      s.count && whole(s.count),
      s.seconds && timeText(s.seconds),
    ]
      .filter(Boolean)
      .join(' in ');
  if (s.reps) return weight ? `${weight} × ${s.reps}` : said ? plural(s.reps, 'rep') : String(s.reps);
  if (done) return weight ? `${weight}, ${done}` : done;
  return weight || 'Done';
}
/** What an exercise came to that day: the weight lifted, else the reps, else how far or how long. */
export function totalText(sets: readonly WorkoutSet[], lifted: number, unit: WeightUnit): string {
  const sum = (get: (s: WorkoutSet) => number | null) =>
      sets.reduce((n, s) => n + (s.kind === 'warmup' ? 0 : (get(s) ?? 0)), 0),
    reps = sum((s) => s.reps),
    far = sum((s) => s.distanceM),
    long = sum((s) => s.seconds);
  if (lifted) return `${whole(lifted)} ${unit}`;
  if (reps) return plural(reps, 'rep');
  if (far) return distanceText(far, unit);
  return long ? timeText(long) : '';
}
/** "upper_back" is "Upper back". */
export const muscleName = (m: string | null): string =>
  m ? (m.charAt(0).toUpperCase() + m.slice(1)).replaceAll('_', ' ') : 'Other';

interface Time {
  sets: WorkoutSet[];
  lifted: number;
  oneRepMax: number | null;
}
export interface Figure {
  id: string;
  name: string;
  /** What the chart is called. */
  title: string;
  of: (t: Time) => number | null;
  text: (v: number) => string;
}
/** What can be followed over time for a kind of exercise, the most telling first. */
export function figuresOf(measure: string, unit: WeightUnit): Figure[] {
  const most = (get: (s: WorkoutSet) => number | null) => (t: Time) => {
      const all = t.sets.flatMap((s) => (s.kind === 'warmup' ? [] : (get(s) ?? [])));
      return all.length ? Math.max(...all) : null;
    },
    inUnit = (v: number) => `${number(v)} ${unit}`,
    heaviest: Figure = { id: 'top', name: 'Heaviest', title: 'Heaviest set', of: most((s) => s.weight), text: inUnit },
    longest: Figure = { id: 'long', name: 'Longest', title: 'Longest set', of: most((s) => s.seconds), text: timeText };
  switch (measure) {
    case 'weight_reps':
      return [
        { id: 'one', name: 'One-rep max', title: 'Estimated one-rep max', of: (t) => t.oneRepMax, text: inUnit },
        heaviest,
        { id: 'lifted', name: 'Lifted', title: 'Weight lifted each time', of: (t) => t.lifted, text: inUnit },
      ];
    case 'weight_duration':
      return [heaviest, longest];
    case CARRIED:
      return [heaviest];
    case 'duration':
      return [longest];
    case 'distance_duration':
      return [
        {
          id: 'far',
          name: 'Farthest',
          title: 'Farthest set',
          of: most((s) => s.distanceM),
          text: (v) => distanceText(v, unit),
        },
        longest,
      ];
    case HELPED:
      return [
        {
          id: 'help',
          name: 'Least help',
          title: 'Least help in a set',
          of: (t) => {
            const best = t.sets[bestSet(HELPED, t.sets)];
            return best ? (best.weight ?? 0) : null;
          },
          text: inUnit,
        },
      ];
    default:
      return [
        {
          id: 'reps',
          name: 'Most reps',
          title: 'Most reps in a set',
          of: most((s) => s.reps),
          text: (v) => plural(Math.round(v), 'rep'),
        },
      ];
  }
}

import type { JOURNAL_SUGGEST } from '@lp/shared';

type Suggest = keyof typeof JOURNAL_SUGGEST;
interface StarterNumber {
  name: string;
  hint: string;
  /** Five steps, or 'offset' for hours either way. */
  steps: readonly number[] | 'offset';
  openEnded?: boolean;
  suggest?: Suggest;
}
const scale = (name: string, hint: string): StarterNumber => ({ name, hint, steps: [1, 2, 3, 4, 5] });

/** What a new journal starts with. A person renames, adds, puts away and locks from there. */
export const STARTER_TOPICS: readonly {
  name: string;
  numbers: readonly StarterNumber[];
  tags: readonly string[];
  /** The tag a tracker's workouts suggest. */
  workout?: string;
  /** Tags that start as the person's alone. */
  justMe?: readonly string[];
}[] = [
  {
    name: 'Mood',
    numbers: [scale('Mood', 'low to great'), scale('Energy', 'drained to full')],
    tags: ['Happy', 'Anxious', 'Down', 'Irritable'],
  },
  {
    name: 'Stress',
    numbers: [scale('Work stress', 'calm to very high'), scale('Home stress', 'calm to very high')],
    tags: ['Work pressure', 'Money worries', 'Packed schedule', 'Meditated'],
  },
  {
    name: 'Food and drink',
    numbers: [
      { name: 'Coffees', hint: 'cups', steps: [0, 1, 2, 3, 4], openEnded: true, suggest: 'usual' },
      { name: 'Alcohol', hint: 'drinks', steps: [0, 1, 2, 3, 4], openEnded: true, suggest: 'usual' },
    ],
    tags: ['Late coffee', 'Late meal', 'Ate out', 'Skipped breakfast'],
  },
  {
    name: 'Work and travel',
    numbers: [
      { name: 'Work', hint: 'hours', steps: [0, 4, 6, 8, 10], openEnded: true, suggest: 'usual' },
      { name: 'Time zone', hint: 'hours from home', steps: 'offset', suggest: 'day_before' },
    ],
    tags: ['Worked late', 'Travel day', 'Slept in a hotel', 'Day off'],
  },
  {
    name: 'People',
    numbers: [],
    tags: ['Family time', 'Saw friends'],
    justMe: ['Fight with a loved one', 'Had sex'],
  },
  { name: 'Body', numbers: [], tags: ['Headache', 'Sore muscles', 'Felt sick', 'Took ibuprofen'] },
  { name: 'Sleep', numbers: [], tags: ['Nap', 'Screens in bed', 'Woke up often', 'Earplugs'] },
  {
    name: 'Good habits',
    numbers: [],
    workout: 'Worked out',
    tags: ['Stretched', 'Read in bed', 'Morning walk', 'Creatine', 'Cold shower'],
  },
];

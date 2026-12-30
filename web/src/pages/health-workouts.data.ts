// PROTOTYPE: made-up data, for the mock-up only.
import { addDays } from '@lp/shared';
let seed = 11;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
export const TODAY = '2026-12-30';
export interface SetOf {
  lb: number | null;
  reps: number;
}
export interface Did {
  name: string;
  muscle: string;
  sets: SetOf[];
  last: SetOf | null;
  best: number | null;
}
export interface Session {
  id: string;
  title: string;
  on: string;
  minutes: number;
  lifting: boolean;
  exercises: Did[];
  strain: number | null;
  hr: number | null;
  max: number | null;
  kcal: number | null;
  zones: number[] | null;
}
// name, muscle, start weight (null: body weight), step, reps
type Plan = [string, string, number | null, number, number];
const PLANS: Record<string, Plan[]> = {
  'Push day': [
    ['Bench Press (Barbell)', 'Chest', 115, 5, 8],
    ['Overhead Press (Dumbbell)', 'Shoulders', 30, 5, 10],
    ['Incline Bench Press (Barbell)', 'Chest', 95, 5, 8],
    ['Lateral Raise (Dumbbell)', 'Shoulders', 12.5, 2.5, 14],
    ['Triceps Pushdown', 'Triceps', 45, 5, 12],
    ['Push Up', 'Chest', null, 0, 18],
  ],
  'Pull day': [
    ['Pull Up', 'Lats', null, 0, 6],
    ['Seated Cable Row', 'Upper back', 90, 10, 11],
    ['Lat Pulldown (Cable)', 'Lats', 85, 5, 11],
    ['Hammer Curl (Dumbbell)', 'Biceps', 25, 5, 12],
    ['Face Pull', 'Shoulders', 35, 5, 15],
    ['Crunch', 'Abdominals', null, 0, 22],
  ],
  'Leg day': [
    ['Squat (Barbell)', 'Quadriceps', 135, 10, 7],
    ['Romanian Deadlift (Barbell)', 'Hamstrings', 125, 10, 9],
    ['Leg Extension (Machine)', 'Quadriceps', 80, 10, 13],
    ['Lying Leg Curl (Machine)', 'Hamstrings', 70, 5, 12],
    ['Standing Calf Raise', 'Calves', 100, 10, 14],
  ],
};
export const oneRep = (s: SetOf) => (s.lb === null ? 0 : s.lb * (1 + s.reps / 30));
export const better = (a: SetOf, b: SetOf) => (a.lb === null ? a.reps - b.reps : oneRep(a) - oneRep(b));
export const top = (sets: SetOf[]) => sets.reduce((a, b) => (better(b, a) > 0 ? b : a));
export const lifted = (sets: SetOf[]) => sets.reduce((n, s) => n + (s.lb ?? 0) * s.reps, 0);
const lastOf = new Map<string, SetOf>(),
  bestOf = new Map<string, SetOf>();
const all: Session[] = [];
const names = Object.keys(PLANS);
const heart = (hr: number, minutes: number) => {
  const w = [0.12, 0.46, 0.27, 0.11, 0.04, 0].map((x) => x * (0.7 + rnd() * 0.6)),
    sum = w.reduce((a, b) => a + b, 0);
  return { hr, max: hr + 32 + Math.round(rnd() * 14), zones: w.map((x) => Math.round((x / sum) * minutes)) };
};
for (let i = 364, n = 0; i >= 1; i--) {
  const on = addDays(TODAY, -i),
    p = 1 - i / 364;
  if (rnd() < 0.42 || i === 1) {
    const title = names[n++ % 3]!,
      short = i > 1 && rnd() < 0.12,
      plan = short ? PLANS[title]!.slice(0, 3) : PLANS[title]!;
    const exercises = plan.map(([name, muscle, lb, step, reps]): Did => {
      const grown = lb === null ? null : lb + Math.floor(p * 5 + rnd() * 1.6) * step;
      const sets = [0, 1, 2].map((k) => ({
        lb: grown === null ? null : grown - (k === 0 ? step : 0),
        reps: Math.max(3, Math.round(reps + (lb === null ? p * 4 : 0) - k * 1.2 + (rnd() - 0.5) * 3)),
      }));
      const t = top(sets),
        last = lastOf.get(name) ?? null,
        was = bestOf.get(name);
      const best = was && better(t, was) > 0 ? sets.indexOf(t) : null;
      if (!was || better(t, was) > 0) bestOf.set(name, t);
      lastOf.set(name, t);
      return { name, muscle, sets, last, best };
    });
    const minutes = Math.round(exercises.length * 8.4 + rnd() * 10),
      h = heart(108 + Math.round(rnd() * 16), minutes);
    all.push({
      id: `s${i}`,
      title,
      on,
      minutes,
      lifting: true,
      exercises,
      strain: Math.round((8 + rnd() * 5) * 10) / 10,
      kcal: Math.round(minutes * 5.4),
      ...h,
    });
  } else if (rnd() < 0.33) {
    const run = rnd() < 0.5,
      minutes = 22 + Math.round(rnd() * 24),
      h = heart(run ? 141 : 109, minutes);
    all.push({
      id: `c${i}`,
      title: run ? 'Running' : 'Walking',
      on,
      minutes,
      lifting: false,
      exercises: [],
      strain: Math.round((run ? 9 + rnd() * 3 : 4 + rnd() * 2) * 10) / 10,
      kcal: minutes * (run ? 10 : 5),
      ...h,
    });
  }
}
export const SESSIONS = all.reverse();
export const EXERCISES = [...new Set(SESSIONS.flatMap((s) => s.exercises.map((e) => e.name)))].map((name) => {
  const days = SESSIONS.flatMap((s) => s.exercises.filter((e) => e.name === name).map((e) => ({ s, e })));
  return {
    name,
    id: `x-${name.toLowerCase().replace(/[^a-z]+/g, '-')}`,
    muscle: days[0]!.e.muscle,
    days,
    best: days.reduce((a, b) => (better(top(b.e.sets), top(a.e.sets)) > 0 ? b : a)),
  };
});

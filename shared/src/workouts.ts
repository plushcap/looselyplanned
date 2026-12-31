/** Where a workout can come from. Each keeps its own record of it. */
export type WorkoutSource = 'whoop' | 'hevy';

// ── One session, from every source that recorded it ──────────────────────────────────

export interface Recorded {
  source: WorkoutSource;
  startedAt: Date;
  endedAt: Date;
}
/**
 * How much of two records is the same time, from 0 to 1, or 0 where they aren't one session: they share at least half of
 * the shorter one and a third of the longer, so a watch started late still matches, and a five-minute walk in the
 * middle of an hour of lifting doesn't pass for it.
 */
export function sameTime(a: Recorded, b: Recorded): number {
  const length = (r: Recorded) => r.endedAt.getTime() - r.startedAt.getTime(),
    shared =
      Math.min(a.endedAt.getTime(), b.endedAt.getTime()) - Math.max(a.startedAt.getTime(), b.startedAt.getTime()),
    [short, long] = [length(a), length(b)].sort((x, y) => x - y) as [number, number];
  if (shared <= 0 || shared < short / 2 || shared < long / 3) return 0;
  return shared / (short + long - shared);
}
/**
 * The records grouped into sessions, oldest first, the closest matches made first. A session has one record of each
 * source at most: two of one source are two workouts there, whatever another one says.
 */
export function sessionsOf<T extends Recorded>(records: readonly T[]): T[][] {
  const all = records.toSorted((a, b) => a.startedAt.getTime() - b.startedAt.getTime()),
    group = new Map(all.map((r) => [r, [r]]));
  const pairs: { a: T; b: T; same: number }[] = [];
  // Those still going when the next starts, kept by source: however many overlap in one, they are never compared with each other.
  const open = new Map<WorkoutSource, T[]>();
  for (const b of all) {
    for (const [source, before] of open) {
      if (source === b.source) continue;
      const still = before.filter((a) => a.endedAt > b.startedAt);
      open.set(source, still);
      for (const a of still) {
        const same = sameTime(a, b);
        if (same) pairs.push({ a, b, same });
      }
    }
    const own = open.get(b.source);
    if (own) own.push(b);
    else open.set(b.source, [b]);
  }
  for (const { a, b } of pairs.sort((x, y) => y.same - x.same)) {
    const one = group.get(a)!,
      other = group.get(b)!;
    if (one === other || one.some((x) => other.some((y) => x.source === y.source))) continue;
    one.push(...other);
    for (const r of other) group.set(r, one);
  }
  return [...new Set(all.map((r) => group.get(r)!))];
}

// ── Sets ─────────────────────────────────────────────────────────────────────────────

/** A set as it is kept, in the source's own units. */
export interface StoredSet {
  kind: 'normal' | 'warmup' | 'failure' | 'dropset';
  weightKg: number | null;
  reps: number | null;
  distanceM: number | null;
  seconds: number | null;
  rpe: number | null;
  /** Floors or steps, on a stair machine. */
  count: number | null;
}
/** A set in the unit the person lifts in. */
export type WorkoutSet = Omit<StoredSet, 'weightKg'> & { weight: number | null };
export type WeightUnit = 'lb' | 'kg';

/**
 * A weight in the person's unit. One typed in pounds arrives as kilograms and is a hair off when turned back: it goes to
 * the nearest quarter where it is that close to one.
 */
export function weightIn(kg: number, unit: WeightUnit): number {
  const v = unit === 'lb' ? kg * 2.2046226218 : kg,
    quarter = Math.round(v * 4) / 4;
  return Math.abs(v - quarter) < 0.03 ? quarter : Math.round(v * 10) / 10;
}
/** The most a person could lift once, going by a set of several (Epley's formula). */
export const oneRepMax = (weight: number, reps: number): number =>
  Math.round((reps <= 1 ? weight : weight * (1 + reps / 30)) * 10) / 10;

/**
 * How good a set is, to compare with another of the same exercise: the first number that differs decides. Null for a set
 * that says nothing, and for a warm-up.
 */
export function rankOf(measure: string, s: WorkoutSet): number[] | null {
  if (s.kind === 'warmup') return null;
  const reps = s.reps ?? 0,
    weight = s.weight ?? 0;
  // Help from a machine: the less of it, the better.
  if (measure === 'bodyweight_assisted_reps') return reps ? [-weight, reps] : null;
  if (reps) return measure === 'weight_reps' ? [oneRepMax(weight, reps), weight, reps] : [weight, reps];
  const far = s.distanceM ?? 0,
    long = s.seconds ?? 0,
    count = s.count ?? 0;
  return far || long || count ? [weight, far, count, long] : null;
}
export function compareRanks(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - (b[i] ?? 0);
  return 0;
}
/** Which set was the best, the first of equals, or -1 where none counts. */
export function bestSet(measure: string, sets: readonly WorkoutSet[]): number {
  let best = -1,
    top: number[] | null = null;
  sets.forEach((s, i) => {
    const r = rankOf(measure, s);
    if (r && (!top || compareRanks(r, top) > 0)) [best, top] = [i, r];
  });
  return best;
}
/** Weight times reps over every set but the warm-ups. A machine's help isn't lifted. */
export const liftedIn = (measure: string, sets: readonly WorkoutSet[]): number =>
  measure === 'bodyweight_assisted_reps'
    ? 0
    : Math.round(sets.reduce((sum, s) => sum + (s.kind === 'warmup' ? 0 : (s.weight ?? 0) * (s.reps ?? 0)), 0) * 10) /
      10;

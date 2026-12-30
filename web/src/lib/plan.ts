import type { ActionOutput } from '@lp/server/api';
import { addMonths, daysBetween } from '@lp/shared';
import { plural } from './format.ts';

// How a project's work is laid out: what is in each milestone, and where it falls in time.

export type Project = ActionOutput<'projects.get'>;
export type Milestone = Project['milestones'][number];
export type WorkItem = Project['workItems'][number];
export type ProjectTask = Project['tasks'][number];
export interface Group {
  /** Null for what isn't in one. */
  milestone: Milestone | null;
  tasks: ProjectTask[];
  /** Its work items that aren't part of a task. */
  works: WorkItem[];
}
/** The milestone a task is in, in this project. */
export const milestoneOf = (t: Pick<ProjectTask, 'links'>, projectId: string): string | null =>
  t.links.find((l) => l.type === 'project' && l.id === projectId)?.milestone?.id ?? null;
/** When it is first looked at: when it starts, or is due where it has no start. */
const first = (t: ProjectTask): string => t.startOn ?? t.dueOn ?? '9999';
/** Each milestone in order with what is in it, by date, then what isn't in one. */
export function groups(p: Project): { all: Group[]; loose: Group; under: (taskId: string) => WorkItem[] } {
  const tasks = p.tasks.toSorted(
      (a, b) => first(a).localeCompare(first(b)) || (a.dueOn ?? '').localeCompare(b.dueOn ?? ''),
    ),
    here = new Set(tasks.map((t) => t.id)),
    stones = new Set(p.milestones.map((m) => m.id));
  // One in something this person can't see still shows, on its own.
  const known = (id: string | null): string | null => (id && stones.has(id) ? id : null),
    isPart = (w: WorkItem): boolean => !!w.taskId && here.has(w.taskId);
  const make = (milestone: Milestone | null): Group => {
    const id = milestone?.id ?? null;
    return {
      milestone,
      tasks: tasks.filter((t) => known(milestoneOf(t, p.id)) === id),
      works: p.workItems.filter((w) => !isPart(w) && known(w.milestoneId) === id),
    };
  };
  return {
    all: p.milestones.map(make),
    loose: make(null),
    under: (taskId) => p.workItems.filter((w) => w.taskId === taskId),
  };
}
/** What a milestone or a project says of being late. */
export const lateText = (late: { days: number; kind: 'past' | 'runs' }): string =>
  `${late.kind === 'runs' ? 'Runs ' : ''}${plural(late.days, 'day')} past its target`;

export interface Axis {
  /** How far along a day is, from 0 to 100. */
  at: (day: string) => number;
  /** From the start of one day to the end of another, of the same whole. */
  width: (from: string, to: string) => number;
  /** The first of each month that gets a label. */
  months: string[];
}
/** The months that hold every date given, at most `labels` of them named. */
export function axis(days: string[], labels = 12): Axis {
  const sorted = days.toSorted(),
    from = `${sorted[0]!.slice(0, 7)}-01`,
    last = sorted.at(-1)!;
  const all: string[] = [];
  for (let m = from; m <= last; m = addMonths(m, 1)) all.push(m);
  // The month after the last is where the whole ends.
  const whole = daysBetween(from, addMonths(from, all.length)),
    every = Math.ceil(all.length / labels),
    at = (d: string): number => (daysBetween(from, d) / whole) * 100;
  return {
    at,
    width: (a, b) => ((daysBetween(a, b) + 1) / whole) * 100,
    months: all.filter((_, i) => i % every === 0),
  };
}

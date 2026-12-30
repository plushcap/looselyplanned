import { describe, expect, it } from 'vitest';
import { axis, groups, lateText, milestoneOf, type Project } from './plan.ts';

const task = (id: string, milestone: string | null, startOn: string | null, dueOn: string | null): object => ({
  id,
  startOn,
  dueOn,
  links: [
    { type: 'contact', id: 'someone' },
    { type: 'project', id: 'p', milestone: milestone && { id: milestone } },
  ],
});
const work = (id: string, milestoneId: string | null, taskId: string | null): object => ({ id, milestoneId, taskId });
const project = {
  id: 'p',
  milestones: [{ id: 'm1' }, { id: 'm2' }],
  tasks: [
    task('late', 'm1', null, '2026-03-09'),
    task('early', 'm1', '2026-03-01', '2026-03-20'),
    task('undated', 'm1', null, null),
    task('loose', null, null, '2026-01-01'),
    task('elsewhere', 'gone', null, '2026-02-01'),
  ],
  workItems: [work('w1', 'm1', null), work('w2', 'm1', 'late'), work('w3', null, null), work('w4', 'm2', 'hidden')],
} as unknown as Project;
const ids = (rows: { id: string }[]): string[] => rows.map((r) => r.id);

describe('groups', () => {
  const g = groups(project);
  it('puts tasks under their milestone, by when they are first looked at', () => {
    expect(g.all.map((x) => x.milestone?.id)).toEqual(['m1', 'm2']);
    expect(ids(g.all[0]!.tasks)).toEqual(['early', 'late', 'undated']);
  });
  it('keeps what is in no milestone, or in one that is not there', () => {
    expect(ids(g.loose.tasks)).toEqual(['loose', 'elsewhere']);
    expect(ids(g.loose.works)).toEqual(['w3']);
  });
  it('shows a work item once: under its task, or on its own when the task is out of sight', () => {
    expect(ids(g.under('late'))).toEqual(['w2']);
    expect(ids(g.all[0]!.works)).toEqual(['w1']);
    expect(ids(g.all[1]!.works)).toEqual(['w4']);
  });
  it('reads the milestone of this project only', () => {
    expect(milestoneOf(project.tasks[0]!, 'p')).toBe('m1');
    expect(milestoneOf(project.tasks[0]!, 'other')).toBeNull();
  });
});

describe('lateText', () => {
  it('says what is late, and what will be', () => {
    expect(lateText({ days: 1, kind: 'past' })).toBe('1 day past its target');
    expect(lateText({ days: 4, kind: 'runs' })).toBe('Runs 4 days past its target');
  });
});

describe('axis', () => {
  it('runs from the start of the first month to the end of the last', () => {
    const a = axis(['2026-02-28', '2026-01-31']);
    expect(a.months).toEqual(['2026-01-01', '2026-02-01']);
    expect(a.at('2026-01-01')).toBe(0);
    expect(a.at('2026-02-28') + a.width('2026-02-28', '2026-02-28')).toBeCloseTo(100);
    expect(a.width('2026-01-01', '2026-02-28')).toBeCloseTo(100);
  });
  it('names only as many months as fit', () => {
    expect(axis(['2026-01-05', '2027-12-05'], 6).months).toHaveLength(6);
    expect(axis(['2026-05-05']).months).toEqual(['2026-05-01']);
  });
});

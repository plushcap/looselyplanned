import { addDays } from '@lp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { registry } from './registry.ts';

let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx, now: string;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const system = <T>(fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId: owner.householdId }, fn);
const on = (n: number) => addDays(now, n);
const project = async (more: object = {}): Promise<string> =>
  (await run(owner, 'projects.create', { name: 'Basement', startedOn: on(-10), ...more })).id;
const milestone = async (projectId: string, more: object = {}): Promise<string> =>
  (await run(owner, 'milestones.create', { projectId, name: 'Rough-in', ...more })).id;
const task = async (more: object = {}, who = owner): Promise<string> =>
  (await run(who, 'tasks.create', { title: 'Run the wires', ...more })).id;
const titles = async (who: Ctx, view: 'mine' | 'everyone' = 'mine'): Promise<string[]> =>
  (await run(who, 'tasks.list', { view, limit: 200 })).tasks.map((t: { title: string }) => t.title);
const notices = (who: Ctx) => as(who, () => db().selectFrom('notifications').select(['title', 'link']).execute());

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tam', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
  now = (await run(owner, 'home.get')).today;
});

describe('milestones', () => {
  it('group tasks, roll their dates up, and are on nobody’s list', async () => {
    const p = await project({ targetDate: on(40) }),
      m = await milestone(p, {
        description: 'Inside the walls',
        completedWhen: 'The inspector signs',
        targetDate: on(20),
        ownerIds: [owner.memberId, adult.memberId],
      });
    await task({ title: 'M wires', milestoneId: m, startOn: on(2), dueOn: on(9) });
    const late = await task({ title: 'M inspection', milestoneId: m, startOn: on(21), dueOn: on(27) });
    await task({ title: 'M loose', links: [{ type: 'project', id: p }], startOn: on(-3), dueOn: on(1) });
    let got = await run(owner, 'projects.get', { id: p });
    expect(got.milestones).toMatchObject([
      {
        id: m,
        completedWhen: 'The inspector signs',
        progress: { done: 0, total: 2 },
        startsOn: on(2),
        dueOn: on(27),
        late: { days: 7, kind: 'runs' },
      },
    ]);
    expect(got.milestones[0].owners.map((o: { name: string }) => o.name)).toEqual(['Ash', 'Olive']);
    expect(got).toMatchObject({ startsOn: on(-3), dueOn: on(27), late: null, progress: { done: 0, total: 3 } });
    expect(got.tasks.find((t: { id: string }) => t.id === late).links[0].milestone).toEqual({
      id: m,
      name: 'Rough-in',
    });
    expect((await run(owner, 'projects.list')).find((x: { id: string }) => x.id === p)).toMatchObject({
      startsOn: on(-3),
      dueOn: on(27),
    });
    expect(await titles(owner)).not.toContain('Rough-in');
    const days = await run(owner, 'calendar.list', { from: on(0), to: on(60) });
    expect(JSON.stringify(days)).not.toContain('Rough-in');
    // The late task done, what is left is on time. The date rolled up still says how long it ran.
    await run(owner, 'tasks.complete', { id: late });
    got = await run(owner, 'projects.get', { id: p });
    expect(got.milestones[0]).toMatchObject({ late: null, dueOn: on(27) });
    await run(owner, 'milestones.update', { id: m, targetDate: on(-4) });
    expect((await run(owner, 'milestones.list', { projectId: p }))[0].late).toEqual({ days: 4, kind: 'past' });
    await run(owner, 'milestones.complete', { id: m });
    expect((await run(owner, 'milestones.list', { projectId: p }))[0]).toMatchObject({
      late: null,
      completedAt: expect.any(Date),
    });
    await run(owner, 'milestones.delete', { id: m });
    got = await run(owner, 'projects.get', { id: p });
    expect(got.milestones).toEqual([]);
    expect(got.tasks).toHaveLength(3);
  });
  it('keep the order they are given', async () => {
    const p = await project(),
      ids = [];
    for (const name of ['A', 'B', 'C']) ids.push(await milestone(p, { name }));
    await run(owner, 'milestones.rank', { id: ids[2], after: null });
    await run(owner, 'milestones.rank', { id: ids[0], after: ids[1] });
    const names = async () =>
      (await run(owner, 'milestones.list', { projectId: p })).map((m: { name: string }) => m.name);
    expect(await names()).toEqual(['C', 'B', 'A']);
    await refused(run(owner, 'milestones.rank', { id: ids[0], after: await milestone(await project()) }), 404);
  });
  it('take only what is in their own project', async () => {
    const [p, other] = [await project(), await project()],
      m = await milestone(other),
      t = await task({ links: [{ type: 'project', id: p }] });
    await refused(run(owner, 'tasks.set_milestone', { id: t, projectId: p, milestoneId: m }), 400);
    await refused(run(owner, 'work_items.create', { projectId: p, title: 'x', milestoneId: m }), 400);
    await refused(run(owner, 'projects.add_budget_line', { id: p, name: 'x', amountCents: 1, milestoneId: m }), 400);
    // The database says no as well.
    await expect(
      as(owner, () => db().updateTable('taskProjects').set({ milestoneId: m }).where('taskId', '=', t).execute()),
    ).rejects.toThrow(/foreign key/);
  });
  it('follow the project: whoever can’t see or change it can’t see or change them', async () => {
    const p = await project(),
      m = await milestone(p);
    await run(owner, 'work_items.create', { projectId: p, title: 'Dimmer', milestoneId: m });
    await refused(run(kid, 'milestones.list', { projectId: p }), 403);
    await refused(run(kid, 'milestones.update', { id: m, name: 'Mine' }), 403);
    for (const t of ['milestones', 'milestoneMembers', 'workItems', 'taskWaits'] as const)
      expect(await as(kid, () => db().selectFrom(t).select('id').execute())).toEqual([]);
    const reader = await agentFor(owner, ['projects:read', 'tasks:write']);
    expect(await run(reader, 'milestones.list', { projectId: p })).toHaveLength(1);
    await refused(run(reader, 'milestones.update', { id: m, name: 'x' }), 403);
    await refused(run(reader, 'work_items.create', { projectId: p, title: 'x' }), 403);
    const scope = {
      kind: 'member',
      householdId: owner.householdId,
      memberId: owner.memberId,
      agentScopes: ['projects:read', 'tasks:write'],
    } as const;
    await expect(
      withScope(scope, () => db().insertInto('workItems').values({ projectId: p, title: 'x' }).execute()),
    ).rejects.toThrow(/row-level security/);
    expect(
      (await withScope(scope, () => db().deleteFrom('milestones').where('id', '=', m).executeTakeFirst()))
        .numDeletedRows,
    ).toBe(0n);
  });
});

describe('who gets a new task', () => {
  it('is whoever adds it, or nobody, as the project says', async () => {
    const mine = await project(),
      open = await project({ defaultAssignee: 'nobody' }),
      m = await milestone(open);
    const who = async (id: string) => (await run(owner, 'tasks.get', { id })).assigneeId;
    expect(await who(await task({ links: [{ type: 'project', id: mine }] }))).toBe(owner.memberId);
    expect(await who(await task({ title: 'Up for grabs', links: [{ type: 'project', id: open }] }))).toBeNull();
    expect(await who(await task({ title: 'Up for grabs too', milestoneId: m }))).toBeNull();
    expect(await who(await task({ milestoneId: m, assigneeId: adult.memberId }))).toBe(adult.memberId);
    expect(await who(await task({ milestoneId: m }, await agentFor(owner)))).toBeNull();
    // It isn't its maker's to do, so it isn't on their list or Home. Everyone's list has it.
    expect(await titles(owner)).not.toContain('Up for grabs');
    expect(await titles(owner, 'everyone')).toContain('Up for grabs');
    // One nobody has, in no such project, is still its maker's to remember.
    await task({ title: 'For someone', assigneeId: null });
    expect(await titles(owner)).toContain('For someone');
  });
});

describe('a project on hold', () => {
  it('takes its open tasks off every list and the calendar, and nothing in it is late', async () => {
    const p = await project({ targetDate: on(3) }),
      other = await project();
    await task({ title: 'H held', links: [{ type: 'project', id: p }], dueOn: on(5) });
    await task({ title: 'H chore', links: [{ type: 'project', id: p }], assigneeId: kid.memberId, dueOn: on(1) });
    await task({
      title: 'H both',
      links: [
        { type: 'project', id: p },
        { type: 'project', id: other },
      ],
    });
    expect(await titles(kid)).toContain('H chore');
    expect((await run(owner, 'projects.get', { id: p })).late).toEqual({ days: 2, kind: 'runs' });
    await run(owner, 'projects.update', { id: p, status: 'on_hold' });
    expect(await titles(owner)).not.toContain('H held');
    expect(await titles(owner, 'everyone')).not.toContain('H held');
    expect(await titles(owner)).toContain('H both');
    expect(await titles(kid)).not.toContain('H chore');
    const days = JSON.stringify(await run(owner, 'calendar.list', { from: on(0), to: on(9) }));
    expect(days).not.toContain('H held');
    expect(days).not.toContain(p);
    const got = await run(owner, 'projects.get', { id: p });
    expect(got).toMatchObject({ late: null, statusSince: now });
    expect(got.tasks).toHaveLength(3);
    await run(owner, 'projects.update', { id: p, status: 'active' });
    expect(await titles(owner)).toContain('H held');
  });
});

describe('waiting', () => {
  it('says what a task waits for, and tells its person when that is done', async () => {
    const p = await project(),
      m = await milestone(p),
      first = await task({ title: 'W first', milestoneId: m }),
      then = await task({ title: 'W then', assigneeId: adult.memberId, links: [{ type: 'project', id: p }] });
    await run(owner, 'tasks.wait_for', { id: then, on: { type: 'task', id: first } });
    await run(owner, 'tasks.wait_for', { id: then, on: { type: 'milestone', id: m } });
    const line = async () =>
      (await run(owner, 'projects.get', { id: p })).tasks.find((t: { id: string }) => t.id === then).waitingOn;
    expect((await line()).map((w: { name: string }) => w.name).sort()).toEqual(['Rough-in', 'W first']);
    expect((await run(owner, 'tasks.get', { id: first })).holdsUp).toEqual([{ id: then, title: 'W then' }]);
    await run(owner, 'tasks.complete', { id: first });
    expect(await line()).toHaveLength(1);
    expect((await notices(adult)).filter((n) => n.title.includes('W then'))).toEqual([]);
    await run(owner, 'milestones.complete', { id: m });
    expect(await line()).toEqual([]);
    expect((await notices(adult)).filter((n) => n.title.includes('W then'))).toEqual([
      { title: 'Ready to start: W then', link: `/tasks/${then}` },
    ]);
    expect((await run(owner, 'tasks.get', { id: then })).waits.every((w: { done: boolean }) => w.done)).toBe(true);
  });
  it('never closes a circle, through a milestone either', async () => {
    const p = await project(),
      m = await milestone(p),
      a = await task({ milestoneId: m }),
      b = await task({ links: [{ type: 'project', id: p }] });
    await refused(run(owner, 'tasks.wait_for', { id: a, on: { type: 'task', id: a } }), 400);
    await run(owner, 'tasks.wait_for', { id: a, on: { type: 'task', id: b } });
    await refused(run(owner, 'tasks.wait_for', { id: b, on: { type: 'task', id: a } }), 400);
    await refused(run(owner, 'tasks.wait_for', { id: b, on: { type: 'milestone', id: m } }), 400);
    await refused(run(owner, 'tasks.wait_for', { id: a, on: { type: 'milestone', id: m } }), 400);
    const c = await task({ links: [{ type: 'project', id: p }] });
    await run(owner, 'tasks.wait_for', { id: c, on: { type: 'milestone', id: m } });
    await refused(run(owner, 'tasks.set_milestone', { id: c, projectId: p, milestoneId: m }), 400);
    expect((await run(owner, 'tasks.get', { id: c })).links[0].milestone).toBeNull();
  });
  it('shows only what the person can see at both ends', async () => {
    const secret = await task({ title: 'Surprise', assigneeId: owner.memberId }),
      open = await task({ title: 'Open one', assigneeId: teen.memberId });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', secret).execute());
    await run(owner, 'tasks.wait_for', { id: open, on: { type: 'task', id: secret } });
    expect(JSON.stringify(await run(teen, 'tasks.get', { id: open }))).not.toContain('Surprise');
    expect(JSON.stringify(await run(teen, 'tasks.list', {}))).not.toContain('Surprise');
    await refused(run(teen, 'tasks.wait_for', { id: open, on: { type: 'task', id: secret } }), 404);
  });
});

describe('a task that repeats', () => {
  it('starts as long before it is due, in the same milestone until that is complete', async () => {
    const p = await project(),
      m = await milestone(p);
    const id = await task({ milestoneId: m, startOn: on(1), dueOn: on(3), repeat: { unit: 'week', every: 1 } });
    const next = await run(owner, 'tasks.complete', { id });
    let t = await run(owner, 'tasks.get', { id: next.nextId });
    expect(addDays(t.startOn, 2)).toBe(t.dueOn);
    expect(t.links[0].milestone.id).toBe(m);
    await run(owner, 'milestones.complete', { id: m });
    t = await run(owner, 'tasks.get', { id: (await run(owner, 'tasks.complete', { id: t.id })).nextId });
    expect(t.links[0]).toMatchObject({ id: p, milestone: null });
  });
  it('can’t start after it is due', async () => {
    await refused(run(owner, 'tasks.create', { title: 'x', startOn: on(3), dueOn: on(2) }), 400);
    const id = await task({ dueOn: on(3) });
    await refused(run(owner, 'tasks.update', { id, startOn: on(4) }), 400);
    await run(owner, 'tasks.update', { id, startOn: on(4), dueOn: on(5) });
  });
});

describe('work items', () => {
  it('stay in the project until one is made a task, and a task can go back to being one', async () => {
    const p = await project({ defaultAssignee: 'nobody' }),
      m = await milestone(p),
      t = await task({ title: 'I wires', milestoneId: m, assigneeId: owner.memberId });
    const w = await run(owner, 'work_items.create', {
      projectId: p,
      title: 'I dimmer',
      details: 'By the TV',
      taskId: t,
    });
    await refused(run(owner, 'work_items.update', { id: w.id, milestoneId: m, taskId: t }), 400);
    expect(await titles(owner, 'everyone')).not.toContain('I dimmer');
    expect((await run(owner, 'tasks.get', { id: t })).workItems).toMatchObject([{ title: 'I dimmer' }]);
    const made = await run(owner, 'work_items.make_task', { id: w.id, dueOn: on(4) });
    expect(await run(owner, 'tasks.get', { id: made.id })).toMatchObject({
      title: 'I dimmer',
      notes: 'By the TV',
      assigneeId: null,
      dueOn: on(4),
      links: [{ id: p, milestone: { id: m } }],
    });
    expect((await run(owner, 'projects.get', { id: p })).workItems).toEqual([]);
    // Its own work items stay behind, in its milestone.
    const sub = await run(owner, 'work_items.create', { projectId: p, title: 'I cable', taskId: made.id });
    await run(owner, 'tasks.make_work_item', { id: made.id, projectId: p });
    await refused(run(owner, 'tasks.get', { id: made.id }), 404);
    const items = (await run(owner, 'projects.get', { id: p })).workItems;
    expect(items).toMatchObject([
      { id: sub.id, title: 'I cable', milestoneId: m, taskId: null },
      { title: 'I dimmer', details: 'By the TV', milestoneId: m, taskId: null },
    ]);
    await run(owner, 'work_items.update', { id: sub.id, done: true });
    await refused(run(owner, 'work_items.make_task', { id: sub.id }), 409);
  });
  it('outlive their task, unless it was hidden', async () => {
    const p = await project(),
      [open, hidden] = [
        await task({ links: [{ type: 'project', id: p }] }),
        await task({ links: [{ type: 'project', id: p }] }),
      ];
    await run(owner, 'work_items.create', { projectId: p, title: 'Kept', taskId: open });
    await run(owner, 'work_items.create', { projectId: p, title: 'Gift for Ash', taskId: hidden });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', hidden).execute());
    const seen = async (who: Ctx) =>
      (await run(who, 'projects.get', { id: p })).workItems.map((w: { title: string }) => w.title);
    expect(await seen(adult)).toEqual(['Kept']);
    expect(await seen(owner)).toEqual(['Kept', 'Gift for Ash']);
    await run(owner, 'tasks.unlink', { id: open, to: { type: 'project', id: p } });
    await run(owner, 'tasks.delete', { id: hidden });
    expect(await seen(adult)).toEqual(['Kept']);
    expect(await seen(owner)).toEqual(['Kept']);
  });
  it('asks before an agent shows everyone what a hidden task holds', async () => {
    const p = await project(),
      hidden = await task({ title: 'Ring for Ash', links: [{ type: 'project', id: p }] }),
      w = await run(owner, 'work_items.create', { projectId: p, title: 'Her size', taskId: hidden });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', hidden).execute());
    const agent = await agentFor(owner);
    for (const [name, input] of [
      ['work_items.update', { id: w.id, taskId: null }],
      ['work_items.make_task', { id: w.id }],
      ['tasks.make_work_item', { id: hidden, projectId: p }],
    ] as const)
      expect(await run(agent, name, input)).toMatchObject({ status: 'pending_approval' });
    expect((await run(adult, 'projects.get', { id: p })).workItems).toEqual([]);
    const asked = await run(agent, 'work_items.update', { id: w.id, taskId: null });
    await decideApproval(owner, asked.approvalId, true);
    expect((await run(adult, 'projects.get', { id: p })).workItems).toMatchObject([{ title: 'Her size' }]);
  });
  it('needs tasks as well to become one', async () => {
    const p = await project(),
      w = await run(owner, 'work_items.create', { projectId: p, title: 'x' });
    await refused(
      run(await agentFor(owner, ['projects:write', 'tasks:read']), 'work_items.make_task', { id: w.id }),
      403,
    );
    await refused(run(await agentFor(owner, ['projects:write']), 'work_items.make_task', { id: w.id }), 403);
  });
});

describe('the budget', () => {
  it('counts linked purchases, by milestone, for who may see them', async () => {
    const p = await project({ budgetPlannedCents: 100_00 }),
      m = await milestone(p, { budgetPlannedCents: 50_00 }),
      sink = await run(owner, 'purchases.create', { item: 'Sink', purchasedOn: now, priceCents: 30_00 });
    const line = await run(owner, 'projects.add_budget_line', { id: p, name: 'Pipe', amountCents: 5_00 });
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id: sink.id }, milestoneId: m });
    const got = async (who = owner) => {
      const x = await run(who, 'projects.get', { id: p });
      return [x.spentCents, x.milestones[0].spentCents];
    };
    expect(await got()).toEqual([35_00, 30_00]);
    await run(owner, 'projects.update_budget_line', { id: line.id, milestoneId: m });
    expect(await got()).toEqual([35_00, 35_00]);
    expect((await run(owner, 'projects.list')).find((x: { id: string }) => x.id === p).spentCents).toBe(35_00);
    // Linking it again without a milestone leaves it where it is; null takes it out.
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id: sink.id } });
    expect(await got()).toEqual([35_00, 35_00]);
    await run(owner, 'projects.link', { id: p, to: { type: 'purchase', id: sink.id }, milestoneId: null });
    expect(await got()).toEqual([35_00, 5_00]);
    expect((await run(await agentFor(owner, ['projects:read']), 'projects.get', { id: p })).spentCents).toBe(5_00);
    await run(owner, 'milestones.delete', { id: m });
    expect((await run(owner, 'projects.get', { id: p })).spentCents).toBe(35_00);
  });
});

describe('copying a project', () => {
  it('moves every date, starts over, and keeps what waits for what', async () => {
    const p = await project({ targetDate: on(30), budgetPlannedCents: 900, notes: 'Old', defaultAssignee: 'nobody' }),
      m = await milestone(p, { targetDate: on(20), ownerIds: [adult.memberId], budgetPlannedCents: 500 }),
      a = await task({ title: 'C a', milestoneId: m, startOn: on(1), dueOn: on(2), assigneeId: adult.memberId }),
      b = await task({ title: 'C b', links: [{ type: 'project', id: p }] }),
      chore = await task({
        title: 'C chore',
        links: [{ type: 'project', id: p }],
        dueOn: on(1),
        repeat: { unit: 'week', every: 1 },
        repeatTimes: 5,
      });
    await run(owner, 'tasks.wait_for', { id: b, on: { type: 'milestone', id: m } });
    await run(owner, 'tasks.wait_for', { id: b, on: { type: 'task', id: a } });
    await run(owner, 'work_items.create', { projectId: p, title: 'C item', taskId: a });
    await run(owner, 'projects.add_budget_line', { id: p, name: 'Spent', amountCents: 100 });
    await run(owner, 'tasks.complete', { id: a });
    await run(owner, 'tasks.complete', { id: chore });
    await run(owner, 'milestones.complete', { id: m });
    const { id } = await run(owner, 'projects.copy', { id: p, name: 'Attic', startedOn: on(90) });
    const got = await run(owner, 'projects.get', { id }),
      of = (title: string) => got.tasks.find((t: { title: string }) => t.title === title);
    expect(got).toMatchObject({
      name: 'Attic',
      status: 'planned',
      targetDate: on(130),
      budgetPlannedCents: 900,
      spentCents: 0,
      notes: '',
      defaultAssignee: 'nobody',
      progress: { done: 0, total: 3 },
    });
    expect(got.milestones).toMatchObject([
      { targetDate: on(120), completedAt: null, budgetPlannedCents: 500, owners: [{ name: 'Ash' }] },
    ]);
    expect(of('C a')).toMatchObject({
      startOn: on(101),
      dueOn: on(102),
      assigneeId: adult.memberId,
      completedAt: null,
    });
    expect(of('C chore').dueOn).toBe(on(101));
    expect((await run(owner, 'tasks.get', { id: of('C chore').id })).repeatLeft).toBe(5);
    expect(
      of('C b')
        .waitingOn.map((w: { id: string }) => w.id)
        .sort(),
    ).toEqual([of('C a').id, got.milestones[0].id].sort());
    expect(got.workItems).toMatchObject([{ title: 'C item', taskId: of('C a').id }]);

    const bare = await run(owner, 'projects.copy', {
      id: p,
      name: 'Bare',
      startedOn: now,
      tasks: false,
      people: false,
      budget: false,
    });
    expect(await run(owner, 'projects.get', { id: bare.id })).toMatchObject({
      status: 'active',
      milestones: [],
      tasks: [],
      budgetPlannedCents: null,
      owners: [{ name: 'Olive' }],
      workItems: [{ title: 'C item', milestoneId: null, taskId: null }],
    });
  });
  it('brings only what the person can see', async () => {
    const p = await project(),
      hidden = await task({ title: 'C hidden', links: [{ type: 'project', id: p }] });
    await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', hidden).execute());
    const copy = await run(adult, 'projects.copy', { id: p, name: 'Again', startedOn: now });
    expect((await run(owner, 'projects.get', { id: copy.id })).tasks).toEqual([]);
    const own = await run(owner, 'projects.copy', { id: p, name: 'Again', startedOn: now });
    expect((await run(adult, 'projects.get', { id: own.id })).tasks).toEqual([]);
    expect((await run(owner, 'projects.get', { id: own.id })).tasks).toHaveLength(1);
  });
});

it('deleting a project frees what waited for its milestones', async () => {
  const p = await project(),
    m = await milestone(p),
    t = await task();
  await run(owner, 'tasks.wait_for', { id: t, on: { type: 'milestone', id: m } });
  await run(owner, 'projects.delete', { id: p });
  expect((await run(owner, 'tasks.get', { id: t })).waits).toEqual([]);
  await refused(run(owner, 'milestones.update', { id: m, name: 'x' }), 404);
});

describe('at the same time', () => {
  it('one work item makes one task, and one task one work item', async () => {
    const p = await project(),
      w = await run(owner, 'work_items.create', { projectId: p, title: 'Once' });
    const made = await Promise.allSettled([1, 2, 3].map(() => run(owner, 'work_items.make_task', { id: w.id })));
    expect(made.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const { tasks } = await run(owner, 'projects.get', { id: p });
    expect(tasks).toHaveLength(1);
    const back = await Promise.allSettled(
      [1, 2, 3].map(() => run(owner, 'tasks.make_work_item', { id: tasks[0].id, projectId: p })),
    );
    expect(back.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await run(owner, 'projects.get', { id: p })).workItems).toHaveLength(1);
  });
  it('the last two things a task waits for are done, and its person is told', async () => {
    for (let n = 0; n < 8; n++) {
      const [a, b] = [await task(), await task()],
        x = await task({ title: `Both ${n}`, assigneeId: adult.memberId });
      for (const id of [a, b]) await run(owner, 'tasks.wait_for', { id: x, on: { type: 'task', id } });
      await Promise.all([a, b].map((id) => run(owner, 'tasks.complete', { id })));
      expect((await notices(adult)).filter((x) => x.title === `Ready to start: Both ${n}`)).toHaveLength(1);
    }
  });
  it('a copy never has a task that waits for itself', async () => {
    const p = await project(),
      [m1, m2] = [await milestone(p), await milestone(p)],
      t = await task({ milestoneId: m1 });
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const copy = await run(owner, 'projects.copy', { id: p, name: 'C', startedOn: now });
        const got = await run(owner, 'projects.get', { id: copy.id }),
          [c] = got.tasks;
        expect(c.waitingOn.map((w: { id: string }) => w.id)).not.toContain(
          c.links.find((l: { id: string }) => l.id === copy.id).milestone.id,
        );
      }).concat(
        (async () => {
          for (let n = 0; n < 5; n++) {
            await run(owner, 'tasks.set_milestone', { id: t, projectId: p, milestoneId: m2 });
            await run(owner, 'tasks.wait_for', { id: t, on: { type: 'milestone', id: m1 } });
            await run(owner, 'tasks.stop_waiting', { id: t, on: { type: 'milestone', id: m1 } });
            await run(owner, 'tasks.set_milestone', { id: t, projectId: p, milestoneId: m1 });
          }
        })(),
      ),
    );
  });
});
it('a copy without tasks leaves behind the work items of a hidden one', async () => {
  const p = await project(),
    hidden = await task({ links: [{ type: 'project', id: p }] });
  await run(owner, 'work_items.create', { projectId: p, title: 'Ring size', taskId: hidden });
  await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', hidden).execute());
  const copy = await run(owner, 'projects.copy', { id: p, name: 'Again', startedOn: now, tasks: false });
  expect((await run(owner, 'projects.get', { id: copy.id })).workItems).toEqual([]);
});
it('a copied yearly task comes back on its new day', async () => {
  const p = await project({ startedOn: '2031-03-01' });
  await task({
    dueOn: '2031-03-15',
    repeat: { every: 1, unit: 'year', day: 15 },
    links: [{ type: 'project', id: p }],
  });
  const copy = await run(owner, 'projects.copy', { id: p, name: 'Later', startedOn: '2031-03-11' }),
    [t] = (await run(owner, 'projects.get', { id: copy.id })).tasks;
  expect(await run(owner, 'tasks.complete', { id: t.id })).toMatchObject({ nextDueOn: '2032-03-25' });
});
it('a deleted task holds nothing up', async () => {
  const [a, b, gone] = [await task(), await task(), await task()];
  await run(owner, 'tasks.wait_for', { id: a, on: { type: 'task', id: gone } });
  await run(owner, 'tasks.wait_for', { id: gone, on: { type: 'task', id: b } });
  await run(owner, 'tasks.delete', { id: gone });
  await run(owner, 'tasks.wait_for', { id: b, on: { type: 'task', id: a } });
  expect((await run(owner, 'tasks.get', { id: b })).waits).toMatchObject([{ id: a }]);
});
it('asks an adult before a Teen’s agent adds to a project, and the Teen about what is hidden', async () => {
  const p = await project(),
    agent = await agentFor(teen),
    mine = await task({ links: [{ type: 'project', id: p }] }, teen),
    secret = await task({ links: [{ type: 'project', id: p }] }, teen);
  await system(() => db().updateTable('tasks').set({ private: true }).where('id', '=', secret).execute());
  const audience = async (name: string, input: object) => {
    const { approvalId } = await run(agent, name, input);
    return (
      await system(() =>
        db().selectFrom('approvals').select('audience').where('id', '=', approvalId).executeTakeFirstOrThrow(),
      )
    ).audience;
  };
  expect(await audience('tasks.make_work_item', { id: mine, projectId: p })).toBe('adults');
  const { id } = await run(agent, 'work_items.create', { projectId: p, title: 'Band', taskId: secret });
  expect(await audience('work_items.delete', { id })).toBe('person');
  expect(await audience('work_items.create', { projectId: p, title: 'Paint' })).toBe('adults');
});

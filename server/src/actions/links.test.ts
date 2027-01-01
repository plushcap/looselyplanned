import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { loadCtx } from '../auth/service.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { decideApproval } from '../services/approvals.ts';
import { retention } from '../services/jobs.ts';
import { addMember, agentFor, as, freshHousehold } from '../test/helpers.ts';
import { registry } from './registry.ts';

let owner: Ctx, adult: Ctx, teen: Ctx, kid: Ctx;
const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const system = <T>(fn: () => Promise<T>) => withScope({ kind: 'system', householdId: owner.householdId }, fn);
type Type = 'project' | 'purchase' | 'trip' | 'auto' | 'routine';
type Place = { type: Type; id: string };
const make = async (type: Type, name: string = type): Promise<Place> => ({
  type,
  id:
    type === 'routine'
      ? (
          await run(owner, 'autos.create_routine', {
            autoId: (await make('auto', 'Van')).id,
            name,
            repeat: { every: 6, unit: 'month' },
          })
        ).id
      : (await run(owner, `${type}s.create`, type === 'purchase' ? { item: name } : { name })).id,
});
let n = 0;
const page = () => `https://a.example/${++n}`;
const add = async (on: Place, more: object = {}, who = owner): Promise<string> =>
  (await run(who, 'links.add', { on, url: page(), ...more })).id;
const linksOf = async ({ type, id }: Place, who = owner) => (await run(who, `${type}s.get`, { id })).links;
const stored = () => system(async () => (await db().selectFrom('webLinks').select('id').execute()).map((l) => l.id));
/** What one role may do with an area, until it is put back. */
async function allow(role: string, area: string, level: string) {
  await system(() =>
    sql`update role_access set level = ${level}::access_level where role = ${role} and area = ${area}`.execute(db()),
  );
}
/** The person as the next request finds them. */
const again = async (who: Ctx): Promise<Ctx> => (await withAuth(() => loadCtx(who.memberId)))!;

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  [adult, teen, kid] = [
    await addMember(owner, 'Ash', 'adult'),
    await addMember(owner, 'Tam', 'teen'),
    await addMember(owner, 'Kit', 'kid'),
  ];
});

describe('a link', () => {
  it('is kept once, on anything, and changed on all of it', async () => {
    const on = await Promise.all((['project', 'purchase', 'trip', 'auto'] as const).map((t) => make(t, `My ${t}`))),
      id = await add(on[0]!, { title: ' How to ', url: 'youtu.be/abc' });
    for (const x of on.slice(1)) await run(owner, 'links.put_on', { id, on: x });
    // Put there twice, it is there once.
    await run(owner, 'links.put_on', { id, on: on[1] });
    expect(await run(owner, 'links.update', { id, title: 'Start to finish' })).toEqual({ id });
    for (const x of on) {
      const [l, ...more] = await linksOf(x);
      expect(more).toEqual([]);
      expect(l).toMatchObject({ id, title: 'Start to finish', url: 'https://youtu.be/abc' });
      expect(l.on.map((o: any) => o.name).toSorted()).toEqual(['My auto', 'My project', 'My purchase', 'My trip']);
    }
  });
  it('shows on a house and on routine maintenance', async () => {
    const { id } = await run(owner, 'purchases.create', { item: 'Maple house' });
    const routine = await make('routine', 'Change the oil'),
      l = await add(routine, { title: 'Oil' });
    await run(owner, 'links.put_on', { id: l, on: { type: 'purchase', id } });
    const [there] = await linksOf({ type: 'purchase', id });
    expect(there.on).toContainEqual(
      expect.objectContaining({ type: 'routine', name: 'Van · Change the oil', autoId: expect.any(String) }),
    );
  });
  it('is the one saved already when it is the same page with the same title', async () => {
    const [a, b] = [await make('project'), await make('trip')],
      url = page(),
      id = await add(a, { url, title: 'Same' });
    expect(await add(b, { url, title: 'Same' })).toBe(id);
    expect(await add(b, { url, title: 'Another' })).not.toBe(id);
    await refused(add(a, { url, title: 'Same' }), 409);
    const made = await run(owner, 'projects.create', {
      name: 'New',
      webLinks: [{ url, title: 'Same' }, { url }, { url }],
    });
    const links = await linksOf({ type: 'project', id: made.id });
    expect(links).toHaveLength(2);
    expect(links[0].id).toBe(id);
  });
  it('stays on the rest when it is taken off one, and goes with the last', async () => {
    const [a, b] = [await make('project'), await make('auto')],
      id = await add(a);
    await run(owner, 'links.put_on', { id, on: b });
    await run(owner, 'links.take_off', { id, from: a });
    expect(await linksOf(a)).toEqual([]);
    expect(await linksOf(b)).toMatchObject([{ id, on: [{ id: b.id }] }]);
    await refused(run(owner, 'links.take_off', { id, from: a }), 404);
    await run(owner, 'links.take_off', { id, from: b });
    expect(await stored()).not.toContain(id);
    await refused(run(owner, 'links.put_on', { id, on: a }), 404);
  });
  it('doesn’t show on, or from, what is deleted, and is gone once that is gone for good', async () => {
    const [a, b] = [await make('trip', 'Gone trip'), await make('project')],
      both = await add(a),
      only = await add(a, { title: 'Only on the trip' });
    await run(owner, 'links.put_on', { id: both, on: b });
    await run(owner, 'trips.delete', { id: a.id });
    expect((await linksOf(b))[0].on).toMatchObject([{ id: b.id }]);
    expect((await run(owner, 'links.list', { search: 'only trip' })).links).toEqual([]);
    await refused(add(a), 400);
    await refused(run(owner, 'links.put_on', { id: both, on: a }), 400);
    await system(() => sql`update trips set deleted_at = now() - interval '40 days' where id = ${a.id}`.execute(db()));
    await retention(owner.householdId);
    const left = await stored();
    expect(left).toContain(both);
    expect(left).not.toContain(only);
  });
  it('is found by any words of its title and address, without those on something already', async () => {
    const a = await make('project'),
      b = await make('trip'),
      id = await add(a, { title: 'Fix a 100% leaky tap', url: 'https://plumbing.example/tap' });
    const found = async (more: object) =>
      (await run(owner, 'links.list', more)).links.map((l: { id: string }) => l.id) as string[];
    expect(await found({ search: 'plumbing LEAKY' })).toEqual([id]);
    expect(await found({ search: '100%' })).toEqual([id]);
    expect(await found({ search: 'leaky roof' })).toEqual([]);
    expect(await found({ search: 'leaky', notOn: b })).toEqual([id]);
    expect(await found({ search: 'leaky', notOn: a })).toEqual([]);
    expect(await found({ limit: 1 })).toEqual([id]);
    expect(await found({ limit: 1, offset: 1 })).not.toEqual([id]);
  });
  it('is there once, and fits on a thing with fewer than 100', async () => {
    const a = await make('project'),
      url = page();
    await Promise.allSettled([1, 2, 3].map(() => add(a, { url })));
    expect(await linksOf(a)).toHaveLength(1);
    await system(() =>
      sql`with l as (insert into web_links (title, url) select 'n' || n, 'https://a.example/n' from generate_series(1, 99) n returning id)
        insert into web_link_items (link_id, project_id) select id, ${a.id}::uuid from l`.execute(db()),
    );
    await refused(add(a), 409);
    await refused(run(owner, 'links.put_on', { id: await add(await make('trip')), on: a }), 409);
    // Nor does another link come to say the same there by being put on it.
    const [c, d] = [await make('project'), await make('trip')],
      twin = await add(d, { url, title: 'Twin' });
    await add(c, { url, title: 'One' });
    await run(owner, 'links.update', { id: twin, title: 'One' });
    await refused(run(owner, 'links.put_on', { id: twin, on: c }), 409);
    const offered = (await run(owner, 'links.list', { notOn: c })).links.map((l: any) => l.id);
    expect(offered).not.toContain(twin);
  });
  it('comes with two new things at once, whatever order each names them in', async () => {
    const a = await make('project'),
      webLinks = [];
    for (let i = 0; i < 20; i++) {
      webLinks.push({ url: page(), title: '' });
      await add(a, webLinks.at(-1));
    }
    for (let i = 0; i < 4; i++) {
      const [one, other] = await Promise.all([
        run(owner, 'projects.create', { name: 'One way', webLinks }),
        run(adult, 'purchases.create', { item: 'The other', links: webLinks.toReversed() }),
      ]);
      expect(await linksOf({ type: 'project', id: one.id })).toHaveLength(20);
      expect(await linksOf({ type: 'purchase', id: other.id })).toHaveLength(20);
    }
  });
  it('added while it is changed or taken off is still the page that was added', async () => {
    const [a, b] = [await make('project'), await make('trip')];
    for (let i = 0; i < 8; i++) {
      const url = page(),
        id = await add(a, { url });
      const [, added] = await Promise.all([
        i % 2 ? run(owner, 'links.take_off', { id, from: a }) : run(owner, 'links.update', { id, url: `${url}/moved` }),
        add(b, { url }),
      ]);
      const got = (await linksOf(b)).find((l: any) => l.id === added);
      // Changed after it was added, it is changed there too.
      expect([url, ...(added === id ? [`${url}/moved`] : [])]).toContain(got.url);
    }
  });
  it('is one thing to two people at once', async () => {
    const [a, b, c] = [await make('project'), await make('trip'), await make('auto')];
    for (let i = 0; i < 8; i++) {
      const id = await add(a);
      const done = await Promise.allSettled([
        run(owner, 'links.take_off', { id, from: a }),
        run(owner, 'links.put_on', { id, on: b }),
        run(adult, 'links.update', { id, title: `Round ${i}` }),
        run(adult, 'links.put_on', { id, on: c }),
      ]);
      for (const d of done) if (d.status === 'rejected') expect([400, 404]).toContain(d.reason.status);
      const on =
        (await linksOf(b)).filter((l: any) => l.id === id).length +
        (await linksOf(c)).filter((l: any) => l.id === id).length;
      expect((await stored()).includes(id)).toBe(on > 0);
    }
  });
});

describe('who sees and changes a link', () => {
  it('follows what it is on', async () => {
    const [trip, project] = [await make('trip', 'Lake'), await make('project', 'Secret gift')],
      id = await add(project, { title: 'Gift ideas' });
    await allow('kid', 'projects', 'none');
    await allow('kid', 'trips', 'view');
    const k = await again(kid);
    const seen = async () => (await run(k, 'links.list', { search: 'gift ideas' })).links;
    expect(await seen()).toEqual([]);
    // Its id is not enough to read it, or to put it where it would be seen.
    await refused(run(k, 'links.put_on', { id, on: trip }), 403);
    await refused(run(k, 'links.update', { id, title: 'X' }), 404);
    await run(owner, 'links.put_on', { id, on: trip });
    expect(await seen()).toMatchObject([{ id, on: [{ name: 'Lake' }] }]);
    expect(JSON.stringify(await linksOf(trip, k))).not.toContain('Secret');
    await refused(run(k, 'links.update', { id, title: 'X' }), 403);
    await refused(run(k, 'links.take_off', { id, from: trip }), 403);
    await refused(add(trip, {}, k), 403);
  });
  it('changes it only where they may, and leaves it as it was elsewhere', async () => {
    const [trip, project] = [await make('trip'), await make('project')],
      id = await add(project, { title: 'Before' });
    await run(owner, 'links.put_on', { id, on: trip });
    for (const level of ['none', 'view']) {
      await allow('teen', 'projects', level);
      await allow('teen', 'trips', 'all');
      const t = await again(teen),
        { id: own } = await run(t, 'links.update', { id: (await linksOf(trip))[0].id, title: `After ${level}` });
      expect(await linksOf(trip)).toMatchObject([{ id: own, title: `After ${level}` }]);
      expect(await linksOf(project)).toMatchObject([{ id, title: 'Before' }]);
      await refused(run(t, 'links.put_on', { id: own, on: project }), 403);
    }
    // Saved as it was, it isn't another link.
    const kept = await add(trip, { title: 'As is' });
    await run(owner, 'links.put_on', { id: kept, on: project });
    for (const set of [{}, { title: 'As is' }])
      expect(await run(await again(teen), 'links.update', { id: kept, ...set })).toEqual({ id: kept });
    // What they can't see keeps it when they take it off all they do.
    await run(owner, 'links.put_on', { id, on: trip });
    await allow('teen', 'projects', 'none');
    await run(await again(teen), 'links.take_off', { id, from: trip });
    expect((await linksOf(project)).map((l: any) => l.id)).toEqual([id, kept]);
  });
  it('is decided by the database, whatever the code asks', async () => {
    const [trip, project] = [await make('trip'), await make('project')],
      hidden = await add(project);
    await allow('teen', 'projects', 'none');
    await allow('teen', 'trips', 'all');
    const t = await again(teen);
    const put = (linkId: string, on: object) =>
      as(t, () =>
        db()
          .insertInto('webLinkItems')
          .values({ linkId, ...on })
          .execute(),
      );
    await expect(put(hidden, { tripId: trip.id })).rejects.toMatchObject({ code: '42501' });
    const own = await add(trip);
    await expect(put(own, { projectId: project.id })).rejects.toMatchObject({ code: '42501' });
    await as(t, async () => {
      expect(await db().selectFrom('webLinks').select('id').where('id', '=', hidden).execute()).toEqual([]);
      const changed = await db().updateTable('webLinks').set({ title: 'X' }).where('id', '=', own).executeTakeFirst();
      expect(Number(changed.numUpdatedRows)).toBe(0);
      const gone = await db().deleteFrom('webLinkItems').where('linkId', '=', hidden).executeTakeFirst();
      expect(Number(gone.numDeletedRows)).toBe(0);
    });
    await expect(
      as(t, () => db().insertInto('webLinks').values({ url: 'https://a.example/x' }).execute()),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('a person’s agent', () => {
  it('asks before a link is deleted, or leads somewhere else, and not before it is taken off one of several', async () => {
    const agent = await agentFor(owner),
      [a, b] = [await make('project', 'Deck'), await make('trip')],
      id = await add(a, { title: 'Plans', url: 'https://plans.example/1' }, agent);
    const detail = async (r: { approvalId: string }) => {
      const x = (await run(owner, 'approvals.list')).find((y: any) => y.id === r.approvalId);
      return [x.reason, Object.fromEntries(x.details)];
    };
    const off = await run(agent, 'links.take_off', { id, from: a });
    expect(await detail(off)).toEqual([
      'This link is on nothing else, so it is deleted.',
      expect.objectContaining({
        Removes: '“Plans · https://plans.example/1” (link)',
        From: '“Deck” (project)',
      }),
    ]);
    // On something else by then, it is only taken off: less than was asked.
    await run(agent, 'links.put_on', { id, on: b });
    await decideApproval(owner, off.approvalId, true);
    expect(await linksOf(b)).toMatchObject([{ id }]);
    await run(agent, 'links.update', { id, title: 'The plans' });
    const moved = await run(agent, 'links.update', { id, url: 'https://else.example/' });
    expect((await detail(moved))[0]).toBe('Replaces the page this link opens.');
    await decideApproval(owner, moved.approvalId, true);
    expect(await linksOf(b)).toMatchObject([{ title: 'The plans', url: 'https://else.example/' }]);
    // Where else it changes is said, and agreed to only as it was then.
    await run(agent, 'links.put_on', { id, on: a });
    const both = await run(agent, 'links.update', { id, url: 'https://third.example/' });
    expect((await detail(both))[0]).toBe('Replaces the page this link opens on 2 things.');
    await run(agent, 'links.take_off', { id, from: a });
    await refused(decideApproval(owner, both.approvalId, true), 409);
    // What is deleted doesn't keep it.
    const gone = await make('auto');
    await run(owner, 'links.put_on', { id, on: gone });
    await run(owner, 'autos.delete', { id: gone.id });
    const alone = await run(agent, 'links.update', { id, url: 'https://fourth.example/' });
    expect((await detail(alone))[0]).toBe('Replaces the page this link opens.');
    const last = await run(agent, 'links.take_off', { id, from: b });
    await decideApproval(owner, last.approvalId, true);
    expect(await linksOf(b)).toEqual([]);
  });
  it('reaches only the areas its client was given', async () => {
    const [trip, project] = [await make('trip'), await make('project')],
      shared = await add(project, { title: 'Both' }),
      hidden = await add(project, { title: 'Only the project' });
    await run(owner, 'links.put_on', { id: shared, on: trip });
    const agent = await agentFor(owner, ['trips:write']);
    expect((await run(agent, 'links.list')).links.map((l: any) => l.title)).not.toContain('Only the project');
    await refused(run(agent, 'links.put_on', { id: hidden, on: trip }), 404);
    await refused(add(project, {}, agent), 403);
    await run(agent, 'links.update', { id: shared, title: 'Trip only' });
    expect((await linksOf(project)).map((l: any) => l.title)).toEqual(['Both', 'Only the project']);
    const reader = await agentFor(owner, ['trips:read', 'projects:read']);
    expect(await linksOf(trip, reader)).toHaveLength(1);
    // It is still on what this client can't see, so nobody is asked about a delete.
    const both = await add(project);
    await run(owner, 'links.put_on', { id: both, on: trip });
    expect(await run(agent, 'links.take_off', { id: both, from: trip })).not.toHaveProperty('approvalId');
    expect(await stored()).toContain(both);
    await refused(run(reader, 'links.update', { id: shared, title: 'X' }), 403);
    await refused(run(reader, 'links.take_off', { id: shared, from: project }), 403);
    await refused(run(reader, 'links.put_on', { id: hidden, on: trip }), 403);
  });
  it('of a Teen asks the adults first, and is refused at once what would be refused', async () => {
    await allow('teen', 'trips', 'all');
    await allow('teen', 'projects', 'none');
    const agent = await agentFor(teen),
      [trip, project] = [await make('trip'), await make('project')];
    await refused(add(project, {}, agent), 403);
    const asked = await run(agent, 'links.add', { on: trip, url: page(), title: 'Map' });
    expect(asked.status).toBe('pending_approval');
    await decideApproval(adult, asked.approvalId, true);
    const [{ id }] = await linksOf(trip);
    await refused(run(agent, 'links.add', { on: trip, url: (await linksOf(trip))[0].url, title: 'Map' }), 409);
    const other = await make('trip');
    await run(owner, 'links.put_on', { id, on: other });
    const named = await run(agent, 'links.update', { id, title: 'The map' });
    expect((await run(adult, 'approvals.list')).find((x: any) => x.id === named.approvalId).reason).toContain(
      'Changes this link on 2 things.',
    );
    await run(owner, 'links.take_off', { id, from: other });
    const off = await run(agent, 'links.take_off', { id, from: trip });
    await refused(decideApproval(teen, off.approvalId, true), 404);
    await decideApproval(adult, off.approvalId, true);
    expect(await linksOf(trip)).toEqual([]);
  });
});

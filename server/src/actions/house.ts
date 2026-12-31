import { nextDate, repeatRule, showsFrom } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, dropsAny, given, id, name, some, text } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { forbidden, invalid } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { deleteRoutine, holdRoutineOf, sharedCategory, turnsOf } from '../services/autos.ts';
import { findFolder } from '../services/folders.ts';
import { correctTurn, finishTurn, getHome, holdHomeOf, homes, routinesOf, upcomingOf } from '../services/house.ts';
import { assertMembers, linkTask } from '../services/links.ts';
import {
  createPart,
  kindsOf,
  linksKept,
  needKey,
  needKeys,
  needs,
  partFields,
  setNeeds,
  setWebLinks,
  specsOf,
  storeUrls,
  updatePart,
  used,
  webLinks,
  webLinksOf,
} from '../services/parts.ts';
import { lockRoutineCategories, requireTasks } from '../services/planning.ts';
import { spending } from './milestones.ts';
import { allTasksOf, progress } from './plans.ts';
import { coverage } from './records.ts';
import { getTask, insertTask } from './tasks.ts';

const roomFields = {
  name: name(60).describe('Such as Kitchen, or Outside for the whole of it.'),
  isOutside: z.boolean().describe('Whether it is outside, such as the siding or the yard.'),
  notes: text(),
};
const paintFields = {
  place: name(80).describe('What is painted, such as Walls or Trim.'),
  brand: text(120).describe('Brand and line.'),
  color: text(120).describe('The color’s name.'),
  code: text(60).describe('Its code.'),
  finish: text(60).describe('Such as Eggshell.'),
  swatch: z
    .string()
    .toLowerCase()
    .regex(/^#[0-9a-f]{6}$/, 'Use a color such as #c8d4c0.')
    .nullable()
    .describe('About how it looks on a screen, such as #c8d4c0.'),
  paintedOn: date.nullable(),
  leftOver: text(120).describe('What is left of it, and where.'),
  notes: text(1000),
};
const place = text(80).default('').describe('Where it goes, when it takes more than one, such as Upstairs hall.');
const kept = {
  steps: text().describe('How to do it, a step on each line.'),
  links: webLinks,
  supplies: z
    .array(needs.extend({ place }))
    .max(50)
    .describe('What it uses, by kind, such as Furnace filter 16x25x1. The whole list. A new kind is added.'),
};
const doneFields = {
  doneOn: date,
  memberId: id.nullable().describe('Who here did it, or null for someone else.'),
  notes: text().describe('What to know next time.'),
  supplies: z.array(used.extend({ place })).max(50).describe('What was used. The whole list. It comes off the count.'),
};
const supplyFields = {
  ...partFields,
  applianceId: id.nullable().describe('The purchase in this house that it is for, such as the dishwasher.'),
};
/** A supply is for something in the same house. */
async function checkAppliance(homeId: string, applianceId: string | null | undefined): Promise<void> {
  if (!applianceId) return;
  const there = await db()
    .selectFrom('purchases')
    .select('id')
    .where('id', '=', applianceId)
    .where('homeId', '=', homeId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!there) throw invalid('That appliance isn’t in this house.');
}
const area = { area: 'purchases', need: 'all', mcp: 'open' } as const;
/** Before anyone is asked to approve what would then be refused. */
const alsoTasks = (ctx: Ctx): null => {
  requireTasks(ctx);
  return null;
};
/** The rooms inside first, each by name. */
const inOrder = (a: { name: string; isOutside: boolean }, b: { name: string; isOutside: boolean }): number =>
  Number(a.isOutside) - Number(b.isOutside) || a.name.localeCompare(b.name);
const orNone = (ids: string[]) => [...ids, sql<string>`null`];
/** The newest photo of each house itself, not of a room or of how something is done. */
const photosOf = async (homeIds: string[]) =>
  (
    await sql<{ homeId: string; id: string }>`select distinct on (f.purchase_id) f.purchase_id as home_id, d.id
      from folders f join documents d on d.folder_id = f.id
      where f.purchase_id = any(${homeIds}::uuid[]) and f.deleted_at is null and d.deleted_at is null and d.kind = 'photo'
        and d.mime in ('image/jpeg', 'image/png', 'image/webp')
        and not exists (select 1 from document_links l where l.document_id = d.id and (l.room_id is not null or l.routine_id is not null))
      order by f.purchase_id, d.created_at desc, d.id desc`.execute(db())
  ).rows;

export const house = {
  'house.list': action({
    summary: 'List the houses, their rooms, and how much of their routine maintenance is overdue or due soon',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async () => {
      const all = await homes(),
        ids = all.map((h) => h.id);
      if (!ids.length) return [];
      const [rooms, routines, photos] = [
        await db()
          .selectFrom('rooms')
          .select(['id', 'homeId', 'name', 'isOutside'])
          .where('homeId', 'in', ids)
          .execute(),
        await upcomingOf(ids),
        await photosOf(ids),
      ];
      return all.map((h) => {
        const its = routines.filter((r) => r.homeId === h.id);
        return {
          ...h,
          photoId: photos.find((p) => p.homeId === h.id)?.id ?? null,
          overdue: its.filter((r) => r.state === 'late').length,
          soon: its.filter((r) => r.state === 'soon').length,
          routines: its.length,
          rooms: rooms
            .filter((r) => r.homeId === h.id)
            .map(({ homeId: _h, ...r }) => r)
            .toSorted(inOrder),
        };
      });
    },
  }),
  'house.get': action({
    summary:
      'One house: rooms and their paint, routine maintenance with how to do it and when it was done, supplies on hand, sizes, appliances, projects and other tasks',
    area: 'purchases',
    effect: 'read',
    mcp: 'open',
    input: byId,
    run: async (ctx, i) => {
      const home = await getHome(i.id),
        now = await today(),
        routines = await routinesOf(home.id),
        rooms = (await db().selectFrom('rooms').selectAll().where('homeId', '=', home.id).execute()).toSorted(inOrder),
        roomIds = rooms.map((r) => r.id),
        taskIds = routines.map((r) => r.taskId),
        routineIds = routines.map((r) => r.id);
      const appliances = await db()
        .selectFrom('purchases as p')
        .select((eb) => [
          'p.id',
          'p.item as name',
          'p.model',
          'p.store',
          'p.roomId',
          'p.purchasedOn',
          eb
            .selectFrom('warranties as w')
            .select((e) => e.fn.max('w.coveredUntil').as('until'))
            .whereRef('w.purchaseId', '=', 'p.id')
            .as('coveredUntil'),
        ])
        .where('p.homeId', '=', home.id)
        .where('p.deletedAt', 'is', null)
        .orderBy('p.item')
        .orderBy('p.id')
        .execute();
      const things = [home.id, ...appliances.map((a) => a.id)];
      const [links, taskRooms, taskThings, { rows: files }, paints, projects] = [
        await webLinksOf('routineId', routineIds),
        await db()
          .selectFrom('taskRooms')
          .select(['taskId', 'roomId'])
          .where('taskId', 'in', orNone(taskIds))
          .execute(),
        await db()
          .selectFrom('taskPurchases')
          .select(['taskId', 'purchaseId'])
          .where('taskId', 'in', orNone(taskIds))
          .execute(),
        await sql<{ of: string; n: number }>`select coalesce(l.routine_id, l.room_id) as of, count(*)::int as n
          from document_links l join documents d on d.id = l.document_id where d.deleted_at is null
            and (l.routine_id = any(${routineIds}::uuid[]) or l.room_id = any(${roomIds}::uuid[])) group by 1`.execute(
          db(),
        ),
        await db().selectFrom('paints').selectAll().where('roomId', 'in', orNone(roomIds)).orderBy('id').execute(),
        await db()
          .selectFrom('projects as p')
          .select(['p.id', 'p.name', 'p.status', 'p.startedOn', 'p.targetDate'])
          .where('p.deletedAt', 'is', null)
          .where(
            sql<boolean>`(p.id in (select project_id from project_purchases where purchase_id = any(${things}::uuid[]))
              or p.id in (select project_id from project_rooms where room_id = any(${roomIds}::uuid[])))`,
          )
          .orderBy(sql`p.status = 'done'`)
          .orderBy('p.startedOn', 'desc')
          .orderBy('p.id', 'desc')
          .limit(200)
          .execute(),
      ];
      const projectIds = projects.map((p) => p.id),
        [done, spent, inRooms, onThings] = [
          await progress('project', projectIds),
          await spending(projectIds),
          await db()
            .selectFrom('projectRooms')
            .select(['projectId', 'roomId'])
            .where('projectId', 'in', orNone(projectIds))
            .where('roomId', 'in', orNone(roomIds))
            .execute(),
          await db()
            .selectFrom('projectPurchases')
            .select(['projectId', 'purchaseId'])
            .where('projectId', 'in', orNone(projectIds))
            .where('purchaseId', 'in', things)
            .execute(),
        ];
      const filesOn = (x: string) => files.find((f) => f.of === x)?.n ?? 0;
      return {
        ...home,
        photoId: (await photosOf([home.id]))[0]?.id ?? null,
        rooms: rooms.map(({ householdId: _h, createdBy: _c, createdAt: _a, updatedAt: _u, homeId: _o, ...r }) => ({
          ...r,
          paints: paints
            .filter((p) => p.roomId === r.id)
            .map(({ householdId: _h2, createdAt: _a2, updatedAt: _u2, roomId: _r, ...p }) => p),
          files: filesOn(r.id),
        })),
        routines: routines.map(({ homeId: _h, ...r }) => ({
          ...r,
          roomIds: taskRooms.filter((l) => l.taskId === r.taskId).map((l) => l.roomId),
          applianceIds: taskThings
            .filter((l) => l.taskId === r.taskId && l.purchaseId !== home.id)
            .map((l) => l.purchaseId),
          links: links.filter((l) => l.of === r.id).map(({ of: _o, ...l }) => l),
          files: filesOn(r.id),
        })),
        kinds: (await kindsOf(home.id)).map((k) => ({
          ...k,
          parts: k.parts.map((p) => ({
            ...p,
            applianceId: things.includes(p.applianceId ?? '') ? p.applianceId : null,
          })),
        })),
        ...(await specsOf(home.id)),
        appliances: appliances.map((a) => ({ ...a, coverage: coverage(a.coveredUntil, now) })),
        projects: projects.map((p) => ({
          ...p,
          progress: done.get(p.id) ?? { done: 0, total: 0 },
          spentCents: spent.filter((s) => s.projectId === p.id).reduce((n, s) => n + s.cents, 0),
          roomIds: inRooms.filter((l) => l.projectId === p.id).map((l) => l.roomId),
          applianceIds: onThings
            .filter((l) => l.projectId === p.id && l.purchaseId !== home.id)
            .map((l) => l.purchaseId),
        })),
        // Those of its routine maintenance are above.
        tasks: await allTasksOf(ctx, 'purchase', home.id, { but: 'routines' }),
        folder:
          ctx.access.documents === 'none' ? null : ((await findFolder({ type: 'purchase', id: home.id })) ?? null),
      };
    },
  }),

  // ── Rooms and paint ──
  'house.create_room': action({
    ...area,
    summary: 'Add a room to a house, or its outside',
    effect: 'write',
    input: z.strictObject({ homeId: id, ...some(roomFields), name: roomFields.name }),
    run: async (_ctx, i) => {
      await getHome(i.homeId, true);
      return db()
        .insertInto('rooms')
        .values({ ...given(i), homeId: i.homeId, name: i.name })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'house.update_room': action({
    ...area,
    summary: 'Change a room',
    effect: 'write',
    input: z.strictObject({ id, ...some(roomFields) }),
    run: async (_ctx, { id: roomId, ...i }) => {
      await holdHomeOf('rooms', roomId, 'room');
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('rooms').set(set).where('id', '=', roomId).execute();
    },
  }),
  'house.delete_room': action({
    ...area,
    summary: 'Delete a room and its paint. Its appliances, tasks, projects and files stay with the house',
    effect: 'delete',
    input: byId,
    run: async (_ctx, i) => {
      const homeId = await holdHomeOf('rooms', i.id, 'room');
      // Whole rows, not what this person sees of them: what was on the room alone is on the house now.
      await elevate('system', async () => {
        await sql`insert into task_purchases (task_id, purchase_id) select task_id, ${homeId}::uuid from task_rooms where room_id = ${i.id}::uuid
          on conflict do nothing`.execute(db());
        await sql`insert into project_purchases (project_id, purchase_id, is_about) select project_id, ${homeId}::uuid, true from project_rooms where room_id = ${i.id}::uuid
          on conflict (project_id, purchase_id) do update set is_about = true`.execute(db());
        // Those in the house's own folder are there already.
        await sql`insert into document_links (document_id, purchase_id) select l.document_id, ${homeId}::uuid
            from document_links l join documents d on d.id = l.document_id
            where l.room_id = ${i.id}::uuid and not exists (select 1 from folders f where f.id = d.folder_id and f.purchase_id = ${homeId}::uuid and f.deleted_at is null)
          on conflict do nothing`.execute(db());
      });
      await db().deleteFrom('rooms').where('id', '=', i.id).execute();
    },
  }),
  'house.create_paint': action({
    ...area,
    summary: 'Write down the paint used in a room, or outside',
    effect: 'write',
    input: z.strictObject({ roomId: id, ...some(paintFields), place: paintFields.place }),
    run: async (_ctx, i) => {
      await holdHomeOf('rooms', i.roomId, 'room');
      return db()
        .insertInto('paints')
        .values({ ...given(i), roomId: i.roomId, place: i.place })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'house.update_paint': action({
    ...area,
    summary: 'Change a paint',
    effect: 'write',
    input: z.strictObject({ id, ...some(paintFields) }),
    run: async (_ctx, { id: paintId, ...i }) => {
      await holdHomeOf('paints', paintId, 'paint');
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('paints').set(set).where('id', '=', paintId).execute();
    },
  }),
  'house.delete_paint': action({
    ...area,
    summary: 'Delete a paint',
    effect: 'delete',
    input: byId,
    run: async (_ctx, i) => {
      await holdHomeOf('paints', i.id, 'paint');
      await db().deleteFrom('paints').where('id', '=', i.id).execute();
    },
  }),

  // ── Routine maintenance ──
  'house.create_routine': action({
    ...area,
    summary:
      'Add routine maintenance to a house: a repeating task, with how to do it and what it uses. Its title, notes, dates, how often and links are changed on the task',
    effect: 'write',
    input: z.strictObject({
      homeId: id,
      name: name(200).describe('Such as Change the furnace filters. The title of its task.'),
      repeat: repeatRule,
      repeatAnchor: z
        .enum(['done', 'due'])
        .default('done')
        .describe('Count from the day it was done, or keep to the days it is due.'),
      lastDoneOn: date.optional().describe('When it was last done, if known.'),
      dueOn: date.optional().describe('When it is first due. Defaults to so long after it was last done, or today.'),
      assigneeId: id.nullable().optional().describe('Whose task it is. Defaults to you.'),
      notes: text().optional(),
      roomIds: z.array(id).max(50).default([]),
      applianceIds: z.array(id).max(50).default([]).describe('The purchases it is for, such as the furnace.'),
      ...some(kept),
    }),
    consent: alsoTasks,
    run: async (ctx, { homeId, repeat, roomIds, applianceIds, steps, links, supplies, ...i }) => {
      requireTasks(ctx);
      const assigneeId = i.assigneeId === undefined ? ctx.memberId : i.assigneeId,
        sinceOn = i.lastDoneOn ?? (await today()),
        dueOn = i.dueOn ?? nextDate(repeat, sinceOn);
      if (ctx.access.tasks === 'own' && assigneeId !== ctx.memberId)
        throw forbidden('You can add tasks for yourself only.');
      if (sinceOn > (await today())) throw invalid('Choose a day that has come for when it was last done.');
      await lockRoutineCategories();
      await getHome(homeId, true);
      const row = await db()
        .insertInto('routines')
        .values({ purchaseId: homeId, steps: steps ?? '', sinceOn, sinceDone: !!i.lastDoneOn })
        .returning('id')
        .executeTakeFirstOrThrow();
      const taskId = await insertTask(
        {
          title: i.name,
          notes: i.notes,
          assigneeId,
          categoryId: await sharedCategory(),
          dueOn,
          startOn: showsFrom(repeat, dueOn),
        },
        { routineId: row.id, repeatRule: JSON.stringify(repeat), repeatAnchor: i.repeatAnchor },
      );
      for (const x of [homeId, ...applianceIds]) await linkTask(taskId, { type: 'purchase', id: x });
      for (const x of roomIds) await linkTask(taskId, { type: 'room', id: x });
      await setWebLinks('routineId', row.id, links);
      await setNeeds({ purchaseId: homeId }, row.id, supplies);
      return { id: row.id, taskId, dueOn };
    },
  }),
  'house.update_routine': action({
    ...area,
    summary:
      'Change how routine maintenance is done, its videos and links, or what it uses. A list that is sent replaces the whole of the one there. Everything else about it is on its task',
    effect: 'write',
    input: z.strictObject({ id, ...some(kept) }),
    consent: (ctx, i) =>
      dropsAny(ctx, [
        linksKept('routineId', i.id, i.links),
        ['supplies', i.supplies?.map(needKey), () => needKeys(i.id)],
      ]),
    run: async (_ctx, i) => {
      const purchaseId = await holdHomeOf('routines', i.id, 'routine maintenance');
      if (i.steps !== undefined)
        await db().updateTable('routines').set({ steps: i.steps }).where('id', '=', i.id).execute();
      await setWebLinks('routineId', i.id, i.links);
      await setNeeds({ purchaseId }, i.id, i.supplies);
    },
  }),
  'house.delete_routine': action({
    ...area,
    summary:
      'Delete routine maintenance, and its open task. The times it was done stay as done tasks, and its files in the house’s folder. An agent needs to be allowed to change tasks too',
    effect: 'delete',
    input: byId,
    consent: alsoTasks,
    run: async (ctx, i) => {
      requireTasks(ctx);
      await holdHomeOf('routines', i.id, 'routine maintenance');
      await deleteRoutine(i.id);
    },
  }),
  'house.log_routine': action({
    ...area,
    summary:
      'Mark routine maintenance done, whoever’s task it is, with what was used and what to know next time. What was used comes off the count, and the next one is due. An agent needs to be allowed to change tasks too',
    effect: 'write',
    input: z.strictObject({
      id,
      taskId: id
        .optional()
        .describe('The task it is at, from house.get. Send it so that a time already marked done isn’t marked twice.'),
      ...some(doneFields),
    }),
    consent: alsoTasks,
    run: async (ctx, { id: routineId, taskId: at, ...i }) => {
      requireTasks(ctx);
      await assertMembers([i.memberId]);
      const homeId = await holdHomeOf('routines', routineId, 'routine maintenance');
      const [taskId] = await turnsOf([routineId]);
      if (at && at !== taskId) throw invalid('This was marked done already. Open it again to see when, and by whom.');
      const t = await elevate('system', () => getTask(taskId!, true));
      if (t.completedAt) throw invalid('This was done, and doesn’t come back.');
      return { taskId: t.id, ...(await finishTurn(ctx, homeId, t, i)) };
    },
  }),
  'house.update_done': action({
    ...area,
    summary:
      'Correct or fill in one time a house’s routine maintenance was done, by its task. What was used replaces the whole list, and the count follows. An agent needs to be allowed to change tasks too',
    effect: 'write',
    input: z.strictObject({ taskId: id, ...some(doneFields) }),
    consent: (ctx, i) => {
      requireTasks(ctx);
      return dropsAny(ctx, [
        [
          'supplies used',
          i.supplies?.map((s) => `${s.partId} ${s.place}`),
          async () =>
            (
              await db()
                .selectFrom('taskParts')
                .select(['partId', 'place'])
                .where('taskId', '=', i.taskId)
                .where('partId', 'is not', null)
                .execute()
            ).map((s) => `${s.partId} ${s.place}`),
        ],
      ]);
    },
    run: async (ctx, { taskId, ...i }) => {
      requireTasks(ctx);
      await assertMembers([i.memberId]);
      await getTask(taskId);
      const of = await holdRoutineOf(taskId);
      if (!of?.homeId) throw invalid('That task isn’t a house’s routine maintenance.');
      const t = await elevate('system', () => getTask(taskId, true));
      if (!t.completedAt) throw invalid('This isn’t done yet.');
      await correctTurn(of.homeId, t, i);
    },
  }),

  // ── Supplies ──
  'house.create_supply': action({
    ...area,
    summary: 'Add something a house keeps on hand, such as a filter, with how many there are and where to buy it',
    effect: 'write',
    input: z.strictObject({ homeId: id, ...some(supplyFields), kind: partFields.kind, name: partFields.name }),
    run: async (_ctx, { homeId, ...i }) => {
      await getHome(homeId, true);
      await checkAppliance(homeId, i.applianceId);
      return createPart({ purchaseId: homeId }, i);
    },
  }),
  'house.update_supply': action({
    ...area,
    summary: 'Change a supply, how many are on hand, or where to buy it. Stores that are sent replace the whole list',
    effect: 'write',
    input: z.strictObject({ id, ...some(supplyFields) }),
    consent: (ctx, i) => dropsAny(ctx, [['stores', i.stores?.map((s) => s.url), () => storeUrls(i.id)]]),
    run: async (_ctx, { id: partId, ...i }) => {
      const purchaseId = await holdHomeOf('parts', partId, 'supply');
      await checkAppliance(purchaseId, i.applianceId);
      await updatePart({ purchaseId }, partId, i);
    },
  }),
  'house.delete_supply': action({
    ...area,
    summary: 'Delete a supply',
    effect: 'delete',
    input: byId,
    run: async (_ctx, i) => {
      await holdHomeOf('parts', i.id, 'supply');
      await db().deleteFrom('parts').where('id', '=', i.id).execute();
    },
  }),
  'house.rename_supply_kind': action({
    ...area,
    summary: 'Rename a kind of supply',
    effect: 'write',
    input: z.strictObject({ id, name: name() }),
    run: async (_ctx, i) => {
      await holdHomeOf('partKinds', i.id, 'kind of supply');
      await db().updateTable('partKinds').set({ name: i.name }).where('id', '=', i.id).execute();
    },
  }),
  'house.delete_supply_kind': action({
    ...area,
    summary: 'Delete a kind of supply, with every one of that kind. Routine maintenance stops asking for it',
    effect: 'delete',
    input: byId,
    run: async (_ctx, i) => {
      await holdHomeOf('partKinds', i.id, 'kind of supply');
      await db().deleteFrom('partKinds').where('id', '=', i.id).execute();
    },
  }),
};

import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, given, id, name, some, text } from '../core/action.ts';
import { db, elevate, today } from '../db/db.ts';
import { holdAsset, holdOf } from '../services/assets.ts';
import { foldersOf, renameFolder } from '../services/folders.ts';
import { withRoutines } from '../services/maintenance.ts';
import { coverage, deleteAsset, detailsOf, filesOnRooms, setPhoto, shown, thingsIn, warrantiesOf } from './assets.ts';
import { photoVersion } from '../services/assets.ts';

const houseFields = {
  name: name(160).describe('What the household calls it, such as Lake house.'),
  place: text(160).describe('Its address.'),
  notes: text(),
};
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
const area = { area: 'stuff', mcp: 'open' } as const;
/** The rooms inside first, each by name. */
const inOrder = (a: { name: string; isOutside: boolean }, b: { name: string; isOutside: boolean }): number =>
  Number(a.isOutside) - Number(b.isOutside) || a.name.localeCompare(b.name);
const orNone = (ids: string[]) => [...ids, sql<string>`null`];

export const house = {
  'house.list': action({
    ...area,
    summary: 'List the houses, their rooms, and how much of their maintenance is overdue or due soon',
    effect: 'read',
    input: z.strictObject({}),
    run: async () => {
      const homes = await withRoutines({ kind: 'house' }),
        ids = orNone(homes.map((h) => h.id)),
        rooms = await db()
          .selectFrom('rooms')
          .select(['id', 'homeId', 'name', 'isOutside'])
          .where('homeId', 'in', ids)
          .execute(),
        things = await db()
          .selectFrom('assets')
          .select(['id', 'homeId'])
          .where('homeId', 'in', ids)
          .where('deletedAt', 'is', null)
          .execute(),
        inside = things.length ? await withRoutines({ ids: things.map((t) => t.id) }) : [];
      return homes
        .map(({ routines, mileage: _m, ...h }) => {
          const its = [...routines, ...inside.filter((a) => a.homeId === h.id).flatMap((a) => a.routines)];
          const { id: homeId, name: called, place, photo } = shown(h);
          return {
            id: homeId,
            name: called,
            place,
            photo,
            overdue: its.filter((r) => r.state === 'late').length,
            soon: its.filter((r) => r.state === 'soon').length,
            routines: its.length,
            rooms: rooms
              .filter((r) => r.homeId === h.id)
              .map(({ homeId: _h, ...r }) => r)
              .toSorted(inOrder),
          };
        })
        .toSorted((a, b) => a.name.localeCompare(b.name));
    },
  }),
  'house.get': action({
    ...area,
    summary:
      'One house: rooms and their paint, its maintenance and that of what is in it with how to do it, the history and what it cost, supplies on hand, sizes, appliances, warranties, purchases, projects and other tasks',
    effect: 'read',
    input: byId,
    run: async (ctx, i) => {
      const home = await detailsOf(ctx, i.id, 'house'),
        now = await today(),
        things = await thingsIn(home.id),
        covers = await warrantiesOf(things.map((t) => t.id)),
        rooms = (await db().selectFrom('rooms').selectAll().where('homeId', '=', home.id).execute()).toSorted(inOrder),
        roomIds = orNone(rooms.map((r) => r.id)),
        paints = await db().selectFrom('paints').selectAll().where('roomId', 'in', roomIds).orderBy('id').execute(),
        files = await filesOnRooms(rooms.map((r) => r.id)),
        projectIds = orNone(home.projects.map((p) => p.id)),
        inRooms = await db()
          .selectFrom('projectRooms')
          .select(['projectId', 'roomId'])
          .where('projectId', 'in', projectIds)
          .where('roomId', 'in', roomIds)
          .execute(),
        onThings = await db()
          .selectFrom('projectAssets')
          .select(['projectId', 'assetId'])
          .where('projectId', 'in', projectIds)
          .where('assetId', 'in', orNone(things.map((t) => t.id)))
          .execute();
      return {
        ...home,
        rooms: rooms.map(({ householdId: _h, createdBy: _c, createdAt: _a, updatedAt: _u, homeId: _o, ...r }) => ({
          ...r,
          paints: paints
            .filter((p) => p.roomId === r.id)
            .map(({ householdId: _h2, createdAt: _a2, updatedAt: _u2, roomId: _r, ...p }) => p),
          files: files(r.id),
        })),
        /** What is in it, from Stuff. */
        appliances: things.map(({ photoKey, ...t }) => {
          const cover = covers.find((w) => w.assetId === t.id);
          return {
            ...t,
            photo: photoVersion(photoKey),
            coveredUntil: cover?.coveredUntil ?? null,
            coverage: cover ? coverage(cover, now).coverage : ('none' as const),
          };
        }),
        projects: home.projects.map((p) => ({
          ...p,
          roomIds: inRooms.filter((l) => l.projectId === p.id).map((l) => l.roomId),
          applianceIds: onThings.filter((l) => l.projectId === p.id).map((l) => l.assetId),
        })),
      };
    },
  }),
  'house.create': action({
    ...area,
    summary: 'Add a house. It doesn’t need a purchase',
    effect: 'write',
    input: z.strictObject({ ...some(houseFields), name: houseFields.name }),
    run: async (_ctx, i) =>
      db()
        .insertInto('assets')
        .values({ ...given(i), name: i.name, kind: 'house' })
        .returning('id')
        .executeTakeFirstOrThrow(),
  }),
  'house.update': action({
    ...area,
    summary: 'Change a house',
    effect: 'write',
    input: z.strictObject({ id, ...some(houseFields) }),
    run: async (_ctx, { id: homeId, ...i }) => {
      await holdAsset(homeId, 'house');
      const set = given(i);
      if (Object.keys(set).length) await db().updateTable('assets').set(set).where('id', '=', homeId).execute();
      if (i.name) await renameFolder({ type: 'house', id: homeId });
    },
  }),
  'house.delete': deleteAsset('house'),
  'house.set_photo': setPhoto('house'),

  // ── Rooms and paint ──
  'house.create_room': action({
    ...area,
    summary: 'Add a room to a house, or its outside',
    effect: 'write',
    input: z.strictObject({ homeId: id, ...some(roomFields), name: roomFields.name }),
    run: async (_ctx, i) => {
      await holdAsset(i.homeId, 'house');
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
      await holdOf('rooms', roomId, 'room');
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
      const { id: homeId } = await holdOf('rooms', i.id, 'room');
      // Whole rows, not what this person sees of them: what was on the room alone is on the house now.
      await elevate('system', async () => {
        await sql`insert into task_assets (task_id, asset_id) select task_id, ${homeId}::uuid from task_rooms where room_id = ${i.id}::uuid
          on conflict do nothing`.execute(db());
        await sql`insert into project_assets (project_id, asset_id) select project_id, ${homeId}::uuid from project_rooms where room_id = ${i.id}::uuid
          on conflict do nothing`.execute(db());
        // Those in the house's own folder, or one inside it, are there already.
        await sql`insert into document_links (document_id, asset_id) select l.document_id, ${homeId}::uuid
            from document_links l join documents d on d.id = l.document_id
            where l.room_id = ${i.id}::uuid and not exists (select 1 from ${foldersOf('assetId', [homeId])} f where f.id = d.folder_id)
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
      await holdOf('rooms', i.roomId, 'room');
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
      await holdOf('paints', paintId, 'paint');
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
      await holdOf('paints', i.id, 'paint');
      await db().deleteFrom('paints').where('id', '=', i.id).execute();
    },
  }),
};

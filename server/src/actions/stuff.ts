import { ASSET_STATUSES, type AssetStatus } from '@lp/shared';
import { z } from 'zod';
import { action, byId, given, id, name, some, text } from '../core/action.ts';
import { db, today } from '../db/db.ts';
import { getAsset, holdAsset, holdPlace, placeIn } from '../services/assets.ts';
import { renameFolder } from '../services/folders.ts';
import { forList, withRoutines } from '../services/maintenance.ts';
import { takeParts } from '../services/parts.ts';
import { coverOf, deleteAsset, detailsOf, setPhoto, shown, warrantiesOf } from './assets.ts';
import { checkCategory, listCategories } from './records.ts';

// Anything the household looks after that isn't a house or a car: appliances, tools, gear.

const STATUSES = Object.keys(ASSET_STATUSES) as AssetStatus[];
const open = { area: 'stuff', mcp: 'open' } as const;
const fields = {
  name: name(160).describe('What it is, such as Ice maker.'),
  categoryId: id.nullable().describe('One from purchases.list_categories, or null for none.'),
  status: z
    .enum(STATUSES)
    .describe(
      'In use, stored away, or gone: sold, given away or broken for good. What is gone keeps its history, and its maintenance stops asking.',
    ),
  homeId: id.nullable().describe('The house it is in, from house.list, if it is in one.'),
  roomId: id.nullable().describe('The room it is in. Its house follows.'),
  place: text(160).describe('Where it is when that is no house, such as Storage unit, or where in the room.'),
  make: text(100),
  model: text(100),
  serial: text(100),
  notes: text(),
};
export const stuff = {
  'stuff.list': action({
    ...open,
    summary:
      'List the household’s stuff, such as appliances and tools, by category: where it is, the maintenance it is due for, what to buy for it, and its warranty',
    effect: 'read',
    input: z.strictObject({
      search: text(200).optional().describe('Its name, make, model, serial number or place.'),
      homeId: id.nullable().optional().describe('In this house, or null for what is in none.'),
      status: z
        .enum([...STATUSES, 'here', 'all'])
        .default('here')
        .describe('here: all but what is gone.'),
    }),
    run: async (_ctx, i) => {
      const now = await today(),
        homes = await db()
          .selectFrom('assets')
          .select(['id', 'name'])
          .where('kind', '=', 'house')
          .where('deletedAt', 'is', null)
          .execute(),
        rooms = await db().selectFrom('rooms').select(['id', 'name']).execute(),
        categories = await listCategories(),
        at = new Map(categories.map((c, n) => [c.id, n])),
        q = i.search?.trim().toLowerCase();
      const found = new Map(
        (
          await db()
            .selectFrom('assets')
            .select(['id', 'name', 'make', 'model', 'serial', 'place', 'homeId', 'roomId', 'categoryId'])
            .where('kind', '=', 'stuff')
            .where('deletedAt', 'is', null)
            .$if(i.status === 'here', (w) => w.where('status', '!=', 'gone'))
            .$if(i.status !== 'here' && i.status !== 'all', (w) => w.where('status', '=', i.status))
            .$if(i.homeId !== undefined, (w) => w.where('homeId', 'is not distinct from', i.homeId!))
            .execute()
        ).flatMap((a) => {
          const category = categories.find((c) => c.id === a.categoryId),
            more = {
              home: homes.find((h) => h.id === a.homeId) ?? null,
              room: rooms.find((r) => r.id === a.roomId) ?? null,
              category: category?.name ?? null,
              icon: category?.icon ?? null,
            };
          const said = [a.name, a.make, a.model, a.serial, a.place, more.home?.name, more.room?.name, more.category];
          return !q || said.some((v) => v?.toLowerCase().includes(q)) ? [[a.id, more] as const] : [];
        }),
      );
      const all = await withRoutines({ ids: [...found.keys()] }),
        covers = await warrantiesOf([...found.keys()]),
        routinesOf = await forList(all);
      return all
        .map(({ routines, mileage: _m, ...a }) => {
          const { notes: _n, serial: _s, haEntity: _e, haCheckedAt: _c, haProblem: _p, ...s } = shown(a);
          return { ...s, ...found.get(a.id)!, ...coverOf(covers, a.id, now), routines: routinesOf({ routines }) };
        })
        .toSorted(
          (a, b) =>
            (at.get(a.categoryId ?? '') ?? categories.length) - (at.get(b.categoryId ?? '') ?? categories.length) ||
            a.name.localeCompare(b.name),
        );
    },
  }),
  'stuff.get': action({
    ...open,
    summary:
      'One thing: where it is, its maintenance with how to do it, its history and what it cost, parts, sizes, warranties, purchases, projects and other tasks',
    effect: 'read',
    input: byId,
    run: async (ctx, i) => {
      const s = await detailsOf(ctx, i.id, 'stuff'),
        category = (await listCategories()).find((c) => c.id === s.categoryId);
      return {
        ...s,
        categoryId: category?.id ?? null,
        category: category ? { id: category.id, name: category.name, icon: category.icon } : null,
        home: s.homeId
          ? ((await db()
              .selectFrom('assets')
              .select(['id', 'name'])
              .where('id', '=', s.homeId)
              .where('deletedAt', 'is', null)
              .executeTakeFirst()) ?? null)
          : null,
        room: s.roomId
          ? ((await db().selectFrom('rooms').select(['id', 'name']).where('id', '=', s.roomId).executeTakeFirst()) ??
            null)
          : null,
      };
    },
  }),
  'stuff.create': action({
    ...open,
    summary: 'Add something the household looks after, such as an appliance or a tool. It doesn’t need a purchase',
    effect: 'write',
    input: z.strictObject({ ...some(fields), name: fields.name }),
    run: async (_ctx, i) => {
      await holdPlace(i);
      await checkCategory(i.categoryId);
      return db()
        .insertInto('assets')
        .values({ ...given(i), ...(await placeIn(null, i)), name: i.name, kind: 'stuff' })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'stuff.update': action({
    ...open,
    summary: 'Change something: what it is, where it is, or whether it is in use, stored or gone',
    effect: 'write',
    input: z.strictObject({ id, ...some(fields) }),
    run: async (_ctx, { id: thingId, ...i }) => {
      await getAsset(thingId, 'stuff');
      await holdPlace(i);
      const was = await holdAsset(thingId, 'stuff');
      if (i.categoryId !== was.categoryId) await checkCategory(i.categoryId);
      const set = { ...given(i), ...(await placeIn(was, i)) };
      if (Object.keys(set).length) await db().updateTable('assets').set(set).where('id', '=', thingId).execute();
      if (was.homeId && set.homeId !== undefined && set.homeId !== was.homeId) await takeParts(thingId, was.homeId);
      if (i.name) await renameFolder({ type: 'stuff', id: thingId });
    },
  }),
  'stuff.delete': deleteAsset('stuff'),
  'stuff.set_photo': setPhoto('stuff'),
};

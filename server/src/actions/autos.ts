import { addMonths, milesByMonth } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, date, given, id, name, some, text } from '../core/action.ts';
import { forbidden, invalid } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import { checkMiles, holdAsset, holdOf, readingsOf, saveReading } from '../services/assets.ts';
import { ensureFolder, foldersOf, renameFolder } from '../services/folders.ts';
import { ENTITY, isConnected } from '../services/home-assistant.ts';
import { costOf, dateRoutines, historyOf, withRoutines } from '../services/maintenance.ts';
import { partsOf } from '../services/parts.ts';
import { coverage, deleteAsset, detailsOf, setPhoto, shown, warrantiesOf } from './assets.ts';
import { miles } from './maintenance.ts';

const open = { area: 'autos', mcp: 'open' } as const;
const carFields = {
  name: name(60).describe('What the household calls it, such as CR-V.'),
  description: text(200).describe('Its year, make and model.'),
  serial: text(100).describe('Its VIN.'),
  notes: text(),
  remindMiles: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .describe('Routine maintenance shows in Tasks this many miles before it is due.'),
  remindDays: z.number().int().min(0).max(365).describe('Or this many days before.'),
};
export const autos = {
  'autos.list': action({
    ...open,
    summary:
      'The cars: mileage, the routine maintenance that is late, soon or later, what to buy for it, and what was spent this year',
    effect: 'read',
    input: z.strictObject({}),
    run: async (ctx) => {
      const cars = await withRoutines({ kind: 'auto' }),
        now = await today(),
        ids = cars.map((c) => c.id),
        covers = await warrantiesOf(ids),
        // What is counted a year is what was done in it.
        done = (await historyOf(ids)).filter((h) => h.doneOn >= `${now.slice(0, 4)}-01-01`),
        parts = await partsOf([
          ...new Set(
            cars.flatMap((c) =>
              c.routines.flatMap((r) => r.needs.filter((n) => n.onHand < n.quantity).map((n) => n.kindId)),
            ),
          ),
        ]);
      const papers =
        ctx.access.documents === 'none' || !ids.length
          ? []
          : await db()
              .selectFrom('documents as d')
              .innerJoin(foldersOf('assetId', ids).as<'f'>('f'), 'f.id', 'd.folderId')
              .select(['d.id', 'd.name', 'd.expiresOn', 'd.folderId', 'f.item as autoId'])
              .where('d.deletedAt', 'is', null)
              .where('d.expiresOn', 'is not', null)
              .orderBy('d.expiresOn')
              .limit(50)
              .execute();
      return {
        cars: cars.map(({ routines, mileage, ...c }) => ({
          ...shown(c),
          mileage,
          routines: routines.map(({ steps: _s, notes: _n, needs, ...r }) => ({
            ...r,
            // Only what there isn't enough of, and where to get it.
            toBuy: needs
              .filter((n) => n.onHand < n.quantity)
              .map((n) => ({ ...n, part: parts.find((p) => p.kindId === n.kindId) ?? null })),
          })),
          spentCents: costOf(done.filter((h) => h.assetId === c.id)),
          timesThisYear: done.filter((h) => h.assetId === c.id).length,
          warranties: covers
            .filter((w) => w.assetId === c.id)
            .map((w) => ({
              id: w.id,
              name: w.name,
              coveredUntil: w.coveredUntil,
              endsMiles: w.endsMiles,
              ...coverage(w, now, mileage?.miles ?? null),
            })),
          papers: papers.filter((p) => p.autoId === c.id).map(({ autoId: _a, ...p }) => p),
        })),
      };
    },
  }),
  'autos.get': action({
    ...open,
    summary:
      'One car: its maintenance with how to do it, its history and what it cost, parts, sizes, mileage, warranties, purchases, projects and other tasks',
    effect: 'read',
    input: byId,
    run: async (ctx, i) => {
      const car = await detailsOf(ctx, i.id, 'auto'),
        now = await today(),
        // Fourteen months of them, and the one before, which says what was driven until the first.
        { rows: readings } = await sql<{ id: string; readOn: string; miles: number; source: string }>`
            with r as (${readingsOf([car.id])}) select id, read_on, miles, source from r
              where read_on >= coalesce((select max(read_on) from r where read_on < ${addMonths(now, -14)}), ${addMonths(now, -14)})
              order by read_on desc, miles desc`.execute(db());
      return {
        ...car,
        readings: readings.slice(0, 60),
        months: milesByMonth(readings, 12, now),
        homeAssistant: await elevate('system', isConnected),
      };
    },
  }),
  'autos.create': action({
    ...open,
    summary: 'Add a car',
    effect: 'write',
    input: z.strictObject({
      ...some(carFields),
      name: carFields.name,
      miles: miles.optional().describe('What its odometer says today.'),
    }),
    run: async (ctx, { miles: read, ...i }) => {
      const row = await db()
        .insertInto('assets')
        .values({ ...given(i), name: i.name, kind: 'auto' })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (read !== undefined) await saveReading(row.id, await today(), read, 'hand');
      // So receipts have somewhere to go before the first one is added here.
      if (ctx.access.documents !== 'none') await ensureFolder({ type: 'auto', id: row.id });
      return row;
    },
  }),
  'autos.update': action({
    ...open,
    summary: 'Change a car, where its mileage comes from, or how far ahead its routine maintenance shows',
    effect: 'write',
    input: z.strictObject({
      id,
      ...some(carFields),
      haEntity: z
        .string()
        .regex(ENTITY, 'Choose a sensor, such as sensor.car_odometer.')
        .nullable()
        .optional()
        .describe('Its odometer in Home Assistant, or null to type its mileage in. Only a person can change this.'),
    }),
    run: async (ctx, { id: carId, haEntity, ...i }) => {
      const car = await holdAsset(carId, 'auto');
      // What an entity says is read with the household's own token, so which one is never an agent's to choose.
      if (ctx.agent && haEntity !== undefined)
        throw forbidden('A person chooses where a car’s mileage comes from, in the app.');
      const moved = haEntity !== undefined && haEntity !== car.haEntity;
      if (moved && haEntity && !(await elevate('system', isConnected)))
        throw invalid('Home Assistant isn’t set up yet. The Owner sets it up in Settings.');
      const set = {
        ...given(i),
        ...(moved ? { haEntity, haCheckedAt: null, haProblem: null } : {}),
      };
      if (Object.keys(set).length) await db().updateTable('assets').set(set).where('id', '=', carId).execute();
      if (i.name) await renameFolder({ type: 'auto', id: carId });
      if (moved || i.remindMiles !== undefined || i.remindDays !== undefined) await dateRoutines(carId);
    },
  }),
  'autos.delete': deleteAsset('auto'),
  'autos.set_photo': setPhoto('auto'),
  'autos.set_mileage': action({
    ...open,
    summary: 'Write down what a car’s odometer says',
    effect: 'write',
    input: z.strictObject({ id, miles, on: date.optional().describe('Today, unless it was read on another day.') }),
    run: async (_ctx, i) => {
      await holdAsset(i.id, 'auto');
      const on = i.on ?? (await today());
      if (on > (await today())) throw invalid('Choose a day that has come.');
      await checkMiles(i.id, on, i.miles);
      await saveReading(i.id, on, i.miles, 'hand');
      await dateRoutines(i.id);
    },
  }),
  'autos.delete_reading': action({
    ...open,
    summary: 'Delete a mileage that was wrong',
    effect: 'delete',
    input: byId,
    run: async (_ctx, i) => {
      const { id: autoId } = await holdOf('autoReadings', i.id, 'mileage');
      await db().deleteFrom('autoReadings').where('id', '=', i.id).execute();
      await dateRoutines(autoId);
    },
  }),
};

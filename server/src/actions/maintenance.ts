import { isDeepStrictEqual } from 'node:util';
import { nextDate, repeatRule, showsFrom } from '@lp/shared';
import { z } from 'zod';
import { action, asksAll, byId, cents, date, dropsAny, given, id, name, some, text } from '../core/action.ts';
import { conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { db, elevate, today } from '../db/db.ts';
import {
  assetWith,
  buyFor,
  checkMiles,
  getAsset,
  holdAssets,
  mayChange,
  notAhead,
  type Asset,
} from '../services/assets.ts';
import { assertMembers, assertVisible, linkTask, unlinkTask } from '../services/links.ts';
import {
  correctDone,
  countFrom,
  dateAll,
  deleteLine,
  deleteRoutine,
  setLineParts,
  withRoutines,
} from '../services/maintenance.ts';
import { needKey, needKeys, needs, setNeeds, used } from '../services/parts.ts';
import { requireTasks } from '../services/planning.ts';
import { addTurn } from '../services/repeats.ts';
import { addLinks, webLinks } from '../services/web-links.ts';
import { assetId, held, heldWith, mayDrop } from './assets.ts';
import { getTask, insertTask } from './tasks.ts';

// Upkeep that comes round, and the history of what was done, of a car, a house or anything else. Both are about tasks:
// finishing one writes the line, and this fills it in.

const any = { area: null, mcp: 'open' } as const;
export const miles = z.number().int().min(0).max(2_000_000).describe('Whole miles.');
const place = text(80).default('').describe('Where it goes, when it takes more than one, such as Upstairs hall.');
const routineFields = {
  name: name(200).describe('Such as Change the oil and filter. The title of its task.'),
  repeat: repeatRule
    .nullable()
    .describe('Due this long after it was last done. For a car with everyMiles too, whichever comes first.'),
  everyMiles: z
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .nullable()
    .describe('A car’s: due each time it has gone this many miles.'),
  onceMiles: z
    .number()
    .int()
    .min(1)
    .max(2_000_000)
    .nullable()
    .describe('A car’s: due once, at this mileage, in place of the other two.'),
  assigneeId: id.nullable().describe('Whose task it is. Defaults to you.'),
  sinceOn: date.describe('When it was last done, if known. Until it is first done here, it counts from this day.'),
  sinceMiles: miles.describe('A car’s: and from this mileage.'),
  steps: text().describe('How to do it, a step on each line.'),
  notes: text(),
  parts: z
    .array(needs.extend({ place }))
    .max(50)
    .describe('The parts or supplies it takes, by kind, such as Oil filter. The whole list. A new kind is added.'),
  specs: z.array(id).max(100).describe('Lines of the sizes and specs to have ready, by id. The whole list.'),
  roomIds: z.array(id).max(50).describe('A house’s: the rooms it is for. The whole list.'),
};
interface Rule {
  everyMiles: number | null;
  repeat: z.infer<typeof repeatRule> | null;
  onceMiles: number | null;
}
/** Due at a mileage once, or again and again by miles, by time or by both. As its task keeps it. */
function asRepeat(r: Rule) {
  if (r.onceMiles && (r.everyMiles || r.repeat))
    throw invalid('It is due once, at a mileage, or again and again. Choose one.');
  if (!r.onceMiles && !r.everyMiles && !r.repeat) throw invalid('Say how many miles, or how long, it is due after.');
  return {
    repeatRule: r.repeat && JSON.stringify(r.repeat),
    repeatMiles: r.everyMiles,
    dueMiles: r.onceMiles,
    repeatAnchor: 'done' as const,
  };
}
/** What a routine counts from when nobody says: the car's mileage today. */
async function milesToCountFrom(carId: string, everyMiles: number | null | undefined): Promise<number> {
  const now = (await withRoutines({ ids: [carId] }))[0]?.mileage?.miles;
  // Counting from nothing would make it overdue by all the car has gone.
  if (now === undefined && everyMiles)
    throw invalid('Say what the odometer says first, or the mileage this was last done at.');
  return now ?? 0;
}
/** What only a car, or only a house, has. */
function onlyFor(
  { kind }: Pick<Asset, 'kind'>,
  i: {
    everyMiles?: number | null | undefined;
    onceMiles?: number | null | undefined;
    sinceMiles?: number | undefined;
    roomIds?: string[] | undefined;
  },
): void {
  if (kind !== 'auto' && (i.everyMiles || i.onceMiles || i.sinceMiles))
    throw invalid('Only a car’s maintenance goes by miles.');
  if (kind !== 'house' && i.roomIds?.length) throw invalid('Only a house’s maintenance is for its rooms.');
}
async function setRooms(taskId: string, homeId: string, roomIds: string[] | undefined): Promise<void> {
  if (!roomIds) return;
  const its = (await db().selectFrom('rooms').select('id').where('homeId', '=', homeId).execute()).map((r) => r.id);
  if (roomIds.some((r) => !its.includes(r))) throw invalid('Those rooms aren’t all in this house.');
  const were = (await db().selectFrom('taskRooms').select('roomId').where('taskId', '=', taskId).execute()).map(
    (l) => l.roomId,
  );
  for (const x of were) if (!roomIds.includes(x)) await unlinkTask(taskId, { type: 'room', id: x });
  for (const x of roomIds) if (!were.includes(x)) await linkTask(taskId, { type: 'room', id: x });
}
const specIds = async (routineId: string): Promise<string[]> =>
  (await db().selectFrom('routineSpecs').select('lineId').where('routineId', '=', routineId).execute()).map(
    (s) => s.lineId,
  );
/** Sizes to have ready are its own, or those of the house it is in. */
async function setSpecs(a: Asset, routineId: string, list: string[] | undefined): Promise<void> {
  if (!list) return;
  const ids = [...new Set(list)],
    there = ids.length
      ? await db()
          .selectFrom('specLines')
          .select('id')
          .where('id', 'in', ids)
          .where('assetId', 'in', [a.id, ...(a.homeId ? [a.homeId] : [])])
          .execute()
      : [];
  if (there.length < ids.length) throw invalid('One of those sizes isn’t here any more.');
  await db().deleteFrom('routineSpecs').where('routineId', '=', routineId).execute();
  if (ids.length)
    await db()
      .insertInto('routineSpecs')
      .values(ids.map((lineId) => ({ routineId, lineId })))
      .execute();
}

interface Who {
  atShop: boolean;
  shop: string;
  contactId: string | null;
  memberId: string | null;
}
/**
 * Who did the work, as it is kept: a company with its name, or a person here. Whoever it `was` may stay, though they have
 * left the household or Contacts since.
 */
async function whoDid(i: Who, was?: Who): Promise<Who> {
  if (!i.atShop) {
    if (i.contactId || i.shop.trim()) throw invalid('Say that a company did it, or leave its name out.');
    if (i.memberId !== was?.memberId) await assertMembers([i.memberId]);
    return { atShop: false, shop: '', contactId: null, memberId: i.memberId };
  }
  if (!i.contactId) return { atShop: true, shop: i.shop.trim(), contactId: null, memberId: null };
  if (i.contactId === was?.contactId) return { atShop: true, shop: was.shop, contactId: i.contactId, memberId: null };
  const c = await db()
    .selectFrom('contacts')
    .select(['displayName'])
    .where('id', '=', i.contactId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!c) throw invalid("That contact isn't here any more.");
  return { atShop: true, shop: c.displayName.slice(0, 120), contactId: i.contactId, memberId: null };
}
const lineFields = {
  doneOn: date,
  miles: miles.describe('A car’s odometer then.'),
  atShop: z.boolean().describe('Whether a company or a shop did it.'),
  shop: text(120).describe('Its name, when it isn’t a contact.'),
  contactId: id.nullable().describe('The company or shop, from Contacts.'),
  memberId: id.nullable().describe('Who here did it, when no company did, or null for someone else.'),
  costCents: cents.nullable().describe('What it cost, where no purchase says so. Whole cents: $12.50 is 1250.'),
  notes: text().describe('What to know next time.'),
  parts: z
    .array(used.extend({ place }))
    .max(50)
    .describe('The parts or supplies used. The whole list. They come off the shelf.'),
  purchaseIds: z
    .array(id)
    .max(50)
    .describe('The purchases that paid for it. The whole list. One that covered other work too counts once in all.'),
};
/** The purchases on a line of its own. Those of the task it is for are the task's. */
async function setPurchases(a: Asset, historyId: string, list: string[] | undefined): Promise<void> {
  if (!list) return;
  const ids = [...new Set(list)],
    were = await purchaseIds(historyId);
  for (const x of ids) if (!were.includes(x)) await assertVisible({ type: 'purchase', id: x });
  const gone = were.filter((x) => !ids.includes(x)),
    added = ids.filter((x) => !were.includes(x));
  if (gone.length)
    await db()
      .deleteFrom('assetHistoryPurchases')
      .where('historyId', '=', historyId)
      .where('purchaseId', 'in', gone)
      .execute();
  if (!added.length) return;
  await db()
    .insertInto('assetHistoryPurchases')
    .values(added.map((purchaseId) => ({ historyId, purchaseId })))
    .execute();
  await buyFor([a.id], added);
}
const purchaseIds = async (historyId: string): Promise<string[]> =>
  (
    await db().selectFrom('assetHistoryPurchases').select('purchaseId').where('historyId', '=', historyId).execute()
  ).map((p) => p.purchaseId);
const partsUsed = async (historyId: string): Promise<string[]> =>
  (
    await db()
      .selectFrom('assetHistoryParts')
      .select(['partId', 'place'])
      .where('historyId', '=', historyId)
      .where('partId', 'is not', null)
      .execute()
  ).map((p) => `${p.partId} ${p.place}`);
/** The tasks a line was written for. What was done, and by whom, is the same on them. */
const tasksOf = (historyId: string): Promise<string[]> =>
  elevate('system', async () =>
    (await db().selectFrom('assetHistoryJobs').select('taskId').where('historyId', '=', historyId).execute()).flatMap(
      (j) => j.taskId ?? [],
    ),
  );
/** Hold all that a line's tasks are in the history of: they are corrected together. */
const holdBeside = async (historyId: string): Promise<void> => {
  const taskIds = await tasksOf(historyId);
  if (taskIds.length)
    await elevate('system', async () =>
      holdAssets(
        (
          await db()
            .selectFrom('assetHistory as h')
            .innerJoin('assetHistoryJobs as j', 'j.historyId', 'h.id')
            .select('h.assetId')
            .distinct()
            .where('j.taskId', 'in', taskIds)
            .execute()
        ).map((h) => h.assetId),
      ),
    );
};

export const maintenance = {
  'maintenance.create_routine': action({
    ...any,
    summary:
      'Add routine maintenance to a car, a house or something else: a repeating task, with how to do it and what it takes. A car’s can be due by miles too, or once at a mileage. For a repair, or anything done once, add a task and link it',
    effect: 'write',
    input: z.strictObject({
      assetId,
      ...some(routineFields),
      name: routineFields.name,
      repeatAnchor: z
        .enum(['done', 'due'])
        .default('done')
        .describe(
          'Count from the day it was done, or keep to the days it is due. A car’s counts from when it was done.',
        ),
      dueOn: date.optional().describe('When it is first due, but for a car. Defaults to so long after sinceOn.'),
      links: webLinks.optional(),
    }),
    // Before anyone is asked to approve what would then be refused.
    consent: async (ctx, i) => {
      requireTasks(ctx);
      const a = await getAsset(i.assetId);
      mayChange(ctx, a);
      onlyFor(a, i);
      return null;
    },
    run: async (ctx, { assetId: of, links, parts, specs, roomIds, ...i }) => {
      requireTasks(ctx);
      const a = await held(ctx, of),
        assigneeId = i.assigneeId === undefined ? ctx.memberId : i.assigneeId,
        sinceOn = i.sinceOn ?? (await today()),
        isCar = a.kind === 'auto';
      onlyFor(a, { ...i, roomIds });
      await notAhead(i.sinceOn);
      const rule = { everyMiles: i.everyMiles ?? null, repeat: i.repeat ?? null, onceMiles: i.onceMiles ?? null },
        repeat = asRepeat(rule);
      if (isCar && (i.dueOn || i.repeatAnchor === 'due'))
        throw invalid('When a car’s maintenance is due is worked out from when it was last done. Send that.');
      const row = await db()
        .insertInto('routines')
        .values({
          assetId: a.id,
          steps: i.steps ?? '',
          sinceMiles: isCar ? (i.sinceMiles ?? (await milesToCountFrom(a.id, i.everyMiles))) : null,
          sinceOn,
          sinceDone: !isCar && !!i.sinceOn,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const dueOn = isCar ? null : (i.dueOn ?? nextDate(rule.repeat!, sinceOn));
      const taskId = await insertTask(
        {
          title: i.name,
          notes: i.notes,
          assigneeId,
          dueOn,
          startOn: dueOn && showsFrom(rule.repeat, dueOn),
        },
        { ...repeat, repeatAnchor: i.repeatAnchor, routineId: row.id },
      );
      await linkTask(taskId, { type: a.kind, id: a.id });
      await setRooms(taskId, a.id, roomIds);
      await setNeeds(a, row.id, parts);
      await setSpecs(a, row.id, specs);
      await addLinks({ type: 'routine', id: row.id }, links);
      await dateAll([a]);
      return { id: row.id, taskId };
    },
  }),
  'maintenance.update_routine': action({
    ...any,
    summary:
      'Change routine maintenance: how it is done and what it takes, and how often for a car. How often for a house or something else is changed on its task. A list that is sent replaces the whole of the one there',
    effect: 'write',
    input: z.strictObject({ id, ...some(routineFields) }),
    consent: async (ctx, i) => {
      mayChange(ctx, await assetWith('routines', i.id, 'routine maintenance'));
      if ([i.name, i.notes, i.assigneeId, i.roomIds, i.sinceOn].some((x) => x !== undefined)) requireTasks(ctx);
      return dropsAny(ctx, [
        ['parts', i.parts?.map(needKey), () => needKeys(i.id)],
        ['sizes', i.specs, () => specIds(i.id)],
      ]);
    },
    run: async (ctx, { id: routineId, parts, specs, roomIds, name: title, notes, assigneeId, ...i }) => {
      await notAhead(i.sinceOn);
      const a = await heldWith(ctx, 'routines', routineId, 'routine maintenance');
      onlyFor(a, { ...i, roomIds });
      const was = (await withRoutines({ ids: [a.id] }))[0]!.routines.find((r) => r.id === routineId);
      if (!was) throw notFound('routine maintenance');
      const rule = {
          everyMiles: i.everyMiles === undefined ? was.everyMiles : i.everyMiles,
          repeat: i.repeat === undefined ? was.repeat : i.repeat,
          onceMiles: i.onceMiles === undefined ? was.onceMiles : i.onceMiles,
        },
        moved =
          rule.everyMiles !== was.everyMiles ||
          rule.onceMiles !== was.onceMiles ||
          !isDeepStrictEqual(rule.repeat, was.repeat),
        task = given({ title, notes, assigneeId });
      if (moved && a.kind !== 'auto') throw invalid('Change how often this is due on its task.');
      if (moved || roomIds || Object.keys(task).length) {
        requireTasks(ctx);
        if (assigneeId !== undefined && assigneeId !== was.assigneeId) await assertMembers([assigneeId]);
        const set = { ...task, ...(moved ? { ...asRepeat(rule), chosenOn: null, chosenFrom: null } : {}) };
        if (was.state !== 'done' || !moved) {
          if (Object.keys(set).length) {
            const { numUpdatedRows } = await db()
              .updateTable('tasks')
              .set(set)
              .where('id', '=', was.taskId)
              .executeTakeFirst();
            if (!numUpdatedRows) throw forbidden('That task is someone else’s to change.');
          }
        }
        // It came once and was done. Due again, it is another task.
        else if (
          !(await addTurn({
            ...(await getTask(was.taskId)),
            ...set,
            repeatRule: rule.repeat,
            dueOn: null,
            startOn: null,
          }))
        )
          throw conflict('This can’t start again. Delete it and add it as new.');
        await setRooms(was.taskId, a.id, roomIds);
      }
      const kept = given({
        steps: i.steps,
        sinceMiles: i.sinceMiles,
        sinceOn: i.sinceOn,
        sinceDone: i.sinceOn && a.kind !== 'auto' ? true : undefined,
      });
      // What it counted from while miles didn't matter to it may be nothing at all.
      if (rule.everyMiles && !was.everyMiles && !was.sinceMiles && i.sinceMiles === undefined)
        kept.sinceMiles = await milesToCountFrom(a.id, rule.everyMiles);
      if (Object.keys(kept).length) await db().updateTable('routines').set(kept).where('id', '=', routineId).execute();
      // Until it is first done here, its next time counts from this day. A car's is worked out from the car.
      if (i.sinceOn && i.sinceOn !== was.sinceOn && a.kind !== 'auto' && rule.repeat && !was.last?.historyId) {
        requireTasks(ctx);
        const dueOn = nextDate(rule.repeat, i.sinceOn);
        await db()
          .updateTable('tasks')
          .set({ dueOn, startOn: showsFrom(rule.repeat, dueOn) })
          .where('id', '=', was.taskId)
          .where('completedAt', 'is', null)
          .execute();
      }
      await setNeeds(a, routineId, parts);
      await setSpecs(a, routineId, specs);
      await dateAll([a]);
    },
  }),
  'maintenance.delete_routine': action({
    ...any,
    summary:
      'Delete routine maintenance, and its open task. What was done stays in the history, and its files in the folder. An agent needs to be allowed to change tasks too',
    effect: 'delete',
    input: byId,
    consent: async (ctx, i) => {
      requireTasks(ctx);
      return mayDrop('routines', 'routine maintenance')(ctx, i);
    },
    run: async (ctx, i) => {
      requireTasks(ctx);
      await heldWith(ctx, 'routines', i.id, 'routine maintenance');
      await deleteRoutine(i.id);
    },
  }),

  // ── History ──
  'maintenance.add_history': action({
    ...any,
    summary:
      'Write down older work that has no task here, such as a roof from before you moved in. Work that has a task is written down by completing the task',
    effect: 'write',
    input: z.strictObject({
      assetId,
      ...some(lineFields),
      doneOn: lineFields.doneOn,
      routineId: id.optional().describe('The routine maintenance it was, if it was one.'),
      other: text(500).optional().describe('What was done, such as New roof. Needed without routineId.'),
    }),
    run: async (ctx, { assetId: of, routineId, parts, purchaseIds: paid, ...i }) => {
      const a = await held(ctx, of),
        other = i.other?.trim() ?? '';
      if (!routineId && !other) throw invalid('Say what was done.');
      await notAhead(i.doneOn);
      if (i.miles !== undefined) {
        if (a.kind !== 'auto') throw invalid('Only a car has a mileage.');
        await checkMiles(a.id, i.doneOn, i.miles);
      }
      const routine = routineId
        ? (await withRoutines({ ids: [a.id] }))[0]!.routines.find((r) => r.id === routineId)
        : undefined;
      if (routineId && !routine) throw notFound('routine maintenance');
      const who = await whoDid({
        atShop: i.atShop ?? !!(i.contactId || i.shop?.trim()),
        shop: i.shop ?? '',
        contactId: i.contactId ?? null,
        memberId: i.memberId ?? null,
      });
      const row = await db()
        .insertInto('assetHistory')
        .values({
          assetId: a.id,
          doneOn: i.doneOn,
          miles: i.miles ?? null,
          ...who,
          costCents: i.costCents ?? null,
          other,
          notes: i.notes ?? '',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (routine)
        await db()
          .insertInto('assetHistoryJobs')
          .values({ historyId: row.id, routineId: routine.id, name: routine.name })
          .execute();
      await setLineParts(a, row.id, parts ?? []);
      await setPurchases(a, row.id, paid);
      if (routine && a.kind !== 'auto') await countFrom(routine, i.doneOn);
      await dateAll([a]);
      return row;
    },
  }),
  'maintenance.update_history': action({
    ...any,
    summary:
      'Correct or fill in a line of the history: who did it, what it cost, what was used, what to know next time. A list that is sent replaces the whole of the one there. When it was done and by whom change on its task too, so an agent needs to be allowed to change tasks for those',
    effect: 'write',
    input: z.strictObject({
      id,
      ...some(lineFields),
      other: text(500).optional().describe('What was done, besides its task.'),
    }),
    consent: async (ctx, i) => {
      mayChange(ctx, await assetWith('assetHistory', i.id, 'line of the history'));
      if ((i.doneOn !== undefined || i.memberId !== undefined) && (await tasksOf(i.id)).length) requireTasks(ctx);
      return asksAll(
        await dropsAny(ctx, [
          ['parts used', i.parts?.map((p) => `${p.partId} ${p.place}`), () => partsUsed(i.id)],
          ['purchases', i.purchaseIds, () => purchaseIds(i.id)],
        ]),
      );
    },
    run: async (ctx, { id: historyId, parts, purchaseIds: paid, ...i }) => {
      if (i.doneOn !== undefined || i.memberId !== undefined) {
        if ((await tasksOf(historyId)).length) requireTasks(ctx);
        await holdBeside(historyId);
      }
      const a = await heldWith(ctx, 'assetHistory', historyId, 'line of the history'),
        was = await db()
          .selectFrom('assetHistory')
          .select(['doneOn', 'miles', 'atShop', 'shop', 'contactId', 'memberId', 'other'])
          .where('id', '=', historyId)
          .executeTakeFirstOrThrow(),
        now = { ...was, ...given(i) };
      await notAhead(i.doneOn);
      if (i.miles !== undefined && a.kind !== 'auto') throw invalid('Only a car has a mileage.');
      const whoChanged = [i.atShop, i.shop, i.contactId, i.memberId].some((x) => x !== undefined);
      const who = whoChanged
        ? await whoDid(
            now.atShop
              ? // One that is only named takes the place of the contact it was.
                { ...now, contactId: i.shop && i.contactId === undefined ? null : now.contactId }
              : { ...now, shop: i.shop ?? '', contactId: i.contactId ?? null },
            was,
          )
        : {};
      const { doneOn: _on, miles: _m, memberId: _who, atShop: _at, shop: _s, contactId: _c, ...rest } = given(i);
      await db()
        .updateTable('assetHistory')
        .set({
          ...rest,
          ...who,
          byTick: false,
          // Put back below, once the day it was on that day is right.
          ...(i.miles === undefined ? {} : { miles: null, milesGuessed: false }),
        })
        .where('id', '=', historyId)
        .execute();
      await correctDone(ctx, { historyId }, { doneOn: i.doneOn, memberId: now.atShop ? undefined : i.memberId });
      if (i.miles !== undefined) {
        await checkMiles(a.id, now.doneOn, i.miles, historyId);
        await db().updateTable('assetHistory').set({ miles: i.miles }).where('id', '=', historyId).execute();
      }
      if (parts) await setLineParts(a, historyId, parts);
      await setPurchases(a, historyId, paid);
      const named = await db()
        .selectFrom('assetHistoryJobs')
        .select('id')
        .where('historyId', '=', historyId)
        .limit(1)
        .executeTakeFirst();
      if (!named && !now.other.trim()) throw invalid('Say what was done.');
      await dateAll([a]);
    },
  }),
  'maintenance.delete_history': action({
    ...any,
    summary:
      'Delete a line of the history. The parts it used go back on the shelf. Its task stays done: to take that back, open the task again',
    effect: 'delete',
    input: byId,
    consent: mayDrop('assetHistory', 'line of the history'),
    run: async (ctx, i) => {
      const a = await heldWith(ctx, 'assetHistory', i.id, 'line of the history');
      await deleteLine(a, i.id);
      await dateAll([a]);
    },
  }),
};

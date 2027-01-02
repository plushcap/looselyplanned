import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { registry } from '../actions/registry.ts';

// What the tests of houses, cars and stuff share: their maintenance and parts are the same.
// oxlint-disable-next-line typescript/no-explicit-any
export const run = (ctx: Ctx, name: string, input: unknown = {}): Promise<any> => runAction(registry, ctx, name, input);
type Id = { id: string };
/** Shorthands for one person of a household. */
export function shorthands(who: () => Ctx) {
  const get = async (assetId: string, area = 'house', as = who()) => run(as, `${area}.get`, { id: assetId });
  const routineOf = async (assetId: string, id: string, area = 'house') =>
    (await get(assetId, area)).routines.find((r: Id) => r.id === id);
  const fix = (id: string, more: object, as = who()) => run(as, 'maintenance.update_history', { id, ...more });
  return {
    get,
    routineOf,
    fix,
    routine: (assetId: string, more: object = {}): Promise<{ id: string; taskId: string }> =>
      run(who(), 'maintenance.create_routine', {
        assetId,
        name: 'Change the filters',
        repeat: { every: 90, unit: 'day' },
        ...more,
      }),
    /** Finish a task, and fill in the line it wrote. */
    finish: async (taskId: string, { doneOn, ...more }: { doneOn?: string; [k: string]: unknown } = {}, as = who()) => {
      const done = await run(as, 'tasks.complete', { id: taskId, doneOn }),
        id = done.history[0]?.id as string;
      if (Object.keys(more).length) await fix(id, more, as);
      return { ...done, id } as { id: string; nextId: string; nextDueOn: string; history: Id[] };
    },
    supply: async (assetId: string, more: object = {}): Promise<string> =>
      (
        await run(who(), 'parts.create', {
          assetId,
          kind: 'Filter 16x25x1',
          name: 'Acme MERV 11',
          onHand: 3,
          ...more,
        })
      ).id,
    onHand: async (assetId: string, id: string, area = 'house'): Promise<number> =>
      (await get(assetId, area)).kinds.flatMap((k: { parts: Id[] }) => k.parts).find((p: Id) => p.id === id).onHand,
    file: (name: string, of: object) =>
      run(who(), 'documents.upload', {
        name,
        contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'),
        for: of,
      }),
    filesOf: async (type: string, id: string): Promise<string[]> =>
      (await run(who(), 'documents.of_item', { for: { type, id } })).files
        .map((f: { name: string }) => f.name)
        .toSorted(),
  };
}

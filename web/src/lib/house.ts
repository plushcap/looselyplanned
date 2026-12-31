import type { ActionOutput } from '@lp/server/api';
import { plural } from './format.ts';

export type HouseLine = ActionOutput<'house.list'>[number];
export type House = ActionOutput<'house.get'>;
export type Routine = House['routines'][number];
export type Time = Routine['times'][number];
export type Room = House['rooms'][number];
export type Paint = Room['paints'][number];
export type Appliance = House['appliances'][number];
export type Supply = House['kinds'][number]['parts'][number];

export const housePath = (id: string, tab = '', part = ''): string =>
  `/house/${[id, tab, part].filter(Boolean).join('/')}`;
/** What is left before it is due: "6 days left", "19 days over". */
export function leftText({ state, daysLeft }: Pick<Routine, 'state' | 'daysLeft'>): string {
  if (state === 'done') return 'Done';
  if (daysLeft === null) return 'No date';
  if (daysLeft === 0) return 'Due today';
  return `${plural(Math.abs(daysLeft), 'day')} ${daysLeft < 0 ? 'over' : 'left'}`;
}
/** Where in the house something is, by name: its rooms, then what it is for. */
export const placesOf = (
  h: Pick<House, 'rooms' | 'appliances'>,
  x: { roomIds?: string[]; applianceIds?: string[] },
): string =>
  [...h.rooms.filter((r) => x.roomIds?.includes(r.id)), ...h.appliances.filter((a) => x.applianceIds?.includes(a.id))]
    .map((p) => p.name)
    .join(', ');

/** One supply as the list shows it, or a kind that something uses and none was added of. */
export interface Line {
  id: string;
  kindId: string;
  kind: string;
  supply: Supply | null;
  /** The routine maintenance that uses it, and where each goes. */
  uses: { routine: Routine; places: string[] }[];
  appliance: Appliance | undefined;
  /** The most that one time takes of its kind, which any brand of it counts toward. */
  need: number;
  /** How many more of its kind the next time takes. Only its first brand says so. */
  short: number;
  /** Its room, or the whole house. */
  group: string;
}
export const WHOLE = 'Whole house';
/** Every supply by where it is used, the whole house last. */
export function linesOf(h: House): Line[] {
  const lines = h.kinds.flatMap((k) => {
    const uses = h.routines
        .filter((r) => r.state !== 'done')
        .map((routine) => ({ routine, needs: routine.needs.filter((n) => n.kindId === k.id) }))
        .filter((u) => u.needs.length),
      need = Math.max(0, ...uses.map((u) => u.needs.reduce((n, x) => n + x.quantity, 0))),
      onHand = k.parts.reduce((n, p) => n + p.onHand, 0);
    return (k.parts.length ? k.parts : [null]).map((supply, i): Line => {
      const appliance = h.appliances.find((a) => a.id === supply?.applianceId),
        rooms = new Set([
          ...(appliance?.roomId ? [appliance.roomId] : []),
          ...uses.flatMap((u) => u.routine.roomIds),
          ...uses.flatMap((u) =>
            h.appliances.filter((a) => u.routine.applianceIds.includes(a.id)).map((a) => a.roomId),
          ),
        ]);
      const only = rooms.size === 1 ? h.rooms.find((r) => rooms.has(r.id)) : undefined;
      return {
        id: supply?.id ?? k.id,
        kindId: k.id,
        kind: k.name,
        supply,
        uses: uses.map((u) => ({ routine: u.routine, places: u.needs.map((n) => n.place).filter(Boolean) })),
        appliance,
        need,
        short: i ? 0 : Math.max(0, need - onHand),
        group: only?.name ?? WHOLE,
      };
    });
  });
  return lines.toSorted(
    (a, b) => Number(a.group === WHOLE) - Number(b.group === WHOLE) || a.group.localeCompare(b.group),
  );
}
/** When each place last had its supply changed, by what was logged. */
export const lastChanged = (h: House, r: Routine, n: Routine['needs'][number]): string | null => {
  const its = new Set(h.kinds.find((k) => k.id === n.kindId)?.parts.map((p) => p.id));
  return (
    r.times.find((t) => t.parts.some((p) => p.place === n.place && (!p.partId || its.has(p.partId))))?.doneOn ?? null
  );
};
/** What one time used, in words: "Used 2 of Acme 16x25x1". */
export function usedText(t: Time): string {
  const by = new Map<string, number>();
  for (const p of t.parts) by.set(p.name, (by.get(p.name) ?? 0) + p.quantity);
  return by.size ? `Used ${[...by].map(([name, n]) => `${n} of ${name}`).join(' and ')}` : '';
}

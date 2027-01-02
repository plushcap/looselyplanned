import type { ActionOutput } from '@lp/server/api';
import { ASSET_AREAS, ASSET_PATHS, everyText, mi, type AssetKind, type RoutineDue } from '@lp/shared';
import { useAction, useMe, type SignedIn } from './api.ts';
import { plural } from './format.ts';

// What a car, a house and other stuff have alike. Each has pages of its own, made of the same parts.

/** One of the three, with everything there is about it. */
export type Thing = Omit<ActionOutput<'stuff.get'>, 'category' | 'home' | 'room'>;
export type Routine = Thing['routines'][number];
/** A line of the history: what was done, when and by whom. */
export type Line = Thing['history'][number];
export type Part = Thing['kinds'][number]['parts'][number];
export type Warranty = Thing['warranties'][number];
export type Coverage = Warranty['coverage'] | 'none';

/** The page of one, or of something on a tab of it. */
export const thingPath = (type: AssetKind, id: string, tab = '', part = ''): string =>
  [ASSET_PATHS[type], id, tab, part].filter(Boolean).join('/');
/** What the folders of its kind are in, in Documents. */
export const ROOT: Record<AssetKind, string> = { auto: 'Autos', house: 'House', stuff: 'Stuff' };
export const mayChange = ({ access }: SignedIn, type: AssetKind): boolean => access[ASSET_AREAS[type]] === 'all';
/** Whether this person may change its maintenance, which is tasks as well. */
export const mayMaintain = (me: SignedIn, type: AssetKind): boolean =>
  mayChange(me, type) && me.access.tasks !== 'none' && me.access.tasks !== 'view';
/** One of the three by its id, wherever it is shown. */
export function useThing(type: AssetKind, id: string, when = true): Thing | undefined {
  const auto = useAction('autos.get', { id }, when && type === 'auto'),
    house = useAction('house.get', { id }, when && type === 'house'),
    stuff = useAction('stuff.get', { id }, when && type === 'stuff');
  return { auto, house, stuff }[type].data;
}

/** Every car, house and other thing this person can see, to choose from. */
export function useThings(of: Record<AssetKind, boolean>) {
  const { access } = useMe(),
    may = (type: AssetKind): boolean => of[type] && access[ASSET_AREAS[type]] !== 'none',
    cars = useAction('autos.list', {}, may('auto')).data?.cars,
    houses = useAction('house.list', {}, may('house')).data,
    stuff = useAction('stuff.list', { status: 'all' }, may('stuff')).data;
  // A query that is off still answers with what another page loaded.
  return {
    cars: (may('auto') && cars) || [],
    houses: (may('house') && houses) || [],
    stuff: (may('stuff') && stuff) || [],
  };
}

export const partName = (p: { name: string; partNo: string }): string => `${p.name} ${p.partNo}`.trim();
/** How often it comes round: "Every 5,000 mi or 6 months", "Once, at 50,000 mi". */
export const rhythm = (r: Pick<Routine, 'everyMiles' | 'repeat' | 'onceMiles'>): string =>
  r.onceMiles === null ? everyText(r) : `Once, at ${mi(r.onceMiles)}`;
/** A mileage that was only worked out says so. */
export const about = (x: { miles: number | null; milesGuessed: boolean }): string =>
  x.miles === null ? 'Mileage not known' : `${x.milesGuessed ? 'About ' : ''}${mi(x.miles)}`;
/** Whether its date comes before its mileage does. */
export const byDate = (d: RoutineDue): boolean =>
  d.daysLeft !== null && (d.milesLeft === null || d.dueOn === d.aboutOn);
/** What is left before it is due, by whichever comes first: "420 mi left", "12 days over". */
export function leftText(d: RoutineDue): string {
  if (d.state === 'done') return 'Done';
  const days = byDate(d),
    n = days ? d.daysLeft : d.milesLeft;
  if (n === null) return d.dueMiles === null ? 'No date' : 'No mileage yet';
  if (n === 0) return days ? 'Due today' : 'Due now';
  const size = Math.abs(n);
  return `${days ? plural(size, 'day') : mi(size)} ${n < 0 ? 'over' : 'left'}`;
}
export const tone = (state: string): string => (state === 'late' ? 'danger' : state === 'soon' ? 'warning' : '');

export const byWhom = (h: Pick<Line, 'atShop' | 'shop' | 'memberName'>): string =>
  h.atShop ? h.shop || 'A company' : (h.memberName ?? '');
/** What was done, in words. */
export const whatOf = (h: Pick<Line, 'jobs' | 'other'>): string =>
  [...h.jobs.map((j) => j.name), h.other].filter(Boolean).join(', ');
/** The history with each thing that came round together: what was done once, and the times of what was done again. */
export function seriesOf(history: Line[]): { id: string; name: string; lines: Line[] }[] {
  const by = new Map<string, { id: string; name: string; lines: Line[] }>();
  for (const h of history) {
    const only = h.jobs.length === 1 && !h.other ? h.jobs[0]! : null,
      key = only?.routineId ?? h.id,
      was = by.get(key);
    if (was) was.lines.push(h);
    else by.set(key, { id: key, name: whatOf(h), lines: [h] });
  }
  return [...by.values()];
}

/** Whose page a link opens, for someone deciding whether to. */
export function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
/** What a saved link is called, one without a title included. */
export const linkName = (l: { title: string; url: string }): string => l.title || siteOf(l.url);
export const isVideo = (url: string): boolean => /^(m\.)?(youtube\.com|youtu\.be|vimeo\.com)$/.test(siteOf(url));

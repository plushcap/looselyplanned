import type { ActionOutput } from '@lp/server/api';
import { everyText, mi, type RoutineDue } from '@lp/shared';
import { plural } from './format.ts';

export type CarLine = ActionOutput<'autos.list'>['cars'][number];
export type Car = ActionOutput<'autos.get'>;
export type Routine = Car['routines'][number];
export type Work = Car['history'][number];
export type Part = Car['kinds'][number]['parts'][number];

/** Where a mileage came from. */
export const sourceText = (r: Car['readings'][number]): string =>
  r.source === 'hand' ? 'Typed in' : r.source === 'work' ? 'From work logged' : 'From Home Assistant';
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
  if (n === null) return 'No mileage yet';
  if (n === 0) return 'Due now';
  const size = Math.abs(n);
  return `${days ? plural(size, 'day') : mi(size)} ${n < 0 ? 'over' : 'left'}`;
}
export const carPath = (id: string, tab = '', part = ''): string =>
  `/autos/${[id, tab, part].filter(Boolean).join('/')}`;
export const milesOf = (m: CarLine['mileage']): string =>
  m ? `${m.estimated ? 'About ' : ''}${mi(m.miles)}` : 'No mileage yet';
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

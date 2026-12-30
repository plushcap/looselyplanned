import type { ActionOutput } from '@lp/server/api';
import { mi, type JobDue } from '@lp/shared';
import { plural } from './format.ts';

export type CarLine = ActionOutput<'autos.list'>['cars'][number];
export type Car = ActionOutput<'autos.get'>;
export type Job = Car['jobs'][number];
export type Work = Car['history'][number];
export type Part = Car['kinds'][number]['parts'][number];

/** What differs from what a form was opened with: only that is sent, so what someone else changed meanwhile stays. */
export const changed = <T extends object>(now: T, was: object): Partial<T> =>
  Object.fromEntries(
    Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify((was as Record<string, unknown>)[k])),
  ) as Partial<T>;
export const partName = (p: { name: string; partNo: string }): string => `${p.name} ${p.partNo}`.trim();
const monthsText = (n: number): string => (n % 12 ? plural(n, 'month') : plural(n / 12, 'year'));
/** How often a job comes round: "Every 5,000 mi or 6 months". */
export const rhythm = (j: Pick<Job, 'everyMiles' | 'everyMonths' | 'onceMiles'>): string =>
  j.onceMiles !== null
    ? `Once, at ${mi(j.onceMiles)}`
    : `Every ${[
        j.everyMiles !== null && mi(j.everyMiles),
        j.everyMonths !== null && monthsText(j.everyMonths).replace(/^1 /, ''),
      ]
        .filter(Boolean)
        .join(' or ')}`;
/** Whether its date comes before its mileage does. */
export const byDate = (d: JobDue): boolean => d.daysLeft !== null && (d.milesLeft === null || d.dueOn === d.aboutOn);
/** What is left before it is due, by whichever comes first: "420 mi left", "12 days over". */
export function leftText(d: JobDue): string {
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
export const isVideo = (url: string): boolean => /^(m\.)?(youtube\.com|youtu\.be|vimeo\.com)$/.test(siteOf(url));
/** A link as someone types one, with or without its https. */
export const toUrl = (typed: string): string => {
  const t = typed.trim();
  return !t || /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
};

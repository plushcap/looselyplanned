import type { ActionOutput } from '@lp/server/api';
import { mi } from '@lp/shared';
import { thingPath } from './things.ts';

export type CarLine = ActionOutput<'autos.list'>['cars'][number];
export type Car = ActionOutput<'autos.get'>;

/** Where a mileage came from. */
export const sourceText = (r: Car['readings'][number]): string =>
  r.source === 'hand' ? 'Typed in' : r.source === 'work' ? 'From the history' : 'From Home Assistant';
export const carPath = (id: string, tab = '', part = ''): string => thingPath('auto', id, tab, part);
export const milesOf = (m: CarLine['mileage']): string =>
  m ? `${m.estimated ? 'About ' : ''}${mi(m.miles)}` : 'No mileage yet';

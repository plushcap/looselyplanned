import type { CalendarItem } from '@lp/server/api';
import type { AccessLevel, Area } from '@lp/shared';
import { CakeSlice, IdCard, Layers, Map as MapIcon, SquareCheck, Stethoscope, type LucideIcon } from 'lucide-react';
import type { Tint } from './ui.tsx';

export type Kind = CalendarItem['kind'];
/** Each kind, with the area it comes from when it comes from one: someone without that area isn't offered it. */
export const KINDS: Record<Kind, { name: string; one: string; icon: LucideIcon; tint: Tint; area?: Area }> = {
  task: { name: 'Tasks', one: 'Task', icon: SquareCheck, tint: 'plum', area: 'tasks' },
  trip: { name: 'Trips', one: 'Trip', icon: MapIcon, tint: 'coral', area: 'trips' },
  date: { name: 'Important dates', one: 'Important date', icon: CakeSlice, tint: 'rose' },
  expiry: { name: 'Expirations', one: 'Expiration', icon: IdCard, tint: 'amber' },
  project: { name: 'Projects', one: 'Project', icon: Layers, tint: 'green', area: 'projects' },
  health: { name: 'Healthcare', one: 'Visit', icon: Stethoscope, tint: 'plum', area: 'health' },
};
export const kindsFor = (access: Record<Area, AccessLevel>): Kind[] =>
  (Object.keys(KINDS) as Kind[]).filter((k) => {
    const { area } = KINDS[k];
    return !area || access[area] !== 'none';
  });

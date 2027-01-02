import type { Action } from '../core/action.ts';
import { parts, warranties } from './assets.ts';
import { autos } from './autos.ts';
import { documents, family } from './library.ts';
import { health } from './health.ts';
import { healthDaily } from './health-daily.ts';
import { healthImport } from './health-import.ts';
import { healthInsurance } from './health-insurance.ts';
import { healthVaccines } from './health-vaccines.ts';
import { healthVisits } from './health-visits.ts';
import { healthWorkouts } from './health-workouts.ts';
import { house } from './house.ts';
import { journal } from './journal.ts';
import { links } from './links.ts';
import { milestones, workItems } from './milestones.ts';
import { notes } from './notes.ts';
import { overview } from './overview.ts';
import { projects, trips } from './plans.ts';
import { contacts } from './contacts.ts';
import { purchases } from './records.ts';
import { settings } from './settings.ts';
import { maintenance } from './maintenance.ts';
import { stuff } from './stuff.ts';
import { tasks } from './tasks.ts';

/** Everything a person can do. The web app and MCP both read this, so a feature is in both or neither. */
export const actions = {
  ...overview,
  ...tasks,
  ...projects,
  ...milestones,
  ...workItems,
  ...trips,
  ...purchases,
  ...autos,
  ...house,
  ...stuff,
  ...maintenance,
  ...parts,
  ...warranties,
  ...links,
  ...notes,
  ...contacts,
  ...documents,
  ...family,
  ...health,
  ...healthVisits,
  ...healthVaccines,
  ...healthInsurance,
  ...healthDaily,
  ...healthWorkouts,
  ...healthImport,
  ...journal,
  ...settings,
};
export type Actions = typeof actions;
export const registry = actions as unknown as Record<string, Action>;

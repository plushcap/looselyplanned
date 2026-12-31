import type { AccessLevel, Area, HouseholdSettings, Role } from '@lp/shared';
import { forbidden } from './errors.ts';

/** What an agent's request would remove, one by one, and a digest of what else has to be the same when it is done. */
export interface Goes {
  gone: string[];
  same: string;
}
/** Who is acting: a person, or that person's agent on one MCP client. Never more than the person may do. */
export interface Ctx {
  householdId: string;
  memberId: string;
  memberName: string;
  role: Role;
  access: Record<Area, AccessLevel>;
  settings: HouseholdSettings;
  session?: { id: string; reauthenticatedAt: Date | null };
  agent?: { id: string; name: string; clientId: string; clientName: string; scopes: string[] };
  /** Who approved exactly this call. */
  approved?: { memberId: string; adult: boolean; reason: string; goes?: Goes };
}
/** The areas a person can grant a client, one by one. */
export const SCOPE_AREAS = [
  'tasks',
  'projects',
  'trips',
  'purchases',
  'autos',
  'shared_contacts',
  'private_contacts',
  'documents',
  'family',
  'health',
] as const satisfies readonly Area[];
/** A person's access, narrowed to what they granted one client. access_to() in the database does the same. */
export function narrowAccess(access: Ctx['access'], scopes: readonly string[]): Ctx['access'] {
  const level = (area: Area): AccessLevel =>
    area === 'agent'
      ? access[area]
      : scopes.includes(`${area}:write`)
        ? access[area]
        : !scopes.includes(`${area}:read`)
          ? 'none'
          : access[area] === 'all'
            ? 'view'
            : access[area];
  return Object.fromEntries((Object.keys(access) as Area[]).map((a) => [a, level(a)])) as Ctx['access'];
}
export const isAdult = (ctx: Ctx): boolean => ctx.role === 'owner' || ctx.role === 'adult';
/** Whether this person's role may have an agent at all. */
export const mayHaveAgent = (ctx: Ctx): boolean => ctx.role !== 'kid' && ctx.access.agent !== 'none';
export function requireAgentAllowed(ctx: Ctx, whose = 'Your'): void {
  if (!mayHaveAgent(ctx)) throw forbidden(`${whose} role can’t have an agent.`);
}
const RANK: Record<AccessLevel, number> = { none: 0, own: 1, view: 1, asks: 2, all: 3 };
export type Need = 'some' | 'change' | 'all';
/** 'some': any access. 'change': may change at least their own. 'all': may change everything. */
export function requireAccess(ctx: Ctx, area: Area, need: Need): void {
  const level = ctx.access[area];
  const ok = need === 'some' ? RANK[level] > 0 : need === 'all' ? level === 'all' : level === 'all' || level === 'own';
  if (!ok) throw forbidden();
}
/** For actions that pick their area as they run: an agent's client must have been granted changes there. */
export function requireWriteScope(ctx: Ctx, ...areas: Area[]): void {
  if (ctx.agent && !areas.some((a) => ctx.agent!.scopes.includes(`${a}:write`)))
    throw forbidden('This client may only read that.');
}

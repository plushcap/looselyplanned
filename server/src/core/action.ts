import { FIRST_DAY, LAST_DAY, type Area } from '@lp/shared';
import { z } from 'zod';
import { db, withScope } from '../db/db.ts';
import { recentlyReauthenticated } from '../auth/service.ts';
import { notify } from '../services/notify.ts';
import { audit } from '../services/audit.ts';
import { requireAccess, type Ctx, type Need } from './context.ts';
import { seal } from './crypto.ts';
import { logger } from './logger.ts';
import { AppError, conflict, forbidden, invalid, reauthRequired } from './errors.ts';

/** What an agent's person must say yes to: something that is only theirs to share, or something a list no longer has. */
type Consent = 'person' | 'drops' | null;
/**
 * One thing a person can do. Defined once, served twice: POST /api/actions/<name> for the web
 * app and a tool for MCP. `mcp: 'app_only'` is for what agents must never do, and nothing else.
 */
export interface Action<I extends z.ZodObject = z.ZodObject, O = unknown, P = unknown> {
  summary: string;
  area: Area | null;
  need?: Need;
  effect: 'read' | 'write' | 'delete';
  mcp: 'open' | 'app_only';
  /** The person must have signed in again within 5 minutes. */
  reauth?: boolean;
  input: I;
  /** For agents: who must approve this call first, beyond the rules every action follows. */
  consent?: (ctx: Ctx, input: z.output<I>) => Promise<Consent> | Consent;
  /** Whether this touches only the person's own things, so a Teen's agent needs no adult. */
  ownOnly?: (ctx: Ctx, input: z.output<I>) => Promise<boolean> | boolean;
  /** What it is about, by name, where the input has only ids. Shown to the agent's own person, never to the adults. */
  names?: (ctx: Ctx, input: z.output<I>) => Promise<[string, string][]>;
  /** Slow work on what was sent, such as opening a picture, done before the transaction so none waits on it. */
  prepare?: (ctx: Ctx, input: z.output<I>) => Promise<P>;
  run: (ctx: Ctx, input: z.output<I>, prepared: P) => Promise<O>;
}
export const action = <I extends z.ZodObject, O, P = void>(a: Action<I, O, P>): Action<I, O, P> => a;

/**
 * Never in an answer to an agent, wherever it appears. The queries already leave these
 * out for agents; this is the second lock. Not a setting: nothing can open it.
 */
export const MCP_BLOCKED_KEYS = new Set([
  'number',
  'numberLast4',
  'numberSealed',
  'memberNumber',
  'memberNumberSealed',
  'fields',
  'fieldsSealed',
  'birthPlace',
  'placeOfBirth',
  'ssn',
  'keySealed',
  'storageKey',
  'photoKey',
  'passwordHash',
  'pinHash',
  'tokenHash',
  'subscriptionSealed',
  'inputSealed',
  'accessTokenSealed',
  'refreshTokenSealed',
]);
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !MCP_BLOCKED_KEYS.has(k))
      .map(([k, v]) => [k, scrub(v)]),
  );
}

export interface PendingApproval {
  status: 'pending_approval';
  approvalId: string;
  message: string;
}
const memberScope = (ctx: Ctx) =>
  ({ kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId, agentScopes: ctx.agent?.scopes }) as const;

async function logActivity(
  ctx: Ctx,
  name: string,
  a: Action,
  input: Record<string, unknown>,
  outcome: string,
): Promise<string> {
  const targetId = typeof input['id'] === 'string' ? input['id'] : null;
  const row = await db()
    .insertInto('agentActivity')
    .values({
      agentId: ctx.agent!.id,
      memberId: ctx.memberId,
      clientId: ctx.agent!.clientId,
      action: name,
      summary: a.summary,
      targetType: name.split('.')[0]!,
      targetId,
      outcome,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
/** Who must say yes before an agent does this. Sharing something private is its person's to decide, never shown to anyone else. */
async function approver(ctx: Ctx, a: Action, input: never): Promise<'person' | 'adults' | null> {
  if (!ctx.agent || a.effect === 'read') return null;
  const consent = await a.consent?.(ctx, input);
  if (consent === 'person') return 'person';
  if (ctx.access.agent === 'asks' && !(await a.ownOnly?.(ctx, input))) return 'adults';
  return (consent === 'drops' || a.effect === 'delete') && ctx.settings.agentsAskBeforeDelete ? 'person' : null;
}
/** Whether an agent's person is asked before something private is shared. A Teen always is, since no adult would be. */
export const asksToShare = (ctx: Ctx): boolean => ctx.settings.agentsAskBeforeSharing || ctx.access.agent === 'asks';

/** The fields of a new item with none of them required, as a change has them. */
export const some = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape).partial().shape;

/** An agent that leaves something out of a whole list deletes it, and asks as for any delete. */
export const dropsAny = async (
  ctx: Ctx,
  lists: [sent: readonly string[] | undefined, there: () => Promise<readonly string[]>][],
): Promise<'drops' | null> => {
  if (!ctx.settings.agentsAskBeforeDelete) return null;
  for (const [sent, there] of lists) {
    if (!sent) continue;
    // Each one sent stands for one that is there: two may be alike.
    const left = [...sent];
    for (const x of await there()) {
      const at = left.indexOf(x);
      if (at < 0) return 'drops';
      left.splice(at, 1);
    }
  }
  return null;
};

/** Deletes that log an event of their own, with more to say. */
const AUDITS_ITSELF = new Set(['documents.delete', 'ids.delete']);
export async function runAction(
  registry: Record<string, Action>,
  ctx: Ctx,
  name: string,
  raw: unknown,
): Promise<unknown> {
  const a = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (!a) throw new AppError(404, 'UNKNOWN_ACTION', 'There is no such action.');
  if (ctx.agent && a.mcp !== 'open') {
    await withScope(memberScope(ctx), async () => {
      await logActivity(ctx, name, a, {}, 'refused');
      await audit('agent.refused', ctx, { action: name });
    });
    throw forbidden('Agents can never do this. A person has to do it in the app.');
  }
  if (a.reauth && !recentlyReauthenticated(ctx)) throw reauthRequired();
  const parsed = a.input.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new AppError(400, 'INVALID', `${issue.path.join('.') || 'The request'}: ${issue.message}`, {
      fields: parsed.error.issues.map((i) => i.path.join('.')),
    });
  }
  const input = parsed.data as never;
  try {
    if (a.area) requireAccess(ctx, a.area, a.need ?? (a.effect === 'read' ? 'some' : 'change'));
    // An area read only, by scope: 'own' looks the same for reading and writing, so writes are checked here.
    if (ctx.agent && a.effect !== 'read' && a.area && !ctx.agent.scopes.includes(`${a.area}:write`))
      throw forbidden('This client may only read that.');
    const prepared = await a.prepare?.(ctx, input);
    return await withScope(memberScope(ctx), async () => {
      const audience = await approver(ctx, a, input);
      if (audience && !ctx.approved) return requestApproval(ctx, name, a, input, audience);
      // Roles and items change while a request waits, and with them who may say yes.
      if (audience && !(audience === 'adults' ? ctx.approved!.adult : ctx.approved!.memberId === ctx.memberId))
        throw conflict('Someone else has to approve this now. Have the agent ask again.');
      const result = await a.run(ctx, input, prepared);
      if (!ctx.agent) {
        if (name.endsWith('.delete') && !AUDITS_ITSELF.has(name))
          await audit('item.deleted', ctx, { action: name, id: (input as { id?: unknown }).id ?? null });
        return result ?? { ok: true };
      }
      await logActivity(ctx, name, a, input, 'done');
      if (a.effect === 'delete') await audit('agent.deleted', ctx, { action: name });
      return scrub(result ?? { ok: true });
    });
  } catch (error) {
    const busy = noConnection(error);
    // In a transaction of its own: the failed one took its log entry with it. With no connection there is none for it.
    if (ctx.agent && !busy)
      await withScope(memberScope(ctx), () =>
        logActivity(ctx, name, a, input, error instanceof AppError && error.status === 403 ? 'refused' : 'failed'),
      ).catch(() => undefined);
    // A person only tries again, but two actions that hold things in a different order are ours to fix.
    if ((error as { code?: unknown }).code === '40P01') logger.warn({ err: error, action: name }, 'Deadlock');
    if (busy) logger.warn({ err: error, action: name }, 'No database connection was free');
    throw friendly(error);
  }
}
/** How the pool says, with no code, that a connection took too long: one to come free, or a new one to open. */
const NO_CONNECTION = ['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout'];
const noConnection = (error: unknown): boolean => error instanceof Error && NO_CONNECTION.includes(error.message);
/** Database refusals that mean something to a person. Anything else stays an internal error. */
export function friendly(error: unknown): unknown {
  if (noConnection(error)) return new AppError(503, 'BUSY', 'The server is busy. Try again in a minute.');
  const code = (error as { code?: unknown }).code;
  if (code === '42501') return forbidden();
  if (code === '23503') return invalid("Something this links to isn't there any more.");
  if (code === '23505') return new AppError(409, 'CONFLICT', 'That is already there.');
  // Two changes each waited for the other, and the database let one go on.
  if (code === '40P01') return new AppError(409, 'CONFLICT', 'Someone changed this at the same time. Try again.');
  if (code === '23P01') return new AppError(409, 'CONFLICT', 'That overlaps one already there.');
  if (code === '23514' || code === '22007' || code === '22008')
    return invalid("Some of those values aren't allowed together.");
  return error;
}

/** What an approval's input is sealed to: its own request. */
export const approvalContext = (activityId: string): string => `approvals.input:${activityId}`;
/** The start of a value, never half of a character such as an emoji, which the database refuses. */
const start = (v: string): string => [...v].slice(0, 80).join('');
/** What whoever decides is shown: short plain values, never ids, files or anything agents may not see. */
export function summarize(input: Record<string, unknown>): [string, string][] {
  return (
    Object.entries(input)
      .filter(
        ([k, v]) =>
          !/(id|base64)$/i.test(k) &&
          !MCP_BLOCKED_KEYS.has(k) &&
          v !== undefined &&
          (v === null || typeof v !== 'object'),
      )
      .slice(0, 12)
      // What is being cleared says so: to stop a task repeating is `repeat: none`.
      .map(([k, v]) => [k, v === null ? 'none' : start(String(v))])
  );
}
async function requestApproval(
  ctx: Ctx,
  name: string,
  a: Action,
  input: Record<string, unknown>,
  audience: 'person' | 'adults',
): Promise<PendingApproval> {
  const activityId = await logActivity(ctx, name, a, input, 'pending');
  const { id } = await db()
    .insertInto('approvals')
    .values({
      agentActivityId: activityId,
      forMemberId: ctx.memberId,
      audience,
      operation: name,
      inputSealed: seal(JSON.stringify(input), approvalContext(activityId)),
      summary: JSON.stringify([
        ...summarize(input),
        ...(audience === 'person' ? ((await a.names?.(ctx, input as never)) ?? []).map(([k, v]) => [k, start(v)]) : []),
      ]),
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const to =
    audience === 'person'
      ? [ctx.memberId]
      : (
          await db()
            .selectFrom('members')
            .select('id')
            .where('role', 'in', ['owner', 'adult'])
            .where('deletedAt', 'is', null)
            .execute()
        ).map((m) => m.id);
  await notify(to, {
    kind: 'approval',
    title: `${ctx.agent!.name} for ${ctx.memberName} is asking`,
    body: a.summary,
    link: '/notifications',
  });
  return {
    status: 'pending_approval',
    approvalId: id,
    message: `${audience === 'person' ? ctx.memberName : 'An adult'} has to approve this within 24 hours: in Loosely Planned, open Notifications (the bell at the top) and look under “Waiting for you”. Nothing has changed yet. Don't send it again.`,
  };
}

// ── Inputs most actions share ────────────────────────────────────────────────────────
export const id = z.uuid();
export const name = (max = 120) => z.string().trim().min(1, 'Enter a name.').max(max);
export const text = (max = 10_000) => z.string().max(max);
/** Within the years the app works in: one further on couldn't be counted from, or shown. */
export const date = z.iso
  .date()
  .refine(
    (d) => d >= FIRST_DAY && d <= LAST_DAY,
    `Choose a day from ${FIRST_DAY.slice(0, 4)} to ${LAST_DAY.slice(0, 4)}.`,
  );
/** 'America/New_York', never '+05:30': PostgreSQL reads the sign of an offset the other way round. */
export const timeZone = z
  .string()
  .max(60)
  .refine((v) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: v });
      return /^[A-Za-z]/.test(v);
    } catch {
      return false;
    }
  }, 'Choose a time zone.');
export const cents = z.number().int().min(0).max(100_000_000_000).describe('Whole cents: $12.50 is 1250.');
export const page = {
  limit: z.number().int().min(1).max(200).default(100),
  offset: z.number().int().min(0).default(0),
};
export const byId = z.strictObject({ id });
export const like = (q: string): string => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
/** Only the keys that were sent, so a partial update never clears the rest. */
export function given<T extends Record<string, unknown>>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as never;
}

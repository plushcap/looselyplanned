import { FIRST_DAY, LAST_DAY, type Area } from '@lp/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { db, withScope } from '../db/db.ts';
import { recentlyReauthenticated } from '../auth/service.ts';
import { notify } from '../services/notify.ts';
import { audit } from '../services/audit.ts';
import { assertNamed, holdNamed, namesPrivate } from '../services/requests.ts';
import { requireAccess, type Ctx, type Goes, type Need } from './context.ts';
import { hashToken, openSealed, seal } from './crypto.ts';
import { logger } from './logger.ts';
import { AppError, conflict, forbidden, invalid, reauthRequired } from './errors.ts';

/**
 * What an agent's person must say yes to: something that is only theirs to share, or something that goes. And why, for
 * whoever decides: fixed words and counts, never what the item says.
 */
export interface Asks {
  for: 'person' | 'drops';
  why: string;
  /** What would go, one by one: ids, or the text of what has none. Whoever decides is shown each. */
  gone?: string[];
  /** What else has to be the same when it is done, such as which photo goes. Compared, and never shown. */
  same?: string[];
}
type Consent = Asks | null;
export const asksPerson = (why: string, same: string[] = []): Asks => ({ for: 'person', why, same });
export const drops = (why: string, gone: string[] = [], same: string[] = []): Asks => ({
  for: 'drops',
  why,
  gone,
  same,
});
/** The adults would learn of what is private from being asked about it, and a Teen doesn't answer for what is shared. */
export const nobodyToAsk = (ctx: Ctx): AppError =>
  forbidden(
    `This changes something shared and involves something private, so nobody can be asked about it. ${ctx.memberName} can do it in the app.`,
  );
/** Something private that would then be part of something shared. Its person decides, but not a Teen through an agent. */
export function asksToAdd(ctx: Ctx, why: string): Asks {
  if (ctx.access.agent === 'asks') throw nobodyToAsk(ctx);
  // Not a sharing the Owner wants asked about: still said, where it is asked about as a delete.
  return ctx.settings.agentsAskBeforeSharing ? asksPerson(why) : drops(why);
}
/** What is asked of a change to who sees something shared: who can't any more, or who then can. */
export function asksOnMove(ctx: Ctx, was: boolean, now: boolean, says: { hides: string; shows: string }): Consent {
  if (was === now) return null;
  if (now) return drops(says.hides);
  return asksToShare(ctx) ? asksToAdd(ctx, says.shows) : null;
}
/** Everything a call is asked about, together: its person decides where any of it is theirs alone. */
export function asksAll(...asks: Consent[]): Consent {
  const all = asks.filter((a) => a !== null);
  return all.length
    ? {
        for: all.some((a) => a.for === 'person') ? 'person' : 'drops',
        why: all.map((a) => a.why).join(' '),
        gone: all.flatMap((a) => a.gone ?? []),
        same: all.flatMap((a) => a.same ?? []),
      }
    : null;
}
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
  'outlineSealed',
  'goneSealed',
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
export const memberScope = (ctx: Ctx) =>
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
interface Ask extends Goes {
  audience: 'person' | 'adults';
  why: string;
}
/** Who must say yes before an agent does this. Sharing something private is its person's to decide, never shown to anyone else. */
async function approver(ctx: Ctx, a: Action, input: never): Promise<Ask | null> {
  if (!ctx.agent || a.effect === 'read') return null;
  const consent = await a.consent?.(ctx, input),
    why = consent?.why ?? '',
    gone = consent?.gone?.toSorted() ?? [],
    what = { why, gone, same: consent?.same?.length ? hashToken(JSON.stringify(consent.same.toSorted())) : '' };
  if (consent?.for === 'person') return { audience: 'person', ...what };
  if (ctx.access.agent === 'asks' && !(await a.ownOnly?.(ctx, input))) {
    const named = await namesPrivate(input, gone);
    if (named === 'besides') throw nobodyToAsk(ctx);
    return named
      ? { ...what, audience: 'person', why: `${why} It is about something private, so only you are asked.`.trim() }
      : { audience: 'adults', ...what };
  }
  return (consent || a.effect === 'delete') && ctx.settings.agentsAskBeforeDelete
    ? { audience: 'person', ...what }
    : null;
}
/** Whether an agent's person is asked before something private is shared. A Teen always is, since no adult would be. */
export const asksToShare = (ctx: Ctx): boolean => ctx.settings.agentsAskBeforeSharing || ctx.access.agent === 'asks';

/** The fields of a new item with none of them required, as a change has them. */
export const some = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape).partial().shape;

/** One whole list a call can replace: what it holds, what was sent, and what is there. */
export type WholeList = [what: string, sent: readonly string[] | undefined, there: () => Promise<readonly string[]>];
/** An agent that leaves something out of a whole list deletes it, and asks as for any delete. */
export const dropsAny = async (ctx: Ctx, lists: WholeList[]): Promise<Asks | null> => {
  if (!ctx.settings.agentsAskBeforeDelete && ctx.access.agent !== 'asks') return null;
  const says: string[] = [],
    gone: string[] = [];
  for (const [what, sent, there] of lists) {
    if (!sent) continue;
    // Each one sent stands for one that is there: two may be alike.
    const left = [...sent],
      had = await there();
    const missing = had.filter((x) => {
      const at = left.indexOf(x);
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
    if (missing.length) says.push(`${missing.length} of ${had.length} ${what}`);
    gone.push(...missing);
  }
  return gone.length ? drops(`Removes ${says.join(', and ')}.`, gone) : null;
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
  if (cantKeep(parsed.data)) throw invalid('Text can’t have a null character or half of a character in it.');
  const input = parsed.data as never;
  try {
    if (a.area) requireAccess(ctx, a.area, a.need ?? (a.effect === 'read' ? 'some' : 'change'));
    // An area read only, by scope: 'own' looks the same for reading and writing, so writes are checked here.
    if (ctx.agent && a.effect !== 'read' && a.area && !ctx.agent.scopes.includes(`${a.area}:write`))
      throw forbidden('This client may only read that.');
    const prepared = await a.prepare?.(ctx, input);
    return await withScope(memberScope(ctx), async () => {
      // Checked and done with nobody changing it, or adding to it, in between.
      if (ctx.approved) await holdNamed(input, ctx.approved.goes?.gone, a.effect === 'delete');
      const ask = await approver(ctx, a, input);
      if (ask && !ctx.approved) {
        await assertNamed(input);
        return requestApproval(ctx, name, a, input, ask);
      }
      // Roles and items change while a request waits, and with them who may say yes: the agent's person always may, where
      // nobody has to.
      if (ctx.approved && !(ask?.audience === 'adults' ? ctx.approved.adult : ctx.approved.memberId === ctx.memberId))
        throw conflict('Someone else has to approve this now. Have the agent ask again.');
      if (ask && !sameAsk(ask, ctx.approved!))
        throw conflict('This would do something else by now than it said. Have the agent ask again.');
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
  if (code === '40P01')
    return new AppError(409, 'CHANGED_AT_ONCE', 'Someone changed this at the same time. Try again.');
  if (code === '23P01') return new AppError(409, 'CONFLICT', 'That overlaps one already there.');
  if (code === '23514' || code === '22007' || code === '22008')
    return invalid("Some of those values aren't allowed together.");
  return error;
}

/** Whether what was approved is what would be done now. A call that gives no reason does only what it was sent. */
const sameAsk = (ask: Ask, was: { reason: string; goes?: Goes }): boolean =>
  !ask.why ||
  (ask.why === was.reason &&
    JSON.stringify([ask.gone, ask.same]) === JSON.stringify([was.goes?.gone ?? [], was.goes?.same ?? '']));
/** Whether any text in this, the names of its fields included, has what the database can't keep. */
const cantKeep = (v: unknown): boolean =>
  typeof v === 'string'
    ? v.includes('\0') || !v.isWellFormed()
    : v !== null && typeof v === 'object' && Object.entries(v).flat().some(cantKeep);
/** What an approval's input is sealed to: its own request. */
const approvalContext = (activityId: string): string => `approvals.input:${activityId}`;
/** What an agent asked for, opened. */
export const openRequest = (sealed: string, activityId: string): Record<string, unknown> =>
  JSON.parse(openSealed(sealed, approvalContext(activityId)).toString('utf8')) as Record<string, unknown>;
const goneContext = (activityId: string): string => `approvals.gone:${activityId}`;
export const openGoes = (sealed: string | null, activityId: string): Goes =>
  sealed ? (JSON.parse(openSealed(sealed, goneContext(activityId)).toString('utf8')) as Goes) : { gone: [], same: '' };
/** How many of an agent's requests can wait at once, and how many it makes in an hour: more would bury the one that matters. */
const MOST_WAITING = 20,
  MOST_AN_HOUR = 60;
const timeLeft = (until: Date): string => {
  const minutes = Math.max(1, Math.round((until.getTime() - Date.now()) / 60_000));
  return minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`;
};
async function requestApproval(
  ctx: Ctx,
  name: string,
  a: Action,
  input: Record<string, unknown>,
  { audience, why, gone, same }: Ask,
): Promise<PendingApproval> {
  const waiting = (id: string, until: Date): PendingApproval => ({
    status: 'pending_approval',
    approvalId: id,
    message: `${audience === 'person' ? ctx.memberName : 'An adult'} has to approve this within ${timeLeft(until)}: in Loosely Planned, open Notifications (the bell at the top) and look under “Waiting for you”. Nothing has changed yet. Don't send it again.`,
  });
  // One at a time, so that calls sent together are counted together. A person has one agent, on however many clients.
  await sql`select pg_advisory_xact_lock(hashtext('lp-approvals'), hashtext(${ctx.memberId}))`.execute(db());
  const sent = JSON.stringify(input),
    outline = JSON.stringify(input, (k, v: unknown) => (k.endsWith('Base64') && typeof v === 'string' ? v.length : v)),
    sameAs = hashToken(JSON.stringify([ctx.memberId, ctx.agent!.clientId, name, audience, why, gone, same, sent])),
    anHourAgo = new Date(Date.now() - 3_600_000);
  const asked = await db()
      .selectFrom('approvals')
      .select(['id', 'sameAs', 'createdAt', 'expiresAt'])
      .select(sql<boolean>`status = 'pending' and expires_at > now()`.as('pending'))
      .where('forMemberId', '=', ctx.memberId)
      .where((eb) => eb.or([eb('status', '=', 'pending'), eb('createdAt', '>', anHourAgo)]))
      .execute(),
    pending = asked.filter((p) => p.pending),
    again = pending.find((p) => p.sameAs === sameAs);
  if (again) return waiting(again.id, again.expiresAt);
  const tooMany = (why: string) =>
    new AppError(429, 'TOO_MANY_REQUESTS', `${why} Nothing has changed. Try again later.`);
  if (pending.length >= MOST_WAITING) throw tooMany(`${pending.length} requests are waiting for an answer already.`);
  if (asked.filter((p) => p.createdAt > anHourAgo).length >= MOST_AN_HOUR)
    throw tooMany('This agent has asked for too much in the last hour.');
  const activityId = await logActivity(ctx, name, a, input, 'pending'),
    expiresAt = new Date(Date.now() + 86_400_000);
  const { id } = await db()
    .insertInto('approvals')
    .values({
      agentActivityId: activityId,
      forMemberId: ctx.memberId,
      audience,
      operation: name,
      inputSealed: seal(sent, approvalContext(activityId)),
      outlineSealed: outline === sent ? null : seal(outline, approvalContext(activityId)),
      goneSealed:
        gone.length || same ? seal(JSON.stringify({ gone, same } satisfies Goes), goneContext(activityId)) : null,
      sameAs,
      does: a.summary,
      reason: why,
      expiresAt,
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
  return waiting(id, expiresAt);
}

// ── Inputs most actions share ────────────────────────────────────────────────────────
/** In lower case, as the database writes one: what is sent is compared with what was read. */
export const id = z.uuid().toLowerCase();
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

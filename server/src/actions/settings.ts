import { randomUUID } from 'node:crypto';
import {
  ACCESS_LEVELS,
  AREAS,
  AREA_NAMES,
  MENU,
  PRIORITIES,
  ROLES,
  type Area,
  type HouseholdSettings,
} from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, asksPerson, asksToShare, byId, drops, given, id, name, page, timeZone } from '../core/action.ts';
import {
  SCOPE_AREAS,
  isAdult,
  requireAgentAllowed,
  requireAccess,
  requireWriteScope,
  type Ctx,
} from '../core/context.ts';
import { hashToken, newToken, seal } from '../core/crypto.ts';
import { conflict, forbidden, invalid, notFound, reauthRequired } from '../core/errors.ts';
import { endAccess, endDevices, loadCtx, recentlyReauthenticated, stillSignedIn } from '../auth/service.ts';
import { mcpUrl } from '../core/config.ts';
import { SCOPES } from '../mcp/oauth.ts';
import { db, elevate, knowsZone } from '../db/db.ts';
import { assertNoRoutines } from '../services/autos.ts';
import { lockRoutineCategories } from '../services/planning.ts';
import { notify } from '../services/notify.ts';
import { describeRequests, expireRequests } from '../services/requests.ts';
import { hashEndpoint } from '../services/push.ts';
import { ensureFolder } from '../services/folders.ts';
import { audit } from '../services/audit.ts';
import { rankAfter } from '../services/rank.ts';

const mayEditCategories = (ctx: Ctx, creating = false): void => {
  requireAccess(ctx, 'tasks', 'change');
  requireWriteScope(ctx, 'tasks');
  const { categoryEditors, agentsMayCreateCategories } = ctx.settings;
  if (!(
    ctx.role === 'owner' ||
    (categoryEditors !== 'owner' && ctx.role === 'adult') ||
    (categoryEditors === 'teens' && ctx.role === 'teen')
  ))
    throw forbidden('Your household keeps task categories to fewer people.');
  if (ctx.agent && creating && !agentsMayCreateCategories)
    throw forbidden('This household doesn’t let agents add task categories.');
};
const getCategory = async (cid: string) =>
  (await db()
    .selectFrom('taskCategories')
    .select(['id', 'visibility', 'createdBy'])
    .where('id', '=', cid)
    .where('deletedAt', 'is', null)
    .executeTakeFirst()) ??
  (() => {
    throw notFound('category');
  })();
const categoryFields = {
  name: name(40),
  icon: z.string().regex(/^[a-z0-9-]{1,40}$/),
  defaultPriority: z.enum(PRIORITIES),
  visibility: z
    .enum(['everyone', 'owner'])
    .describe("'owner' hides its tasks from everyone but who made them and who does them."),
};
const getAgentFor = async (ctx: Ctx, memberId: string, turnsOff = false) => {
  if (memberId !== ctx.memberId && ctx.access.settings !== 'all') throw forbidden();
  const m = await db()
    .selectFrom('members')
    .select(['id', 'role'])
    .where('id', '=', memberId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!m) throw notFound('person');
  // One they had before they were a kid can still be turned off.
  if (m.role === 'kid' && !turnsOff) throw invalid('Kids can’t have an agent.');
  return m;
};

const tokenScopes = z
  .array(z.enum(SCOPES as [string, ...string[]]))
  .min(1, 'Choose at least one thing this client may reach.')
  .max(SCOPES.length);
/** How far a set of scopes reaches into one area: 0 not at all, 1 to read, 2 to change. */
const reach = (scopes: readonly string[], area: string): number =>
  scopes.includes(`${area}:write`) ? 2 : scopes.includes(`${area}:read`) ? 1 : 0;
/** Areas a person may hand their agent: one they can't see, or change, is refused rather than quietly dropped. */
function grantable(ctx: Ctx, asked: readonly string[]): string[] {
  for (const s of asked) {
    const [area, verb] = s.split(':') as [(typeof SCOPE_AREAS)[number], string];
    if (ctx.access[area] === 'none' || (verb === 'write' && ctx.access[area] === 'view'))
      throw invalid(
        `Your role can’t ${verb === 'write' ? 'change' : 'see'} ${area.replaceAll('_', ' ')}, so your agent can’t either.`,
      );
  }
  return [...new Set(asked)];
}

/** The browsers' own push services. The server sends to these only, never to an address someone makes up. */
const PUSH_HOSTS =
  /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;
/** Forget who may work with this person's health, and whose they may. */
const endHealthAccess = (memberId: string) =>
  elevate('system', () =>
    db()
      .deleteFrom('memberHealthAccess')
      .where((eb) => eb.or([eb('memberId', '=', memberId), eb('givenTo', '=', memberId)]))
      .execute(),
  );

/** The requests this person can answer: their own agent's, and for an adult those put to the adults. */
const waitingFor = (ctx: Ctx) =>
  db()
    .selectFrom('approvals as p')
    .where('p.status', '=', 'pending')
    .where('p.expiresAt', '>', new Date())
    .where((eb) =>
      isAdult(ctx)
        ? eb.or([eb('p.audience', '=', 'adults'), eb('p.forMemberId', '=', ctx.memberId)])
        : eb('p.audience', '=', 'person'),
    );
export const settings = {
  'categories.list': action({
    summary: 'List task categories in order',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject({}),
    run: async (ctx) => {
      if (ctx.agent && ctx.access.tasks === 'none' && ctx.access.projects === 'none') throw forbidden();
      return (
        await db()
          .selectFrom('taskCategories as c')
          .select([
            'c.id',
            'c.name',
            'c.icon',
            'c.defaultPriority',
            'c.visibility',
            (eb) =>
              eb
                .selectFrom('tasks as t')
                .select((e) => e.fn.countAll<number>().as('n'))
                .whereRef('t.categoryId', '=', 'c.id')
                .where('t.deletedAt', 'is', null)
                .where('t.completedAt', 'is', null)
                .as('openTasks'),
          ])
          .where('c.deletedAt', 'is', null)
          .orderBy('c.rank')
          .execute()
      ).map((c) => ({ ...c, openTasks: Number(c.openTasks) }));
    },
  }),
  'categories.create': action({
    summary: 'Add a task category',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject(categoryFields).partial().required({ name: true }),
    run: async (ctx, i) => {
      mayEditCategories(ctx, true);
      await sql`select pg_advisory_xact_lock(hashtext('lp-category-rank'))`.execute(db());
      const last = await db()
        .selectFrom('taskCategories')
        .select((eb) => eb.fn.max('rank').as('r'))
        .executeTakeFirst();
      return db()
        .insertInto('taskCategories')
        .values({ ...given(i), name: i.name, rank: generateKeyBetween(last?.r ?? null, null) })
        .returning('id')
        .executeTakeFirstOrThrow();
    },
  }),
  'categories.update': action({
    summary: 'Change a task category',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, ...z.strictObject(categoryFields).partial().shape }),
    // Opening a hidden category shows everyone what is in it.
    consent: async (ctx, i) => {
      if (!i.visibility || (await getCategory(i.id)).visibility === i.visibility) return null;
      if (i.visibility === 'owner')
        return drops('Hides this category, with the tasks in it and their work items, from everyone else.');
      return asksToShare(ctx)
        ? asksPerson(
            'Shows everyone this category, with the tasks in it and their work items. They are hidden now.',
            // Of whoever they are: only that they are the same tasks is kept.
            (
              await elevate('system', () =>
                db()
                  .selectFrom('tasks')
                  .select('id')
                  .where('categoryId', '=', i.id)
                  .where('deletedAt', 'is', null)
                  .execute(),
              )
            ).map((t) => t.id),
          )
        : null;
    },
    run: async (ctx, { id: cid, ...i }) => {
      mayEditCategories(ctx);
      if (i.visibility === 'owner') await lockRoutineCategories();
      const c = await getCategory(cid),
        set = given(i);
      if (i.visibility && i.visibility !== c.visibility && c.createdBy !== ctx.memberId) {
        const maker =
          c.createdBy &&
          (await db()
            .selectFrom('members')
            .select('id')
            .where('id', '=', c.createdBy)
            .where('deletedAt', 'is', null)
            .executeTakeFirst());
        if (maker || ctx.role !== 'owner')
          throw forbidden('Only the person who added this category can change who sees its tasks.');
      }
      if (i.visibility === 'owner' && c.visibility !== 'owner') await assertNoRoutines(cid);
      if (Object.keys(set).length) await db().updateTable('taskCategories').set(set).where('id', '=', cid).execute();
    },
  }),
  'categories.rank': action({
    summary: 'Move a category to just after another, or first',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ id, after: id.nullable() }),
    run: async (ctx, i) => {
      mayEditCategories(ctx);
      await getCategory(i.id);
      await sql`select pg_advisory_xact_lock(hashtext('lp-category-rank'))`.execute(db());
      const all = await db()
        .selectFrom('taskCategories')
        .select(['id', 'rank'])
        .where('deletedAt', 'is', null)
        .orderBy('rank')
        .execute();
      await db()
        .updateTable('taskCategories')
        .set({ rank: rankAfter(all, i.id, i.after) })
        .where('id', '=', i.id)
        .execute();
    },
  }),
  'categories.delete': action({
    summary: 'Delete a category and move its tasks to another',
    area: null,
    effect: 'delete',
    mcp: 'open',
    input: z.strictObject({ id, moveTo: id }),
    consent: async (_ctx, i) =>
      (await getCategory(i.moveTo)).visibility === 'owner'
        ? drops(
            'Hides the tasks in it, with their work items, from everyone else: the category they move to is hidden.',
          )
        : null,
    run: async (ctx, i) => {
      mayEditCategories(ctx);
      await lockRoutineCategories();
      const to = await db()
        .selectFrom('taskCategories')
        .select('visibility')
        .where('id', '=', i.moveTo)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (i.id === i.moveTo || !to) throw invalid('Choose another category for its tasks.');
      if (to.visibility === 'owner') await assertNoRoutines(i.id);
      const { visibility } =
        (await db().selectFrom('taskCategories').select('visibility').where('id', '=', i.id).executeTakeFirst()) ??
        (() => {
          throw notFound('category');
        })();
      if (visibility === 'owner')
        throw conflict('Show this category to everyone first: some of its tasks may be hidden from you.');
      await db().updateTable('tasks').set({ categoryId: i.moveTo }).where('categoryId', '=', i.id).execute();
      await db().updateTable('projects').set({ categoryId: i.moveTo }).where('categoryId', '=', i.id).execute();
      await db().updateTable('taskCategories').set({ deletedAt: new Date() }).where('id', '=', i.id).execute();
    },
  }),
  'notifications.list': action({
    summary: 'Your notifications, newest first',
    area: null,
    effect: 'read',
    mcp: 'open',
    input: z.strictObject(page),
    run: async (ctx, i) => ({
      /** How many requests of agents wait for this person. What they ask is in approvals.list, which opens each one. */
      ...(ctx.agent
        ? {}
        : {
            waiting: Number(
              (
                await waitingFor(ctx)
                  .select((eb) => eb.fn.countAll<number>().as('n'))
                  .executeTakeFirstOrThrow()
              ).n,
            ),
          }),
      unread: Number(
        (
          await db()
            .selectFrom('notifications')
            .select((eb) => eb.fn.countAll<number>().as('n'))
            .where('readAt', 'is', null)
            .executeTakeFirstOrThrow()
        ).n,
      ),
      notifications: await db()
        .selectFrom('notifications')
        .select(['id', 'kind', 'title', 'body', 'link', 'readAt', 'createdAt'])
        .orderBy('createdAt', 'desc')
        .limit(i.limit)
        .offset(i.offset)
        .execute(),
    }),
  }),
  'notifications.mark_read': action({
    summary: 'Mark your notifications read',
    area: null,
    effect: 'write',
    mcp: 'open',
    input: z.strictObject({ ids: z.array(id).max(200).optional().describe('Leave out for all of them.') }),
    ownOnly: () => true,
    run: async (ctx, i) => {
      requireWriteScope(ctx, ...SCOPE_AREAS);
      await db()
        .updateTable('notifications')
        .set({ readAt: new Date() })
        .where('readAt', 'is', null)
        .$if(!!i.ids?.length, (q) => q.where('id', 'in', i.ids!))
        .execute();
    },
  }),
  'notifications.subscribe': action({
    summary: 'Get notifications on this device',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({
      subscription: z.strictObject({
        endpoint: z
          .url({ protocol: /^https$/, hostname: PUSH_HOSTS })
          .max(2000)
          .refine((u) => !URL.parse(u)?.port),
        expirationTime: z.number().nullable().optional(),
        keys: z.strictObject({ p256dh: z.string().max(200), auth: z.string().max(100) }),
      }),
    }),
    run: async (ctx, i) => {
      const endpointHash = hashEndpoint(i.subscription.endpoint),
        sid = randomUUID();
      // Ending this sign-in at the same time waits, and then finds the row to take with it.
      await elevate('auth', () => stillSignedIn(ctx));
      // One person per device: whoever turned it on last. The earlier row may be someone else's.
      await elevate('system', () =>
        db().deleteFrom('pushSubscriptions').where('endpointHash', '=', endpointHash).execute(),
      );
      await db()
        .insertInto('pushSubscriptions')
        .values({
          id: sid,
          sessionId: ctx.session!.id,
          endpointHash,
          subscriptionSealed: seal(JSON.stringify(i.subscription), `push_subscriptions:${sid}`),
        })
        .execute();
      // Far more than anyone has, so only a runaway page meets it: the oldest go.
      await db()
        .deleteFrom('pushSubscriptions')
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('pushSubscriptions')
            .select('id')
            .where('memberId', '=', ctx.memberId)
            .orderBy('createdAt', 'desc')
            .offset(20),
        )
        .execute();
    },
  }),
  'notifications.subscribed': action({
    summary: 'Whether this device gets your notifications, for as long as you are signed in here',
    area: null,
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject({ endpoint: z.string().max(2000) }),
    // One from an earlier sign-in here would end with that one, so the app makes it again.
    run: async (ctx, i) => ({
      on: !!(await db()
        .selectFrom('pushSubscriptions')
        .select('id')
        .where('endpointHash', '=', hashEndpoint(i.endpoint))
        .where('sessionId', '=', ctx.session?.id ?? null)
        .executeTakeFirst()),
    }),
  }),
  'notifications.unsubscribe': action({
    summary: 'Stop notifications on this device',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({ endpoint: z.string().max(2000) }),
    run: async (_ctx, i) => {
      await db().deleteFrom('pushSubscriptions').where('endpointHash', '=', hashEndpoint(i.endpoint)).execute();
    },
  }),
  'account.set_theme': action({
    summary: 'Choose light, dark or match the device',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({ theme: z.enum(['light', 'dark', 'system']) }),
    run: async (ctx, i) => {
      await db().updateTable('members').set({ theme: i.theme }).where('id', '=', ctx.memberId).execute();
    },
  }),
  'account.set_menu_order': action({
    summary: 'Put the menu in your own order, or back in the usual one with none',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({
      order: z
        .array(z.enum(MENU))
        .max(MENU.length)
        .refine((o) => new Set(o).size === o.length, 'Name each page once.'),
    }),
    run: async (ctx, i) => {
      await db().updateTable('members').set({ menuOrder: i.order }).where('id', '=', ctx.memberId).execute();
    },
  }),

  // MCP-P4: roles, agent rules and clients belong to people, in the app.
  'settings.get': action({
    summary: 'Household settings, the access matrix and agents',
    area: null,
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject({}),
    run: async (ctx) => {
      const household = await db().selectFrom('households').select(['name', 'timeZone']).executeTakeFirstOrThrow();
      const rows = await db().selectFrom('roleAccess').select(['role', 'area', 'level']).execute();
      const members = await db()
        .selectFrom('members as m')
        .leftJoin('agents as a', 'a.memberId', 'm.id')
        .select([
          'm.id',
          'm.name',
          'm.role',
          'm.tint',
          'a.id as agentId',
          'a.name as agentName',
          'a.enabled as agentEnabled',
        ])
        .where('m.deletedAt', 'is', null)
        .orderBy('m.role')
        .orderBy('m.createdAt')
        .execute();
      return {
        ...household,
        rules: ctx.settings,
        mayEdit: ctx.access.settings === 'all',
        members,
        matrix: AREA_NAMES.map((area) => ({
          area,
          label: AREAS[area].label,
          levels: [...AREAS[area].levels],
          byRole: Object.fromEntries(
            ROLES.map((r) => [r, rows.find((x) => x.role === r && x.area === area)?.level ?? 'none']),
          ) as Record<(typeof ROLES)[number], (typeof ACCESS_LEVELS)[number]>,
        })),
      };
    },
  }),
  'settings.update': action({
    summary: 'Change the household’s name, time zone and agent rules',
    area: 'settings',
    need: 'all',
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({
      name: name(100).optional(),
      timeZone: timeZone.optional(),
      rules: z
        .strictObject({
          agentsAskBeforeDelete: z.boolean(),
          agentsAskBeforeSharing: z.boolean(),
          agentsMayCreateCategories: z.boolean(),
          categoryEditors: z.enum(['owner', 'adults', 'teens']),
        } satisfies Record<keyof HouseholdSettings, z.ZodType>)
        .partial()
        .optional(),
    }),
    run: async (ctx, { rules, ...i }) => {
      if (i.timeZone && !(await knowsZone(i.timeZone))) throw invalid('Choose a time zone.');
      await db()
        .updateTable('households')
        .set({ ...given(i), settings: JSON.stringify({ ...ctx.settings, ...given(rules ?? {}) }) })
        .where('id', '=', ctx.householdId)
        .execute();
      await audit('settings.changed', ctx, { changed: [...Object.keys(i), ...Object.keys(rules ?? {})] });
    },
  }),
  'settings.set_access': action({
    summary: 'Change what a role can reach',
    area: 'settings',
    need: 'all',
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({
      role: z.enum(['adult', 'teen', 'kid']),
      area: z.enum(AREA_NAMES as [Area, ...Area[]]),
      level: z.enum(ACCESS_LEVELS),
    }),
    run: async (ctx, i) => {
      if (
        !(AREAS[i.area].levels as readonly string[]).includes(i.level) ||
        (i.area === 'settings' && i.level !== 'none') ||
        (i.area === 'agent' && i.role === 'kid' && i.level !== 'none')
      )
        throw invalid('That role can’t have that access.');
      await db()
        .updateTable('roleAccess')
        .set({ level: i.level })
        .where('role', '=', i.role)
        .where('area', '=', i.area)
        .execute();
      await audit('access.changed', ctx, i);
    },
  }),
  'members.create': action({
    summary: 'Add someone to the household',
    area: 'settings',
    need: 'all',
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({
      name: name(60),
      role: z.enum(['adult', 'teen', 'kid']),
      tint: z.number().int().min(0).max(4).optional(),
    }),
    run: async (ctx, i) => {
      const m = await db()
        .insertInto('members')
        .values({ name: i.name, role: i.role, tint: i.tint ?? 0, createdBy: ctx.memberId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await ensureFolder({ type: 'health', id: m.id });
      await audit('member.added', ctx, { memberId: m.id, role: i.role });
      return m;
    },
  }),
  'members.set_role': action({
    summary: 'Change someone’s role',
    area: 'settings',
    need: 'all',
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({ id, role: z.enum(['adult', 'teen', 'kid']) }),
    run: async (ctx, i) => {
      const was = await db()
        .selectFrom('members')
        .select('role')
        .where('id', '=', i.id)
        .where('role', '!=', 'owner')
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (!was) throw invalid('The Owner’s role can’t change.');
      await db().updateTable('members').set({ role: i.role }).where('id', '=', i.id).execute();
      // Whose choice it is follows the role: what an adult chose for a Teen doesn't go on once they are an Adult.
      if (was.role !== i.role) await endHealthAccess(i.id);
      // Kids use a PIN on a device an adult approved, everyone else a password or passkey: neither carries over.
      const ends = (was.role === 'kid') !== (i.role === 'kid');
      if (ends || i.role !== 'adult')
        await elevate('auth', async () => {
          if (ends) await endAccess(i.id, false);
          if (i.role !== 'adult') await endDevices('approvedBy', i.id);
        });
      if (ends)
        await elevate('system', () =>
          notify([i.id], {
            kind: 'system',
            title: `${ctx.memberName} changed your role`,
            body: 'It ended the way you signed in before, and signed you out everywhere. If you didn’t expect it, talk to them.',
            link: '/settings/account',
          }),
        );
      await audit('member.role_changed', ctx, i);
    },
  }),
  'members.set_health_access': action({
    summary: 'Choose whether someone may work with a person’s health, themselves and through their agent',
    area: 'health',
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({ id, givenTo: id.describe('Who may work with it'), allowed: z.boolean() }),
    run: async (ctx, { id: memberId, givenTo, allowed }) => {
      // Locked, so a change of role or a removal at the same moment waits, and then ends what this gives.
      const people = await elevate('system', () =>
        db()
          .selectFrom('members')
          .select(['id', 'role'])
          .where('id', 'in', [memberId, givenTo])
          .where('householdId', '=', ctx.householdId)
          .where('deletedAt', 'is', null)
          .orderBy('id')
          .forShare()
          .execute(),
      );
      const whose = people.find((m) => m.id === memberId),
        to = people.find((m) => m.id === givenTo);
      if (!whose || !to) throw notFound('person');
      if (memberId !== ctx.memberId) {
        if (!isAdult(ctx) || whose.role === 'owner' || whose.role === 'adult')
          throw forbidden('Each person chooses this for themselves, and an adult for a Teen or a Kid.');
        if (ctx.access.health !== 'all' || ctx.access.family !== 'all') throw forbidden();
      }
      if (memberId === givenTo) throw invalid('That is their own health already.');
      if (allowed && to.role === 'kid') throw invalid('A Kid has no health access.');
      if (allowed)
        await db()
          .insertInto('memberHealthAccess')
          .values({ memberId, givenTo })
          .onConflict((oc) => oc.columns(['householdId', 'memberId', 'givenTo']).doNothing())
          .execute();
      else
        await db()
          .deleteFrom('memberHealthAccess')
          .where('memberId', '=', memberId)
          .where('givenTo', '=', givenTo)
          .execute();
      await audit('member.health_access_changed', ctx, { memberId, givenTo, allowed });
    },
  }),
  'members.remove': action({
    summary: 'Remove someone from the household. Their sign-ins and agent stop at once',
    area: 'settings',
    need: 'all',
    effect: 'delete',
    mcp: 'app_only',
    reauth: true,
    input: byId,
    run: async (ctx, i) => {
      if (
        !(await db()
          .updateTable('members')
          .set({ deletedAt: new Date() })
          .where('id', '=', i.id)
          .where('role', '!=', 'owner')
          .returning('id')
          .executeTakeFirst())
      )
        throw invalid('The Owner can’t be removed.');
      await elevate('auth', async () => {
        await endAccess(i.id, true);
        await endDevices('approvedBy', i.id);
      });
      await endHealthAccess(i.id);
      await audit('member.removed', ctx, { memberId: i.id });
    },
  }),
  'agents.save': action({
    summary: 'Name a person’s agent, or turn it off',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({ memberId: id, name: name(40), enabled: z.boolean().default(true) }),
    run: async (ctx, i) => {
      const theirs = await elevate('auth', async () => {
        await stillSignedIn(ctx);
        return loadCtx(i.memberId);
      });
      await getAgentFor(ctx, i.memberId, !i.enabled);
      if (i.enabled && theirs) requireAgentAllowed(theirs, i.memberId === ctx.memberId ? 'Your' : 'Their');
      await db()
        .insertInto('agents')
        .values(i)
        .onConflict((oc) => oc.column('memberId').doUpdateSet({ name: i.name, enabled: i.enabled }))
        .execute();
      if (!i.enabled) await elevate('system', expireRequests);
      await audit('agent.saved', ctx, { memberId: i.memberId, enabled: i.enabled });
    },
  }),
  'agents.clients': action({
    summary: 'The clients connected to agents',
    area: null,
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject({}),
    run: () =>
      db()
        .selectFrom('mcpClients as c')
        .innerJoin('agents as a', 'a.id', 'c.agentId')
        .innerJoin('members as m', 'm.id', 'a.memberId')
        .select([
          'c.id',
          'c.clientName',
          'c.kind',
          'c.scopes',
          'c.createdAt',
          'c.lastUsedAt',
          'c.expiresAt',
          'a.name as agentName',
          'm.name as memberName',
          'm.id as memberId',
        ])
        .where('c.revokedAt', 'is', null)
        .where((eb) => eb.or([eb('c.expiresAt', 'is', null), eb('c.expiresAt', '>', new Date())]))
        .orderBy('c.createdAt')
        .execute(),
  }),
  'agents.disconnect': action({
    summary: 'Disconnect one client',
    area: null,
    effect: 'delete',
    mcp: 'app_only',
    input: byId,
    run: async (ctx, i) => {
      if (
        !(await db()
          .updateTable('mcpClients')
          .set({ revokedAt: new Date() })
          .where('id', '=', i.id)
          .where('revokedAt', 'is', null)
          .returning('id')
          .executeTakeFirst())
      )
        throw notFound('connection');
      // What it asked for can't be done any more, so nobody is left with it to answer.
      await elevate('system', expireRequests);
      await audit('client.disconnected', ctx, { clientId: i.id });
    },
  }),
  'agents.create_token': action({
    summary: 'Make a token for an MCP client that can’t sign in with OAuth. It is shown once',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({
      clientName: name(60),
      agentName: name(40),
      scopes: tokenScopes,
      days: z.union([z.literal(30), z.literal(90), z.literal(365)]),
    }),
    run: async (ctx, i) => {
      const now = await elevate('auth', () => stillSignedIn(ctx));
      requireAgentAllowed(now);
      const scopes = grantable(now, i.scopes);
      // Upserted as the person, so the policy that lets them name only their own agent decides.
      const agent = await db()
        .insertInto('agents')
        .values({ memberId: ctx.memberId, name: i.agentName })
        .onConflict((oc) => oc.column('memberId').doUpdateSet({ name: i.agentName }))
        .returning(['id', 'enabled'])
        .executeTakeFirstOrThrow();
      if (!agent.enabled) throw conflict('Your agent is turned off. Turn it on in Roles and agents first.');
      const token = newToken('lppat'),
        expiresAt = new Date(Date.now() + i.days * 86_400_000);
      // Connections and tokens are credential tables: only the auth scope writes them.
      const id = await elevate('auth', async () => {
        const c = await db()
          .insertInto('mcpClients')
          .values({
            householdId: ctx.householdId,
            agentId: agent.id,
            kind: 'token',
            clientName: i.clientName,
            scopes,
            expiresAt,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await db()
          .insertInto('oauthTokens')
          .values({ mcpClientId: c.id, kind: 'personal', tokenHash: hashToken(token), resource: mcpUrl(), expiresAt })
          .execute();
        return c.id;
      });
      await audit('client.token_created', ctx, { clientId: id, scopes, days: i.days });
      return { id, token, expiresAt };
    },
  }),
  'agents.set_client_access': action({
    summary: 'Change what one connected client may reach',
    area: null,
    effect: 'write',
    mcp: 'app_only',
    input: z.strictObject({ id, scopes: tokenScopes }),
    run: async (ctx, i) => {
      const now = await elevate('auth', () => stillSignedIn(ctx));
      // The policy lets only the client's own person, or whoever runs settings, see and change it.
      const c = await db()
        .selectFrom('mcpClients as c')
        .innerJoin('agents as a', 'a.id', 'c.agentId')
        .select(['c.scopes', 'a.memberId'])
        .where('c.id', '=', i.id)
        .where('c.revokedAt', 'is', null)
        .where((eb) => eb.or([eb('c.expiresAt', 'is', null), eb('c.expiresAt', '>', new Date())]))
        // Held until the write, so two changes at once can't judge "more or less" against a value already gone.
        .forUpdate('c')
        .executeTakeFirst();
      if (!c) throw notFound('connection');
      const scopes = [...new Set(i.scopes)],
        widens = SCOPE_AREAS.some((a) => reach(scopes, a) > reach(c.scopes, a));
      if (widens) {
        // Only the person gives their agent more, and only having just proved it is them. Less applies at once.
        if (c.memberId !== ctx.memberId) throw forbidden('Only the agent’s own person can give it more.');
        if (!recentlyReauthenticated(ctx)) throw reauthRequired();
        grantable(now, scopes);
      }
      await db().updateTable('mcpClients').set({ scopes }).where('id', '=', i.id).execute();
      await audit('client.access_changed', ctx, { clientId: i.id, scopes, widened: widens });
      return { id: i.id, scopes };
    },
  }),
  'agents.activity': action({
    summary: 'What agents have done in the last 90 days',
    area: null,
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject({ memberId: id.optional(), ...page }),
    run: (_ctx, i) =>
      db()
        .selectFrom('agentActivity as x')
        .innerJoin('agents as a', 'a.id', 'x.agentId')
        .innerJoin('members as m', 'm.id', 'x.memberId')
        .leftJoin('mcpClients as c', 'c.id', 'x.clientId')
        .select([
          'x.id',
          'x.createdAt',
          'x.action',
          'x.summary',
          'x.outcome',
          'a.name as agentName',
          'm.name as memberName',
          'c.clientName',
        ])
        .$if(!!i.memberId, (q) => q.where('x.memberId', '=', i.memberId!))
        .orderBy('x.createdAt', 'desc')
        .limit(i.limit)
        .offset(i.offset)
        .execute(),
  }),
  'approvals.list': action({
    summary: 'What agents are waiting on you for',
    area: null,
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject({}),
    run: async (ctx) => {
      const asked = await waitingFor(ctx)
        .innerJoin('members as m', 'm.id', 'p.forMemberId')
        .leftJoin('agents as a', 'a.memberId', 'm.id')
        .select([
          'p.id',
          'p.operation',
          'p.does',
          'p.reason',
          'p.goneSealed',
          'p.agentActivityId',
          'p.createdAt',
          'p.expiresAt',
          'm.name as memberName',
          'a.name as agentName',
        ])
        .select((eb) => eb.fn.coalesce('p.outlineSealed', 'p.inputSealed').as('sealed'))
        .orderBy('p.createdAt')
        .execute();
      const details = await describeRequests(asked);
      return asked.map(({ sealed: _s, goneSealed: _g, agentActivityId: _a, ...p }, n) => ({
        ...p,
        details: details[n]!,
      }));
    },
  }),
  'audit.list': action({
    summary: 'The security log',
    area: 'settings',
    need: 'all',
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject(page),
    run: (_ctx, i) =>
      db()
        .selectFrom('auditLog as l')
        .leftJoin('members as m', 'm.id', 'l.memberId')
        .select(['l.id', 'l.event', 'l.detail', 'l.createdAt', 'm.name as memberName'])
        .orderBy('l.createdAt', 'desc')
        .limit(i.limit)
        .offset(i.offset)
        .execute(),
  }),
};

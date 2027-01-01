import { randomUUID } from 'node:crypto';
import { MENU, PRIORITIES, type HouseholdSettings } from '@lp/shared';
import { generateKeyBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { z } from 'zod';
import { action, byId, given, id, name, page, timeZone } from '../core/action.ts';
import { SCOPE_AREAS, requireAccess, requireWriteScope, type Ctx } from '../core/context.ts';
import { hashToken, newToken, seal } from '../core/crypto.ts';
import { conflict, forbidden, invalid, notFound, reauthRequired } from '../core/errors.ts';
import { endAccess, recentlyReauthenticated, stillSignedIn } from '../auth/service.ts';
import { mcpUrl } from '../core/config.ts';
import { SCOPES } from '../mcp/oauth.ts';
import { db, elevate, knowsZone } from '../db/db.ts';
import { describeRequests, expireRequests } from '../services/requests.ts';
import { hashEndpoint } from '../services/push.ts';
import { ensureFolder } from '../services/folders.ts';
import { audit } from '../services/audit.ts';
import { rankAfter } from '../services/rank.ts';

const mayEditCategories = (ctx: Ctx, creating = false): void => {
  requireAccess(ctx, 'tasks', 'change');
  requireWriteScope(ctx, 'tasks');
  if (ctx.agent && creating && !ctx.settings.agentsMayCreateCategories)
    throw forbidden('This household doesn’t let agents add task categories.');
};
const getCategory = async (cid: string) =>
  (await db()
    .selectFrom('taskCategories')
    .select('id')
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
};
/** Each person names their own agent, and the Owner anyone's. */
const assertAgentOf = async (ctx: Ctx, memberId: string): Promise<void> => {
  if (memberId !== ctx.memberId) requireAccess(ctx, 'settings', 'change');
  const m = await db()
    .selectFrom('members')
    .select('id')
    .where('id', '=', memberId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!m) throw notFound('person');
};

const tokenScopes = z
  .array(z.enum(SCOPES as [string, ...string[]]))
  .min(1, 'Choose at least one thing this client may reach.')
  .max(SCOPES.length);
/** How far a set of scopes reaches into one area: 0 not at all, 1 to read, 2 to change. */
const reach = (scopes: readonly string[], area: string): number =>
  scopes.includes(`${area}:write`) ? 2 : scopes.includes(`${area}:read`) ? 1 : 0;
/** The browsers' own push services. The server sends to these only, never to an address someone makes up. */
const PUSH_HOSTS =
  /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;
/** The requests this person can answer: their own agent's, as the policy says. */
const waitingFor = () =>
  db().selectFrom('approvals as p').where('p.status', '=', 'pending').where('p.expiresAt', '>', new Date());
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
    run: async (ctx, { id: cid, ...i }) => {
      mayEditCategories(ctx);
      await getCategory(cid);
      const set = given(i);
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
    run: async (ctx, i) => {
      mayEditCategories(ctx);
      await getCategory(i.id);
      if (i.id === i.moveTo) throw invalid('Choose another category for its tasks.');
      await getCategory(i.moveTo);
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
                await waitingFor()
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

  // Agent rules and clients belong to people, in the app.
  'settings.get': action({
    summary: 'Household settings and agents',
    area: null,
    effect: 'read',
    mcp: 'app_only',
    input: z.strictObject({}),
    run: async (ctx) => {
      const household = await db().selectFrom('households').select(['name', 'timeZone']).executeTakeFirstOrThrow();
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
      };
    },
  }),
  'settings.update': action({
    summary: 'Change the household’s name, time zone and agent rules',
    area: 'settings',

    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({
      name: name(100).optional(),
      timeZone: timeZone.optional(),
      rules: z
        .strictObject({
          agentsAskBeforeDelete: z.boolean(),
          agentsMayCreateCategories: z.boolean(),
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
  'members.create': action({
    summary: 'Add someone to the household',
    area: 'settings',

    effect: 'write',
    mcp: 'app_only',
    reauth: true,
    input: z.strictObject({
      name: name(60),
      tint: z.number().int().min(0).max(4).optional(),
    }),
    run: async (ctx, i) => {
      const m = await db()
        .insertInto('members')
        .values({ name: i.name, role: 'member', tint: i.tint ?? 0, createdBy: ctx.memberId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await ensureFolder({ type: 'health', id: m.id });
      await audit('member.added', ctx, { memberId: m.id });
      return m;
    },
  }),
  'members.remove': action({
    summary: 'Remove someone from the household. Their sign-ins and agent stop at once',
    area: 'settings',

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
      await elevate('auth', () => endAccess(i.id));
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
      await elevate('auth', () => stillSignedIn(ctx));
      await assertAgentOf(ctx, i.memberId);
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
      await elevate('auth', () => stillSignedIn(ctx));
      const scopes = [...new Set(i.scopes)];
      // Upserted as the person, so the policy that lets them name only their own agent decides.
      const agent = await db()
        .insertInto('agents')
        .values({ memberId: ctx.memberId, name: i.agentName })
        .onConflict((oc) => oc.column('memberId').doUpdateSet({ name: i.agentName }))
        .returning(['id', 'enabled'])
        .executeTakeFirstOrThrow();
      if (!agent.enabled) throw conflict('Your agent is turned off. Turn it on in People and agents first.');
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
      await elevate('auth', () => stillSignedIn(ctx));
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
    run: async (_ctx) => {
      const asked = await waitingFor()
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

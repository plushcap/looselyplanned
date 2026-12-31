import type { Ctx } from '../core/context.ts';
import { isAdult, narrowAccess } from '../core/context.ts';
import { friendly, openGoes, openRequest, runAction } from '../core/action.ts';
import { AppError, conflict, forbidden, notFound } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { loadCtx } from '../auth/service.ts';
import { registry } from '../actions/registry.ts';
import { notify } from './notify.ts';

/** The agent's context for one connected client, or null when the person, agent or client may no longer act. */
export const agentCtx = (clientId: string): Promise<Ctx | null> =>
  withAuth(async () => {
    const row = await db()
      .selectFrom('mcpClients as c')
      .innerJoin('agents as a', 'a.id', 'c.agentId')
      .select(['c.id', 'c.clientName', 'c.scopes', 'a.id as agentId', 'a.name', 'a.enabled', 'a.memberId'])
      .where('c.id', '=', clientId)
      .where('c.revokedAt', 'is', null)
      // A token's connection ends with it, approvals still waiting included.
      .where((eb) => eb.or([eb('c.expiresAt', 'is', null), eb('c.expiresAt', '>', new Date())]))
      .executeTakeFirst();
    const ctx = row?.enabled && (await loadCtx(row.memberId));
    if (!row || !ctx || ctx.access.agent === 'none' || ctx.role === 'kid') return null;
    return {
      ...ctx,
      access: narrowAccess(ctx.access, row.scopes),
      agent: { id: row.agentId, name: row.name, clientId: row.id, clientName: row.clientName, scopes: row.scopes },
    };
  });

/** Approve or decline. An approved call then runs as the agent that asked, with no more access than it had. */
export async function decideApproval(ctx: Ctx, approvalId: string, approve: boolean): Promise<{ status: string }> {
  if (ctx.agent) throw forbidden();
  const system = { kind: 'system', householdId: ctx.householdId } as const;
  const taken = await withScope(system, async () => {
    const p = await db()
      .selectFrom('approvals')
      .selectAll()
      .where('id', '=', approvalId)
      .forUpdate()
      .executeTakeFirst();
    if (!p || !(p.audience === 'adults' ? isAdult(ctx) : p.forMemberId === ctx.memberId)) throw notFound('request');
    if (p.status !== 'pending' || p.expiresAt < new Date())
      throw conflict('This request has already been answered, or it expired.');
    const status = approve ? 'approved' : 'declined',
      decidedAt = new Date();
    await db()
      .updateTable('approvals')
      .set({ status, decidedBy: ctx.memberId, decidedAt })
      .where('id', '=', p.id)
      .execute();
    const activity = await db()
      .updateTable('agentActivity')
      .set({ outcome: status })
      .where('id', '=', p.agentActivityId)
      .returning('clientId')
      .executeTakeFirstOrThrow();
    if (!approve && p.forMemberId !== ctx.memberId)
      await notify([p.forMemberId], {
        kind: 'approval',
        title: `${ctx.memberName} declined your agent’s request`,
        link: '/settings/mcp',
      });
    return { ...p, decidedAt, clientId: activity.clientId };
  });
  if (!approve) return { status: 'declined' };
  try {
    const agent = taken.clientId ? await agentCtx(taken.clientId) : null;
    if (!agent) throw conflict('That agent is no longer connected, so nothing was changed.');
    await runAction(
      registry,
      {
        ...agent,
        approved: {
          memberId: ctx.memberId,
          adult: isAdult(ctx),
          reason: taken.reason,
          goes: openGoes(taken.goneSealed, taken.agentActivityId),
        },
      },
      taken.operation,
      openRequest(taken.inputSealed, taken.agentActivityId),
    );
    return { status: 'approved' };
  } catch (cause) {
    const error = friendly(cause);
    // What only has to wait for a moment can be approved again.
    const later = error instanceof AppError && ['BUSY', 'CHANGED_AT_ONCE', 'DISK_FULL'].includes(error.code);
    const record = async (): Promise<void> => {
      const { numUpdatedRows } = await db()
        .updateTable('approvals')
        .set(later ? { status: 'pending', decidedBy: null, decidedAt: null } : { status: 'failed' })
        .where('id', '=', approvalId)
        // This answer only: the first try may have been saved, and somebody approved it again since.
        .where('status', '=', 'approved')
        .where('decidedAt', '=', taken.decidedAt)
        .executeTakeFirst();
      if (later && numUpdatedRows)
        await db()
          .updateTable('agentActivity')
          .set({ outcome: 'pending' })
          .where('id', '=', taken.agentActivityId)
          .execute();
    };
    // Tried twice: a busy server makes this wait for a connection too, and left as it is the approval stays answered.
    await withScope(system, record)
      .catch(() => withScope(system, record))
      .catch((err: unknown) => {
        logger.error({ err, approvalId }, 'How an approval went could not be saved');
      });
    throw error instanceof AppError
      ? error
      : new AppError(500, 'APPROVAL_FAILED', 'The change could not be made. Nothing was changed.');
  }
}

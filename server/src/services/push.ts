import { createHash, randomUUID } from 'node:crypto';
import { generateVAPIDKeys, sendNotification, type PushSubscription } from 'web-push';
import { endExpiredPushes } from '../auth/service.ts';
import { config } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, withAuth, withScope } from '../db/db.ts';

const inSystem = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);
/** How a device is found again without keeping its address in the clear. */
export const hashEndpoint = (endpoint: string): string => createHash('sha256').update(endpoint).digest('base64url');

interface Keys {
  publicKey: string;
  privateKey: string;
}
async function vapid(): Promise<Keys> {
  const read = async () =>
    (await db().selectFrom('systemSettings').select('value').where('key', '=', 'vapid').executeTakeFirst())?.value as
      { sealed: string } | undefined;
  let row = await read();
  if (!row) {
    await db()
      .insertInto('systemSettings')
      .values({
        key: 'vapid',
        value: JSON.stringify({ sealed: seal(JSON.stringify(generateVAPIDKeys()), 'system_settings:vapid') }),
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
    row = (await read())!;
  }
  return JSON.parse(openSealed(row.sealed, 'system_settings:vapid').toString()) as Keys;
}
export const pushPublicKey = (householdId: string): Promise<string> =>
  inSystem(householdId, async () => (await vapid()).publicKey);

interface Message {
  /** The notice it tells about, marked read when the person opens it from their phone. */ id?: string;
  title: string;
  body: string;
  link: string;
  unread: number;
}
/**
 * One message for every browser, in the Declarative Web Push format. Safari shows it and opens its page by itself, even
 * when it has put the service worker away; the others hand it to web/public/sw.js, which reads the same fields.
 */
export function pushPayload(m: Message): string {
  const to = new URL(m.link, config().APP_URL);
  if (m.id) to.searchParams.set('notice', m.id);
  const app_badge = String(m.unread);
  return JSON.stringify({
    web_push: 8030,
    // The first Safari releases to know this format read the count inside the notification, later ones beside it.
    app_badge,
    notification: { title: m.title, body: m.body, navigate: to.href, tag: m.id ?? randomUUID(), app_badge },
  });
}

interface Device {
  id: string;
  subscriptionSealed: string;
}
/** Tell one device. Outside any transaction: it waits on the browser's push service. */
async function deliver(
  householdId: string,
  keys: Keys,
  device: Device,
  message: Message,
  urgency: 'normal' | 'high',
): Promise<'sent' | 'gone' | 'failed'> {
  const subscription = JSON.parse(
    openSealed(device.subscriptionSealed, `push_subscriptions:${device.id}`).toString(),
  ) as PushSubscription;
  try {
    await sendNotification(subscription, pushPayload(message), {
      vapidDetails: {
        subject: config().APP_URL.startsWith('https') ? config().APP_URL : 'https://localhost',
        ...keys,
      },
      TTL: 86_400,
      timeout: 10_000,
      urgency,
    });
    return 'sent';
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      await inSystem(householdId, () => db().deleteFrom('pushSubscriptions').where('id', '=', device.id).execute());
      return 'gone';
    }
    logger.warn({ status }, 'A push was not delivered');
    return 'failed';
  }
}

export async function sendPushes(householdId: string): Promise<void> {
  const { keys, waiting } = await inSystem(householdId, async () => ({
    // Marked first, so two rounds never tell a phone twice.
    waiting: await db()
      .updateTable('notifications')
      .set({ pushedAt: new Date() })
      .where('pushedAt', 'is', null)
      .where('createdAt', '>', new Date(Date.now() - 3_600_000))
      .returning(['id', 'memberId', 'kind', 'title', 'body', 'link'])
      .execute(),
    keys: await vapid(),
  }));
  if (!waiting.length) return;
  await withAuth(endExpiredPushes);
  const members = [...new Set(waiting.map((w) => w.memberId))];
  const { devices, unread } = await inSystem(householdId, async () => ({
    devices: await db()
      .selectFrom('pushSubscriptions')
      .select(['id', 'memberId', 'subscriptionSealed'])
      .where('memberId', 'in', members)
      .execute(),
    unread: new Map(
      (
        await db()
          .selectFrom('notifications')
          .select((eb) => ['memberId', eb.fn.countAll<string>().as('n')])
          .where('memberId', 'in', members)
          .where('readAt', 'is', null)
          .groupBy('memberId')
          .execute()
      ).map((r) => [r.memberId, Number(r.n)]),
    ),
  }));
  // Each device gets its own in order, and none waits for another's.
  await Promise.all(
    devices.map(async (d) => {
      for (const n of waiting.filter((x) => x.memberId === d.memberId)) {
        const how = await deliver(
          householdId,
          keys,
          d,
          { ...n, unread: unread.get(n.memberId) ?? 0 },
          // An agent is waiting on an answer: don't let a sleeping phone hold it back.
          n.kind === 'approval' ? 'high' : 'normal',
        );
        if (how === 'gone') return;
      }
    }),
  );
}

/** A notification to the device that asks for one, so its person can see that they arrive. */
export async function sendTestPush(ctx: Ctx, endpoint: string): Promise<void> {
  const { keys, device, unread } = await inSystem(ctx.householdId, async () => ({
    keys: await vapid(),
    device: await db()
      .selectFrom('pushSubscriptions')
      .select(['id', 'subscriptionSealed'])
      .where('memberId', '=', ctx.memberId)
      .where('endpointHash', '=', hashEndpoint(endpoint))
      .executeTakeFirst(),
    unread: Number(
      (
        await db()
          .selectFrom('notifications')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('memberId', '=', ctx.memberId)
          .where('readAt', 'is', null)
          .executeTakeFirstOrThrow()
      ).n,
    ),
  }));
  const how = device
    ? await deliver(
        ctx.householdId,
        keys,
        device,
        { title: 'Notifications work', body: 'This device gets them now.', link: '/notifications', unread },
        'high',
      )
    : 'gone';
  if (how === 'gone')
    throw new AppError(409, 'DEVICE_NOT_SUBSCRIBED', 'This device no longer gets notifications. Turn them on again.');
  if (how === 'failed')
    throw new AppError(
      502,
      'PUSH_FAILED',
      'The notification could not be sent. The server has to be able to reach Google, Apple or Mozilla.',
    );
}

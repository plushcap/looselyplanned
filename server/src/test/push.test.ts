import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendNotification } from 'web-push';
import { registry } from '../actions/registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { notify } from '../services/notify.ts';
import { sendPushes, sendTestPush } from '../services/push.ts';
import { addMember, freshHousehold, signedIn } from './helpers.ts';

vi.mock('web-push', async (original) => ({ ...(await original<object>()), sendNotification: vi.fn() }));
const sent = vi.mocked(sendNotification);
const phone = (name: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
  keys: { p256dh: 'x', auth: 'y' },
});
const run = (ctx: Ctx, name: string, input: unknown = {}) => runAction(registry, ctx, name, input);
let owner: Ctx, adult: Ctx;
const system = <T>(fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId: owner.householdId }, fn);
const messages = () =>
  sent.mock.calls.map(([to, body, options]) => ({
    to: to.endpoint,
    urgency: options?.urgency,
    ...(JSON.parse(String(body)) as {
      web_push: number;
      app_badge: string;
      notification: { title: string; body: string; navigate: string; tag: string; app_badge: string };
    }),
  }));

beforeAll(async () => {
  ({ owner } = await freshHousehold());
  adult = await signedIn(await addMember(owner, 'Alex', 'adult'));
  await run(owner, 'notifications.subscribe', { subscription: phone('olive') });
  await run(adult, 'notifications.subscribe', { subscription: phone('alex') });
});
beforeEach(() => {
  sent.mockReset();
  sent.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
});

describe('notifications on a phone', () => {
  it('say what happened, open its page and carry the unread count, once and only to their person', async () => {
    await system(async () => {
      await notify([owner.memberId], { kind: 'date', title: 'Gran’s birthday', link: '/contacts/1?tab=dates' });
      await notify([owner.memberId], { kind: 'approval', title: 'Atlas is asking', body: 'Delete a task', link: '/' });
    });
    await sendPushes(owner.householdId);
    await sendPushes(owner.householdId);
    const all = messages();
    expect(all).toHaveLength(2);
    expect(all.every((m) => m.to === phone('olive').endpoint && m.web_push === 8030)).toBe(true);
    // Both places Safari has looked for the count.
    expect(all.every((m) => m.app_badge === '2' && m.notification.app_badge === '2')).toBe(true);
    const date = all.find((m) => m.notification.title === 'Gran’s birthday')!,
      ask = all.find((m) => m.notification.title === 'Atlas is asking')!;
    expect(ask).toMatchObject({ urgency: 'high', notification: { body: 'Delete a task' } });
    expect(date.urgency).toBe('normal');
    const to = new URL(date.notification.navigate);
    expect([to.pathname, to.searchParams.get('tab')]).toEqual(['/contacts/1', 'dates']);
    // Opening it marks that one read.
    await run(owner, 'notifications.mark_read', { ids: [to.searchParams.get('notice')] });
    expect(((await run(owner, 'notifications.list')) as { unread: number }).unread).toBe(1);
  });
  it('don’t wait for someone else’s device', async () => {
    let answer = (): void => {};
    sent.mockImplementation((to) =>
      to.endpoint === phone('olive').endpoint
        ? new Promise((done) => (answer = () => done({ statusCode: 201, body: '', headers: {} })))
        : Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    await system(() => notify([owner.memberId, adult.memberId], { kind: 'date', title: 'Both', link: '/' }));
    const round = sendPushes(owner.householdId);
    await vi.waitFor(() => expect(messages().map((m) => m.to)).toContain(phone('alex').endpoint));
    answer();
    await round;
    expect(sent).toHaveBeenCalledTimes(2);
  });
  it('can be tried, but only by the person whose device it is', async () => {
    await sendTestPush(owner, phone('olive').endpoint);
    expect(messages()).toMatchObject([{ to: phone('olive').endpoint, notification: { title: 'Notifications work' } }]);
    await expect(sendTestPush(owner, phone('alex').endpoint)).rejects.toMatchObject({ code: 'DEVICE_NOT_SUBSCRIBED' });
    expect(sent).toHaveBeenCalledTimes(1);
  });
  it('stop as soon as the sign-in has run out', async () => {
    const late = await signedIn(await addMember(owner, 'Lou', 'teen'));
    await run(late, 'notifications.subscribe', { subscription: phone('lou') });
    const until = (expiresAt: Date) =>
      withAuth(() => db().updateTable('sessions').set({ expiresAt }).where('id', '=', late.session!.id).execute());
    const tell = async () => {
      await system(() => notify([late.memberId], { kind: 'date', title: 'Late', link: '/' }));
      await sendPushes(owner.householdId);
    };
    await tell();
    expect(sent).toHaveBeenCalledTimes(1);
    await until(new Date(Date.now() - 1000));
    await tell();
    expect(sent).toHaveBeenCalledTimes(1);
  });
  it('stay on when a push service fails, and stop when it says the device has gone', async () => {
    const { endpoint } = phone('alex'),
      on = async () => ((await run(adult, 'notifications.subscribed', { endpoint })) as { on: boolean }).on;
    sent.mockRejectedValueOnce({ statusCode: 500 });
    await expect(sendTestPush(adult, endpoint)).rejects.toMatchObject({ code: 'PUSH_FAILED' });
    expect(await on()).toBe(true);
    // Someone else's device is not theirs to see.
    expect(await run(owner, 'notifications.subscribed', { endpoint })).toEqual({ on: false });
    sent.mockRejectedValueOnce({ statusCode: 410 });
    await expect(sendTestPush(adult, endpoint)).rejects.toMatchObject({ code: 'DEVICE_NOT_SUBSCRIBED' });
    expect(await on()).toBe(false);
  });
});

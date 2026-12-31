import { afterEach, expect, it, vi } from 'vitest';
import { queryClient } from './api.ts';
import { keepPush, turnOffPush } from './device.ts';
import { signOut } from './offline.ts';

const page = { endpoint: 'https://push.example.com/1', keys: { p256dh: 'x', auth: 'y' } };
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});
/** A browser that has notifications on, and a push service that answers or doesn't. */
function browser() {
  let has = true;
  const service = { answers: false },
    b = { stuck: false };
  const made = {
    ...page,
    toJSON: () => page,
    unsubscribe: () => {
      if (b.stuck) return new Promise<boolean>(() => undefined);
      has = false;
      return Promise.resolve(true);
    },
  };
  const pushManager = {
    getSubscription: () => Promise.resolve(has ? made : null),
    subscribe: () => {
      if (!service.answers) return Promise.reject(new Error('unreachable'));
      has = true;
      return Promise.resolve(made);
    },
  };
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted' });
  vi.stubGlobal('navigator', {
    userAgent: 'Firefox',
    maxTouchPoints: 0,
    serviceWorker: { getRegistration: () => Promise.resolve({ pushManager }) },
  });
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      sent.push(String(url));
      return Promise.resolve(Response.json(String(url).includes('subscribed') ? { on: false } : { key: 'k' }));
    }),
  );
  return Object.assign(b, { service, sent, has: () => has });
}

it('tries again when the app next opens if the push service gave no new address', async () => {
  const b = browser();
  await expect(keepPush()).rejects.toThrow('unreachable');
  expect(b.has()).toBe(false);
  b.service.answers = true;
  await keepPush();
  expect(b.has()).toBe(true);
  expect(b.sent.filter((u) => u.endsWith('notifications.subscribe'))).toHaveLength(1);
});
it('leaves them off once they were turned off', async () => {
  const b = browser();
  await expect(keepPush()).rejects.toThrow('unreachable');
  await turnOffPush();
  b.service.answers = true;
  await keepPush();
  expect(b.has()).toBe(false);
});
it('leaves nothing of a person who signs out, whatever the browser makes of the notifications', async () => {
  const b = browser();
  b.stuck = true;
  queryClient.setQueryData(['tasks.list', {}], ['a task']);
  const gone = vi.fn();
  const again = vi.fn();
  vi.stubGlobal('location', { assign: gone, reload: again });
  const leaving = signOut();
  await vi.waitFor(() => expect(document.body.hidden).toBe(true));
  expect(gone).not.toHaveBeenCalled();
  await leaving;
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  expect(again).toHaveBeenCalled();
  document.body.hidden = false;
  expect(b.sent[0]).toBe('/api/sign-out');
  expect(queryClient.getQueryData(['tasks.list', {}])).toBeUndefined();
  expect(gone).toHaveBeenCalledWith('/');
});

import { afterEach, expect, it, vi } from 'vitest';
import { keepPush, turnOffPush } from './device.ts';

const page = { endpoint: 'https://push.example.com/1', keys: { p256dh: 'x', auth: 'y' } };
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});
/** A browser that has notifications on, and a push service that answers or doesn't. */
function browser() {
  let has = true;
  const service = { answers: false };
  const made = {
    ...page,
    toJSON: () => page,
    unsubscribe: () => {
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
  return { service, sent, has: () => has };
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

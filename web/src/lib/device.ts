import { useSyncExternalStore } from 'react';
import { ApiError, call, queryClient, send } from './api.ts';

/** Chrome’s offer to install the app, which it makes once as the page loads. */
interface InstallPrompt extends Event {
  prompt: () => Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
let offer: InstallPrompt | null = null,
  installedNow = false;
const watching = new Set<() => void>();
const changed = (next: InstallPrompt | null): void => {
  offer = next;
  for (const tell of watching) tell();
};
const watch = (tell: () => void): (() => void) => {
  watching.add(tell);
  return () => watching.delete(tell);
};
/** Before the app first renders: the offer can come sooner than any component listens. */
export function listenForInstall(): void {
  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    changed(event as InstallPrompt);
  });
  addEventListener('appinstalled', () => {
    installedNow = true;
    changed(null);
  });
}
export async function install(): Promise<void> {
  const now = offer;
  // An offer can be used once, whatever the answer. Chrome makes another later.
  changed(null);
  await now?.prompt();
}

export const isInstalled = (): boolean =>
  matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
/** An iPad says it is a Mac, but a Mac has no touch screen. */
export const isApple = (ua: string, touchPoints: number): boolean =>
  /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1);
export const onApple = (): boolean => isApple(navigator.userAgent, navigator.maxTouchPoints);

/** How this browser installs the app: it is, a button can, or by hand from the browser's own menu. */
export type Install = 'installed' | 'offer' | 'apple' | 'android' | 'none';
const howToInstall = (): Install =>
  isInstalled() || installedNow
    ? 'installed'
    : offer
      ? 'offer'
      : onApple()
        ? 'apple'
        : /Android/.test(navigator.userAgent)
          ? 'android'
          : 'none';
export const useInstall = (): Install => useSyncExternalStore(watch, howToInstall);

// ── Notifications on this device ─────────────────────────────────────────────────────
export type PushState = 'on' | 'off' | 'blocked' | 'install-first' | 'unsupported';
const canPush = (): boolean => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
/** Not `serviceWorker.ready`, which waits forever when there is none. */
export const subscription = async (): Promise<PushSubscription | null> =>
  canPush() ? ((await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()) ?? null) : null;

export async function pushState(): Promise<PushState> {
  // Safari on an iPhone has notifications only in the app on the Home Screen.
  if (onApple() && !isInstalled()) return 'install-first';
  if (!canPush()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const here = Notification.permission === 'granted' ? await subscription() : null;
  return here && (await call('notifications.subscribed', { endpoint: here.endpoint }, true)).on ? 'on' : 'off';
}
/** This device had notifications and is being given a new address: tried again when the app next opens if that fails. */
const RENEWING = 'lp-push-renewing';
const renewing = {
  is: (): boolean => {
    try {
      return !!localStorage.getItem(RENEWING);
    } catch {
      return false;
    }
  },
  set: (on: boolean): void => {
    try {
      if (on) localStorage.setItem(RENEWING, '1');
      else localStorage.removeItem(RENEWING);
    } catch {
      /* Storage is off: it isn't tried again. */
    }
  },
};
async function subscribe(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) throw new Error('The app hasn’t finished loading. Reload it, then try again.');
  const { key } = await send<{ key: string }>('GET', '/push-key');
  // One the server doesn't have was given up by the push service, or made for someone else or with another key. The
  // browser would hand the same one back, and nothing would ever come to it.
  const old = await registration.pushManager.getSubscription();
  if (old) {
    renewing.set(true);
    await old.unsubscribe();
  }
  const made = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const { endpoint, keys } = made.toJSON();
  await send('POST', '/actions/notifications.subscribe', { body: { subscription: { endpoint, keys } } });
  renewing.set(false);
}
/** From a tap only: browsers ignore the question otherwise. */
export async function turnOnPush(): Promise<void> {
  if ((await Notification.requestPermission()) !== 'granted')
    throw new Error('Notifications weren’t allowed, so they are still off.');
  await subscribe();
}
/** The server first: when it can't be told, notifications stay on and this throws. */
export async function turnOffPush(): Promise<void> {
  renewing.set(false);
  const here = await subscription();
  if (!here) return;
  await call('notifications.unsubscribe', { endpoint: here.endpoint });
  await here.unsubscribe();
}
/** After signing out, which already ended them on the server: the browser forgets its address, if it can and soon. */
export async function forgetPush(): Promise<void> {
  renewing.set(false);
  await Promise.race([
    subscription()
      .then((here) => here?.unsubscribe())
      .catch(() => false),
    new Promise((r) => setTimeout(r, 2000)),
  ]);
}
/**
 * As the app opens, make the server's record match the browser's. A browser can change a device's address, and on a
 * shared device the notifications have to be those of whoever is signed in now. Changes nothing where they are off.
 */
export async function keepPush(): Promise<void> {
  if (!canPush() || Notification.permission !== 'granted') return;
  if (!renewing.is() && !(await subscription())) return;
  if ((await pushState()) !== 'off') return;
  await subscribe().finally(async () => {
    // A first answer still on its way is from before, and asking again would only wait for it.
    await queryClient.cancelQueries({ queryKey: ['push-state'] });
    await queryClient.invalidateQueries({ queryKey: ['push-state'] });
  });
}
export async function testPush(): Promise<void> {
  const here = await subscription();
  if (!here) throw new ApiError(409, 'DEVICE_NOT_SUBSCRIBED', 'Turn on notifications for this device first.');
  await send('POST', '/push-test', { body: { endpoint: here.endpoint } });
}

/** The number on the app's icon, where the phone or computer shows one. */
export function badge(unread: number): void {
  if (!('setAppBadge' in navigator)) return;
  // Refused until notifications are allowed, which is no problem of the person's.
  void navigator.setAppBadge(unread).catch(() => undefined);
}

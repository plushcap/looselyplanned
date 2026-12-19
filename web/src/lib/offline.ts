import { dehydrate, hydrate, type DehydratedState } from '@tanstack/react-query';
import { call, queryClient, send, type SignedIn, type SignedOut } from './api.ts';

/**
 * UI-3: the lists and items last looked at, kept in this browser so they can be read without a
 * connection. Never IDs, files, people's details, settings or backups. Signing out deletes them.
 */
const KEPT = new Set(['home.get', 'calendar.list', 'tasks.list', 'tasks.get', 'projects.list', 'projects.get', 'trips.list', 'trips.get', 'purchases.list', 'purchases.get', 'contacts.list', 'contacts.get', 'dates.upcoming', 'family.list', 'categories.list']);
export const mayKeep = (key: readonly unknown[]): boolean => KEPT.has(String(key[0]));
interface Saved { at: number; session: SignedIn; state: DehydratedState }

const store = <T,>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => new Promise((done, failed) => {
  const open = indexedDB.open('lp-offline', 1);
  open.onupgradeneeded = () => { open.result.createObjectStore('kept'); };
  open.onerror = () => failed(open.error);
  open.onsuccess = () => {
    const tx = open.result.transaction('kept', mode), request = work(tx.objectStore('kept'));
    tx.oncomplete = () => { open.result.close(); done(request.result); };
    tx.onabort = () => { open.result.close(); failed(tx.error); };
  };
});
export const forget = (): Promise<unknown> => store('readwrite', (s) => s.delete('last')).catch(() => undefined);

let timer: ReturnType<typeof setTimeout> | undefined;
/** Save what is loaded, a few seconds after it last changed. */
export function keepForOffline(): void {
  if (!('indexedDB' in globalThis)) return;
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const session = queryClient.getQueryData<SignedIn | SignedOut>(['session']);
      if (!session?.signedIn || session.savedAt) return;
      const saved: Saved = { at: Date.now(), session: { ...session, csrf: '' }, state: dehydrate(queryClient, { shouldDehydrateQuery: (q) => q.state.status === 'success' && mayKeep(q.queryKey) }) };
      void store('readwrite', (s) => s.put(saved, 'last')).catch(() => undefined);
    }, 3000);
  });
}
/** With no connection: who was last signed in here, with what they last saw. */
export async function openSaved(): Promise<SignedIn | null> {
  const saved = await store<Saved | undefined>('readonly', (s) => s.get('last') as IDBRequest<Saved | undefined>).catch(() => undefined);
  if (!saved) return null;
  hydrate(queryClient, saved.state);
  return { ...saved.session, savedAt: saved.at };
}

/** Sign out, and leave nothing of this person on the device: no notices, nothing kept. Throws when it couldn't. */
export async function signOut(): Promise<void> {
  const subscription = 'serviceWorker' in navigator && 'PushManager' in window ? await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null;
  if (subscription) { await call('notifications.unsubscribe', { endpoint: subscription.endpoint }); await subscription.unsubscribe(); }
  await send('POST', '/sign-out', { body: {} });
  clearTimeout(timer);
  await forget();
  queryClient.clear();
  location.assign('/');
}

import { dehydrate, hydrate, type DehydratedState } from '@tanstack/react-query';
import { call, queryClient, send, type SignedIn, type SignedOut } from './api.ts';

/**
 * The lists and items last looked at, kept in this browser so they can be read without a
 * connection. Never IDs, files, people's details or health, private contacts' details, full serial numbers, settings
 * or backups. They are encrypted with a key the browser can't export, are readable offline for
 * three days after this device last reached the server, and signing out deletes them.
 */
const KEPT = new Set([
  'home.get',
  'calendar.list',
  'tasks.list',
  'tasks.get',
  'projects.list',
  'projects.get',
  'trips.list',
  'trips.get',
  'purchases.list',
  'contacts.list',
  'dates.upcoming',
  'family.list',
  'categories.list',
]);
export const mayKeep = (key: readonly unknown[]): boolean => KEPT.has(String(key[0]));
/** How long what was kept can be read with no connection. */
export const OFFLINE_FOR_MS = 3 * 86_400_000;
/** Moves on when an answer that is kept changes shape, so a new page never reads an old one. */
const SHAPE = 2;
interface Plain {
  shape: number;
  at: number;
  session: SignedIn;
  state: DehydratedState;
}
interface Sealed {
  at: number;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

const store = <T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
  new Promise((done, failed) => {
    const open = indexedDB.open('lp-offline', 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('kept');
    };
    open.onerror = () => failed(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kept', mode),
        request = work(tx.objectStore('kept'));
      tx.oncomplete = () => {
        open.result.close();
        done(request.result);
      };
      tx.onabort = () => {
        open.result.close();
        failed(tx.error);
      };
    };
  });
/** Moves on each time what is kept is deleted, so a save already under way can't put it back. */
let generation = 0;
export const forget = (): Promise<unknown> => {
  generation++;
  clearTimeout(timer);
  return store('readwrite', (s) => s.clear()).catch(() => undefined);
};
/** This browser's own key for what is kept: made here, never exportable, deleted with it. */
async function deviceKey(): Promise<CryptoKey> {
  const kept = await store<CryptoKey | undefined>('readonly', (s) => s.get('key') as IDBRequest<CryptoKey | undefined>);
  if (kept) return kept;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await store('readwrite', (s) => s.put(key, 'key'));
  return key;
}

type Contacts = { contacts?: { visibility?: string }[] };
type Calendar = { items?: { kind?: string }[] };
/** Private contacts stay out of what is kept, as one person's alone, and so do health visits on the calendar. */
function withoutPrivate(state: DehydratedState): DehydratedState {
  const shared = (page: Contacts): Contacts =>
    page.contacts ? { ...page, contacts: page.contacts.filter((c) => c.visibility !== 'only_me') } : page;
  return {
    ...state,
    queries: state.queries.map((q) => {
      if (q.queryKey[0] === 'calendar.list' && q.state.data) {
        const data = q.state.data as Calendar;
        const items = data.items?.filter((i) => i.kind !== 'health');
        return { ...q, state: { ...q.state, data: { ...data, items } } };
      }
      if (q.queryKey[0] !== 'contacts.list' || !q.state.data) return q;
      const data = q.state.data as Contacts & { pages?: Contacts[] };
      return {
        ...q,
        state: { ...q.state, data: data.pages ? { ...data, pages: data.pages.map(shared) } : shared(data) },
      };
    }),
  };
}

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
      const plain: Plain = {
        shape: SHAPE,
        at: Date.now(),
        session: { ...session, csrf: '' },
        state: withoutPrivate(
          dehydrate(queryClient, { shouldDehydrateQuery: (q) => q.state.status === 'success' && mayKeep(q.queryKey) }),
        ),
      };
      const started = generation;
      void (async () => {
        const iv = crypto.getRandomValues(new Uint8Array(12)),
          data = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv },
            await deviceKey(),
            new TextEncoder().encode(JSON.stringify(plain)),
          );
        if (started === generation)
          await store('readwrite', (s) => s.put({ at: plain.at, iv, data } satisfies Sealed, 'last'));
      })().catch(() => undefined);
    }, 3000);
  });
}
/** With no connection: who was last signed in here, with what they last saw, for a few days at most. */
export async function openSaved(): Promise<SignedIn | null> {
  try {
    const saved = await store<Sealed | undefined>('readonly', (s) => s.get('last') as IDBRequest<Sealed | undefined>);
    const key = await store<CryptoKey | undefined>(
      'readonly',
      (s) => s.get('key') as IDBRequest<CryptoKey | undefined>,
    );
    if (!saved?.iv || !key) {
      await forget();
      return null;
    }
    // The age that counts is the one inside what was encrypted: the copy outside can be changed.
    const plain = JSON.parse(
      new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv }, key, saved.data)),
    ) as Plain;
    if (plain.shape !== SHAPE || !(Date.now() - plain.at <= OFFLINE_FOR_MS && plain.at <= Date.now())) {
      await forget();
      return null;
    }
    hydrate(queryClient, plain.state);
    return { ...plain.session, savedAt: plain.at };
  } catch {
    await forget();
    return null;
  }
}

/** Sign out, and leave nothing of this person on the device: no notices, nothing kept. Throws when it couldn't. */
export async function signOut(): Promise<void> {
  const subscription =
    'serviceWorker' in navigator && 'PushManager' in window
      ? await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()
      : null;
  if (subscription) {
    await call('notifications.unsubscribe', { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
  await send('POST', '/sign-out', { body: {} });
  clearTimeout(timer);
  await forget();
  queryClient.clear();
  location.assign('/');
}

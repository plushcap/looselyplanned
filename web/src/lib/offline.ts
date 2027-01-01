import { dehydrate, hydrate, type DehydratedState } from '@tanstack/react-query';
import { errorText, queryClient, send, tellOtherTabs, type SignedIn, type SignedOut } from './api.ts';
import { badge, forgetPush } from './device.ts';
import { toast } from '../ui.tsx';

/** How long what was kept can be read with no connection. */
export const OFFLINE_FOR_MS = 3 * 86_400_000;
/** Moves on when an answer that is kept changes shape, so a new page never reads an old one. */
const SHAPE = 10;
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
  saveNothingNow();
  return store('readwrite', (s) => s.clear()).catch(() => undefined);
};
/** Drops a save that is waiting or under way, without what is kept already. */
export const saveNothingNow = (): void => {
  generation++;
  clearTimeout(timer);
};
/** This browser's own key for what is kept: made here, never exportable, deleted with it. */
async function deviceKey(): Promise<CryptoKey> {
  const kept = await store<CryptoKey | undefined>('readonly', (s) => s.get('key') as IDBRequest<CryptoKey | undefined>);
  if (kept) return kept;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await store('readwrite', (s) => s.put(key, 'key'));
  return key;
}

type Seen = { visibility?: string }[];
type Contacts = { contacts?: Seen };
type Calendar = { items?: { kind?: string; type?: string }[] };
type Home = { birthdays?: Seen; dates?: Seen; needsAttention?: { type?: string }[]; recent?: { type?: string }[] };
const open = (d: { visibility?: string }): boolean => d.visibility !== 'only_me';
const shared = (page: Contacts): Contacts => (page.contacts ? { ...page, contacts: page.contacts.filter(open) } : page);
/** An answer with nothing to leave out. */
const whole = (data: never): unknown => data;
/**
 * The lists and items last looked at, kept in this browser so they can be read without a
 * connection. Never IDs, files, people's details or health, private contacts' details, full serial numbers, settings
 * or backups. They are encrypted with a key the browser can't export, are readable offline for
 * three days after this device last reached the server, and signing out deletes them.
 * Each says what it leaves out. An ID that expires is listed under its person.
 */
const KEPT: Record<string, (data: never) => unknown> = {
  'calendar.list': (d: Calendar) => ({
    ...d,
    items: d.items?.filter(
      (i) => i.kind !== 'health' && !(i.kind === 'expiry' && (i.type === 'person' || i.type === 'document')),
    ),
  }),
  'home.get': (d: Home) => ({
    ...d,
    birthdays: d.birthdays?.filter(open),
    dates: d.dates?.filter(open),
    needsAttention: d.needsAttention?.filter((i) => i.type !== 'person' && i.type !== 'document'),
    recent: d.recent?.filter((i) => i.type !== 'contact' && i.type !== 'document'),
  }),
  'dates.upcoming': (d: Seen) => d.filter(open),
  'contacts.list': (d: Contacts & { pages?: Contacts[] }) =>
    d.pages ? { ...d, pages: d.pages.map(shared) } : shared(d),
  'tasks.list': whole,
  'tasks.get': whole,
  'projects.list': whole,
  'projects.get': whole,
  'trips.list': whole,
  'trips.get': whole,
  'purchases.list': whole,
  'family.list': whole,
  'categories.list': whole,
};
export const mayKeep = (key: readonly unknown[]): boolean => Object.hasOwn(KEPT, String(key[0]));
/** Private contacts' own entries stay out of what is kept, as one person's alone, and so do files, IDs and health visits. */
export const withoutPrivate = (state: DehydratedState): DehydratedState => ({
  ...state,
  queries: state.queries.map((q) => {
    const clean = KEPT[String(q.queryKey[0])];
    return clean && q.state.data ? { ...q, state: { ...q.state, data: clean(q.state.data as never) } } : q;
  }),
});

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
    // Someone else's pages are still open in this tab: it starts over, and reads this again with nothing of theirs.
    const here = queryClient.getQueryData<SignedIn | SignedOut>(['session']);
    if (here?.signedIn && here.member.id !== plain.session.member.id) {
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
      location.reload();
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
  await send('POST', '/sign-out', { body: {} });
  badge(0);
  // The other tabs first: one that is about to save would put this person's pages back.
  tellOtherTabs();
  await forget();
  queryClient.clear();
  // What is on the page is theirs, and the browser may take a moment over the notices.
  document.body.hidden = true;
  // Going back can bring this very page out of the browser's memory: it starts again, signed out.
  addEventListener('pageshow', (e) => e.persisted && location.reload());
  await forgetPush();
  location.assign('/');
}
/** What a button to sign out does: says so when it didn't work. */
export const signOutHere = (): void =>
  void signOut().catch((e: unknown) => toast(`You’re still signed in. ${errorText(e)}`, { bad: true }));

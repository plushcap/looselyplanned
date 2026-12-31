import type { ActionInput, ActionName, ActionOutput } from '@lp/server/api';
export type { ActionOutput };
import type { AccessLevel, Area, Role } from '@lp/shared';
import { QueryClient, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { toast } from '../ui.tsx';
import { forget, openSaved, saveNothingNow } from './offline.ts';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : 'Something went wrong. Try again.');
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: 'always',
      staleTime: 15_000,
      gcTime: 3_600_000,
      retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500),
    },
  },
});

let csrf = '';
const whoIsHere = (): string | null => {
  const session = queryClient.getQueryData<SignedIn | SignedOut>(['session']);
  return session?.signedIn ? session.member.id : null;
};
/** The other tabs of this browser, which share its session: each looks again at who is signed in when one changes that. */
const otherTabs = 'BroadcastChannel' in globalThis ? new BroadcastChannel('lp-session') : null;
otherTabs?.addEventListener('message', () => {
  saveNothingNow();
  void queryClient.invalidateQueries({ queryKey: ['session'] });
});
export const tellOtherTabs = (): void => otherTabs?.postMessage('changed');
/** Asks who you are again; settles once you answer. The app puts its dialog here. */
export const reauth: { ask: () => Promise<void> } = { ask: () => Promise.reject(new Error('Sign in again.')) };
export interface SendOptions {
  body?: unknown;
  raw?: Blob;
  retried?: boolean;
  /** Changes nothing, so a failure lost nothing. */ read?: boolean;
}
export async function send<T = unknown>(method: string, path: string, o: SendOptions = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
        ...(o.raw
          ? { 'content-type': 'application/octet-stream' }
          : o.body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
      },
      body: o.raw ?? (o.body === undefined ? null : JSON.stringify(o.body)),
    });
  } catch {
    throw new ApiError(
      0,
      'OFFLINE',
      o.read
        ? 'You seem to be offline, and this wasn’t opened here before.'
        : 'You seem to be offline. Nothing was saved.',
    );
  }
  const data = (await response.json().catch(() => null)) as { error?: string; code?: string; csrf?: string } | null;
  if (response.ok) {
    if (data?.csrf) csrf = data.csrf;
    return data as T;
  }
  const error = new ApiError(
    response.status,
    data?.code ?? 'UNKNOWN',
    data?.error ?? 'Something went wrong. Try again.',
  );
  if (!o.retried && error.code === 'REAUTH_REQUIRED') {
    await reauth.ask();
    return send(method, path, { ...o, retried: true });
  }
  if (!o.retried && error.code === 'CSRF') {
    const before = whoIsHere();
    await queryClient.refetchQueries({ queryKey: ['session'] });
    // Someone else signed in here since: what the last person was doing isn't done in their name.
    if (whoIsHere() !== before) throw error;
    return send(method, path, { ...o, retried: true });
  }
  if (error.code === 'SIGN_IN_REQUIRED') void queryClient.invalidateQueries({ queryKey: ['session'] });
  throw error;
}
export const call = <K extends ActionName>(name: K, input: ActionInput<K>, read = false): Promise<ActionOutput<K>> =>
  send('POST', `/actions/${name}`, { body: input, read });

export function useAction<K extends ActionName>(name: K, input: ActionInput<K>, enabled = true) {
  return useQuery({
    queryKey: [name, input],
    queryFn: () => call(name, input, true),
    enabled,
    placeholderData: (old) => old,
  });
}
const PAGE = 100;
/**
 * A long list, a hundred at a time: `more` gets the next ones, and is there while there are any. With `all` it gets them
 * itself, for a page that sorts or counts them, until one fails: then `more` is how to try again.
 */
export function useActionPages<
  K extends
    | 'tasks.list'
    | 'purchases.list'
    | 'contacts.list'
    | 'documents.list'
    | 'projects.list'
    | 'health.list_tests'
    | 'health.list_workouts'
    | 'health.list_weigh_ins',
>(
  name: K,
  input: Omit<ActionInput<K>, 'limit' | 'offset'>,
  count: (page: ActionOutput<K>) => number,
  { enabled = true, all = false }: { enabled?: boolean; all?: boolean } = {},
) {
  const q = useInfiniteQuery({
    queryKey: [name, input, 'pages'],
    queryFn: ({ pageParam }) => call(name, { ...input, limit: PAGE, offset: pageParam } as ActionInput<K>, true),
    initialPageParam: 0,
    getNextPageParam: (last: ActionOutput<K>, all) => (count(last) < PAGE ? undefined : all.length * PAGE),
    enabled,
    placeholderData: (old) => old,
  });
  const next = all && enabled && q.hasNextPage && !q.isFetching && !q.error,
    { fetchNextPage } = q;
  useEffect(() => {
    if (next) void fetchNextPage();
  }, [next, fetchNextPage]);
  return {
    pages: q.data?.pages,
    error: q.error,
    /** What is shown is still the answer to what was asked before. */
    stale: q.isPlaceholderData,
    more: q.hasNextPage
      ? () => {
          if (!q.isFetchingNextPage) void q.fetchNextPage();
        }
      : undefined,
  };
}
// These change what the session answers: a name, the menu, the household's day, what a role may do.
const CHANGES_SESSION = /^(account\.|family\.update_profile|settings\.|members\.)/;
/** Make a change, then refresh what is on screen. Throws, for a form to show. */
/** Get everything shown again. For what changes the address as well: that goes first, so what is gone isn't asked for. */
export const refresh = (gone?: string): Promise<void> =>
  queryClient.invalidateQueries({
    predicate: (q) =>
      q.queryKey[0] !== 'session' && (!gone || (q.queryKey[1] as { id?: string } | undefined)?.id !== gone),
  });
export function useAct() {
  const client = useQueryClient();
  return useCallback(
    async <K extends ActionName>(name: K, input: ActionInput<K>): Promise<ActionOutput<K>> => {
      const result = await call(name, input);
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'session' || CHANGES_SESSION.test(name) });
      return result;
    },
    [client],
  );
}
/** The same, with any problem shown as a notice. */
export function useDo() {
  const act = useAct();
  return useCallback(
    async <K extends ActionName>(
      name: K,
      input: ActionInput<K>,
      done?: string,
    ): Promise<ActionOutput<K> | undefined> => {
      try {
        const r = await act(name, input);
        if (done) toast(done);
        return r;
      } catch (e) {
        toast(errorText(e), { bad: true });
        return undefined;
      }
    },
    [act],
  );
}
/** What tasks and files can be linked to. */
export type LinkRef = { type: 'project' | 'trip' | 'contact' | 'purchase' | 'person' | 'auto' | 'room'; id: string };
/** The same, and the parts of a car or a house that hold files of their own. */
export type OwnerRef = LinkRef | { type: 'routine' | 'auto_service'; id: string };
export function uploadFile(
  file: File,
  o: { kind?: string; for?: OwnerRef; folderId?: string; identityDocumentId?: string },
): Promise<{ id: string }> {
  const q = new URLSearchParams({ name: file.name.slice(0, 200).toWellFormed() });
  if (o.kind) q.set('kind', o.kind);
  if (o.for) {
    q.set('forType', o.for.type);
    q.set('forId', o.for.id);
  }
  if (o.folderId) q.set('folderId', o.folderId);
  if (o.identityDocumentId) q.set('identityDocumentId', o.identityDocumentId);
  return send('POST', `/files?${q}`, { raw: file });
}

export interface SignedIn {
  signedIn: true;
  csrf: string;
  mfaSetupRequired: boolean;
  today: string;
  household: string;
  mcpUrl: string;
  member: {
    id: string;
    name: string;
    role: Role;
    tint: number;
    theme: 'light' | 'dark' | 'system';
    menuOrder: string[];
  };
  access: Record<Area, AccessLevel>;
  /** When this was saved, if there is no connection and it is what was kept for that. */ savedAt?: number;
}
export interface SignedOut {
  signedIn: false;
  needsSetup: boolean;
  kids: { id: string; name: string; tint: number }[];
}
export const useSessionQuery = () =>
  useQuery({
    queryKey: ['session'],
    staleTime: 60_000,
    refetchOnReconnect: 'always',
    queryFn: async (): Promise<SignedIn | SignedOut> => {
      try {
        const before = whoIsHere(),
          now = await send<SignedIn | SignedOut>('GET', '/session', { read: true });
        const changed = before && (!now.signedIn || now.member.id !== before);
        // What one person opened is never left for the next, in memory or on the device.
        if (!now.signedIn || changed) await forget();
        if (changed) {
          if (now.signedIn) location.reload();
          else queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
        }
        return now;
      } catch (error) {
        const saved = error instanceof ApiError && error.code === 'OFFLINE' ? await openSaved() : null;
        if (!saved) throw error;
        return saved;
      }
    },
  });
export const isAdult = (me: SignedIn): boolean => me.member.role === 'owner' || me.member.role === 'adult';
/** Inside the signed-in app only. */
export function useMe(): SignedIn {
  const { data } = useSessionQuery();
  if (!data?.signedIn) throw new Error('Not signed in');
  return data;
}

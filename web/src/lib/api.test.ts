import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient, send } from './api.ts';

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const signedIn = (id: string) => ({ signedIn: true, csrf: `csrf-${id}`, member: { id } });

describe('a change sent with the last session’s token', () => {
  let now: string, sent: number;
  beforeEach(() => {
    now = 'one';
    sent = 0;
    queryClient.clear();
    queryClient.setQueryDefaults(['session'], {
      queryFn: () => signedIn(now),
    });
    queryClient.setQueryData(['session'], signedIn('one'));
    vi.stubGlobal('fetch', () => {
      sent++;
      return Promise.resolve(
        sent === 1 ? answer(403, { code: 'CSRF', error: 'Try again.' }) : answer(200, { id: 'x' }),
      );
    });
    return () => vi.unstubAllGlobals();
  });
  // Refetching needs someone looking at it, as the app always is.
  const watch = async (fn: () => Promise<void>) => {
    const { QueryObserver } = await import('@tanstack/react-query');
    const stop = new QueryObserver(queryClient, { queryKey: ['session'], staleTime: Infinity }).subscribe(
      () => undefined,
    );
    await fn().finally(stop);
  };
  it('goes again for the same person', () =>
    watch(async () => {
      await expect(send('POST', '/actions/tasks.create', { body: {} })).resolves.toEqual({ id: 'x' });
      expect(sent).toBe(2);
    }));
  it('is not done in the name of someone who signed in since', () =>
    watch(async () => {
      now = 'two';
      await expect(send('POST', '/actions/tasks.create', { body: {} })).rejects.toMatchObject({ code: 'CSRF' });
      expect(sent).toBe(1);
    }));
});

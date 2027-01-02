import type { DehydratedState } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { forOffline } from './offline.ts';

const kept = (queryKey: unknown[], data: unknown): unknown =>
  forOffline({
    mutations: [],
    queries: [{ queryKey, queryHash: 'x', state: { data } }],
  } as unknown as DehydratedState).queries[0]!.state.data;

describe('what is kept for offline', () => {
  it('leaves IDs and files out of Home', () => {
    const types = (...t: string[]) => t.map((type) => ({ type }));
    expect(
      kept(['home.get', {}], {
        tasks: [1],
        birthdays: [{ name: 'Ann' }],
        needsAttention: types('person', 'purchase', 'document'),
        recent: types('contact', 'trip', 'document'),
      }),
    ).toEqual({
      tasks: [1],
      birthdays: [{ name: 'Ann' }],
      needsAttention: types('purchase'),
      recent: types('contact', 'trip'),
    });
  });
  it('leaves visits, IDs and files out of the calendar', () => {
    const items = [
      { kind: 'task' },
      { kind: 'health' },
      { kind: 'expiry', type: 'person' },
      { kind: 'expiry', type: 'purchase' },
      { kind: 'expiry', type: 'document' },
    ];
    expect(kept(['calendar.list', {}], { items })).toEqual({ items: [items[0], items[3]] });
  });
});

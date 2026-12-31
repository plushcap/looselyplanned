import type { DehydratedState } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { withoutPrivate } from './offline.ts';

const kept = (queryKey: unknown[], data: unknown): unknown =>
  withoutPrivate({
    mutations: [],
    queries: [{ queryKey, queryHash: 'x', state: { data } }],
  } as unknown as DehydratedState).queries[0]!.state.data;

describe('what is kept for offline', () => {
  it('leaves private contacts, IDs and files out of Home', () => {
    const [open, mine] = [
      { name: 'Ann', visibility: 'everyone', phone: '1' },
      { name: 'Bo', visibility: 'only_me', phone: '2' },
    ];
    const types = (...t: string[]) => t.map((type) => ({ type }));
    expect(
      kept(['home.get', {}], {
        tasks: [1],
        birthdays: [open, mine],
        dates: [mine, open],
        needsAttention: types('person', 'purchase', 'document'),
        recent: types('contact', 'trip', 'document'),
      }),
    ).toEqual({
      tasks: [1],
      birthdays: [open],
      dates: [open],
      needsAttention: types('purchase'),
      recent: types('trip'),
    });
  });
  it('leaves private contacts, with what is drafted for them, out of the dates coming up', () => {
    const [open, mine] = [{ visibility: 'everyone' }, { visibility: 'only_me', draft: 'Dear Bo' }];
    expect(kept(['dates.upcoming', { days: 60 }], [mine, open])).toEqual([open]);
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

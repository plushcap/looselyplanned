import type { DehydratedState } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { withoutPrivate } from './offline.ts';

const kept = (queryKey: unknown[], data: unknown): unknown =>
  withoutPrivate({
    mutations: [],
    queries: [{ queryKey, queryHash: 'x', state: { data } }],
  } as unknown as DehydratedState).queries[0]!.state.data;

describe('what is kept for offline', () => {
  it('leaves private contacts out of Home', () => {
    const [open, mine] = [
      { name: 'Ann', visibility: 'everyone', phone: '1' },
      { name: 'Bo', visibility: 'only_me', phone: '2' },
    ];
    expect(kept(['home.get', {}], { tasks: [1], birthdays: [open, mine], dates: [mine, open] })).toEqual({
      tasks: [1],
      birthdays: [open],
      dates: [open],
    });
  });
  it('leaves visits and IDs out of the calendar', () => {
    const items = [
      { kind: 'task' },
      { kind: 'health' },
      { kind: 'expiry', type: 'person' },
      { kind: 'expiry', type: 'purchase' },
    ];
    expect(kept(['calendar.list', {}], { items })).toEqual({ items: [items[0], items[3]] });
  });
});

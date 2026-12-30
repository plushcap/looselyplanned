import { generateKeyBetween } from 'fractional-indexing';
import { notFound } from '../core/errors.ts';

/** The rank that puts an item just after another, or first. `all` is every one of them, in order. */
export function rankAfter(
  all: readonly { id: string; rank: string }[],
  id: string,
  after: string | null,
  what = 'category',
): string {
  const others = all.filter((c) => c.id !== id),
    at = after ? others.findIndex((c) => c.id === after) : -1;
  if (after && at < 0) throw notFound(what);
  return generateKeyBetween(others[at]?.rank ?? null, others[at + 1]?.rank ?? null);
}

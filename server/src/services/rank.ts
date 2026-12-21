import { generateKeyBetween } from 'fractional-indexing';
import { notFound } from '../core/errors.ts';

/** The rank that puts a category just after another, or first. `all` is every category, in order. */
export function rankAfter(all: readonly { id: string; rank: string }[], id: string, after: string | null): string {
  const others = all.filter((c) => c.id !== id),
    at = after ? others.findIndex((c) => c.id === after) : -1;
  if (after && at < 0) throw notFound('category');
  return generateKeyBetween(others[at]?.rank ?? null, others[at + 1]?.rank ?? null);
}

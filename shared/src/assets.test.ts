import { expect, it } from 'vitest';
import { costOf, costOfLine, shortOf } from './index.ts';

const line = (costCents: number | null, ...purchases: [string, number | null][]) => ({
  costCents,
  purchases: purchases.map(([id, priceCents]) => ({ id, priceCents })),
});
it('counts a bill once, and what was typed only where no purchase has a price', () => {
  expect(costOf([line(500, ['a', 1000]), line(null, ['a', 1000]), line(700), line(300, ['b', null])])).toBe(2000);
  expect(costOf([line(null, ['a', 1000], ['c', 50])], ['a'])).toBe(50);
  expect(costOfLine(line(null))).toBeNull();
  expect(costOfLine(line(0))).toBe(0);
  expect(costOfLine(line(null, ['b', null]))).toBeNull();
  expect(costOfLine(line(5, ['a', 1000], ['b', 20]))).toBe(1020);
});
it('adds up what the places of one part take, off the one shelf', () => {
  const vent = { kindId: 'f', kind: 'Filter', quantity: 1, onHand: 1 };
  expect(shortOf([vent, vent])).toEqual([{ kindId: 'f', kind: 'Filter', quantity: 2, onHand: 1, short: 1 }]);
  expect(shortOf([vent])).toEqual([]);
});

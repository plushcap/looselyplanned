import type { Area, AssetKind } from './model.ts';
import { ASSET_KINDS } from './model.ts';

// What the server and the pages both say of cars, houses and other stuff.

/** The area of each: who may see and change it. The policies say the same (asset_area). */
export const ASSET_AREAS = { auto: 'autos', house: 'stuff', stuff: 'stuff' } as const satisfies Record<AssetKind, Area>;
export const isAsset = (type: string): type is AssetKind => (ASSET_KINDS as readonly string[]).includes(type);

interface Cost {
  /** What was typed. */
  costCents: number | null;
  purchases: { id: string; priceCents: number | null }[];
}
/**
 * What some lines of a history come to: each purchase once, though its bill covered several, and what was typed on those
 * with none that has a price. `but` are purchases that are counted already.
 */
export function costOf(lines: Cost[], but: string[] = []): number {
  const counted = new Set(but);
  let sum = 0;
  for (const l of lines) {
    const priced = l.purchases.filter((p) => p.priceCents !== null);
    if (!priced.length) sum += l.costCents ?? 0;
    for (const p of priced) {
      if (!counted.has(p.id)) sum += p.priceCents!;
      counted.add(p.id);
    }
  }
  return sum;
}
/** What one line cost, or null where nobody said. */
export const costOfLine = (l: Cost): number | null =>
  l.costCents === null && !l.purchases.some((p) => p.priceCents !== null) ? null : costOf([l]);

interface Need {
  kindId: string;
  kind: string;
  quantity: number;
  onHand: number;
}
/** What isn't on the shelf in full, each kind once: the same part can go in several places, off one shelf. */
export const shortOf = (needs: Need[]): (Need & { short: number })[] =>
  [...Map.groupBy(needs, (n) => n.kindId).values()].flatMap((of) => {
    const { kindId, kind, onHand } = of[0]!,
      quantity = of.reduce((sum, n) => sum + n.quantity, 0);
    return quantity > onHand ? [{ kindId, kind, quantity, onHand, short: quantity - onHand }] : [];
  });

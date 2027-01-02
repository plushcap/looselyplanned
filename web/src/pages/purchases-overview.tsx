import type { ActionOutput } from '@lp/server/api';
import { ReceiptText } from 'lucide-react';
import { useAction, useActionPages, useMe } from '../lib/api.ts';
import { money, shortDate } from '../lib/format.ts';
import { Bar, Block, Fact, Related } from '../panes.tsx';
import { ItemLink, Loading, Problem } from '../ui.tsx';
import { categoryIcon } from './purchase-categories.tsx';

type Listed = ActionOutput<'purchases.list'>['purchases'][number];
/** Every purchase: the lists come by category, so the first of them say nothing about what ends next. */
function useAll() {
  const { pages, error, more } = useActionPages('purchases.list', {}, (p) => p.purchases.length, { all: true });
  // Until the last ones are here, or can't be had.
  if (!pages || (more && !error)) return { error };
  return { all: { ...pages[0]!, purchases: pages.flatMap((p) => p.purchases) }, error };
}
const Item = ({ p }: { p: Listed }) => (
  <ItemLink type="purchase" id={p.id}>
    {p.item}
  </ItemLink>
);
/** What the Purchases page shows beside the list until one is opened. */
export function PurchasesOverview() {
  const { all, error } = useAll(),
    { today } = useMe();
  if (!all) return error ? <Problem error={error} /> : <Loading />;
  const { purchases, categories, totals } = all,
    missing = purchases.filter((p) => !p.hasReceipt).slice(0, 8),
    spent = categories.filter((c) => c.valueCents > 0),
    most = Math.max(...spent.map((c) => c.valueCents), 1),
    newest = purchases.toSorted((a, b) => b.purchasedOn.localeCompare(a.purchasedOn)).slice(0, 6);
  return (
    <>
      <div>
        <h2>What was bought</h2>
        <p className="meta">Pick a purchase in the list to open it here.</p>
      </div>
      <dl className="stats">
        {(
          [
            ['Purchases', all.total],
            ['Missing a receipt', totals.noReceipt],
            ['Tracked value', money(totals.valueCents)],
          ] as const
        ).map(([k, v]) => (
          <div className="card" key={k}>
            <dt className="meta">{k}</dt>
            <dd className="figure">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="overview">
        {missing.length > 0 && (
          <Block title="Missing a receipt">
            {missing.map((p) => (
              <Fact key={p.id} icon={ReceiptText} end={money(p.priceCents)}>
                <Item p={p} />
              </Fact>
            ))}
            {totals.noReceipt > missing.length && (
              <p className="meta">{totals.noReceipt - missing.length} more: choose No receipt above the list.</p>
            )}
          </Block>
        )}
        {spent.length > 0 && (
          <Block title="Spent by category">
            {spent.map((c) => (
              <Fact
                key={c.id ?? 'none'}
                icon={categoryIcon(c.icon)}
                meta={<Bar value={c.valueCents} of={most} />}
                end={money(c.valueCents)}
              >
                {c.name}
              </Fact>
            ))}
          </Block>
        )}
        {newest.length > 0 && (
          <Block title="Bought most recently">
            {newest.map((p) => (
              <Fact key={p.id} meta={p.store} end={shortDate(p.purchasedOn, today)}>
                <Item p={p} />
              </Fact>
            ))}
          </Block>
        )}
      </div>
      {error && <Problem error={error} />}
    </>
  );
}
/** What goes with an open purchase: what else was bought for the same thing, and at the same store. */
export function PurchaseSide({ id }: { id: string }) {
  const { data: p, error } = useAction('purchases.get', { id }),
    { all, error: failed } = useAll();
  // Beside it, the purchase itself says what is wrong.
  if (!p || p.id !== id) return error ? null : <Loading />;
  if (!all && !failed) return <Loading />;
  const those = new Set(p.for.map((x) => x.id)),
    others = (all?.purchases ?? []).filter((o) => o.id !== id),
    same = others.filter((o) => o.for.some((x) => those.has(x.id))).slice(0, 8),
    store = p.store ? others.filter((o) => o.store === p.store && !same.includes(o)).slice(0, 6) : [];
  const list = (title: string, of: Listed[]) =>
    of.length > 0 && (
      <Related title={title}>
        {of.map((o) => (
          <Fact key={o.id} end={o.priceCents !== null && money(o.priceCents)}>
            <Item p={o} />
          </Fact>
        ))}
      </Related>
    );
  return (
    <>
      {list(`Also for ${p.for.map((x) => x.name).join(', ')}`, same)}
      {list(`Also from ${p.store}`, store)}
      {all && !same.length && !store.length && <p className="muted">Nothing else goes with this.</p>}
    </>
  );
}

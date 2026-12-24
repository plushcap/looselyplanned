import type { ActionOutput } from '@lp/server/api';
import { Check, ReceiptText } from 'lucide-react';
import { useAction, useActionPages, useMe } from '../lib/api.ts';
import { money, plural, shortDate } from '../lib/format.ts';
import { Bar, Block, Fact, Related } from '../panes.tsx';
import { ItemLink, Loading, Problem } from '../ui.tsx';
import { categoryIcon } from './purchase-categories.tsx';
import { ContactBrief } from './tasks-overview.tsx';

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
/** Purchases still covered, the first to end first. */
const covered = (of: Listed[]) =>
  of.filter((p) => p.daysLeft !== null && p.daysLeft >= 0).toSorted((a, b) => a.daysLeft! - b.daysLeft!);
function Ending({ p }: { p: Listed }) {
  const { today } = useMe(),
    soon = p.coverage === 'ends_soon';
  return (
    <Fact
      meta={soon && <Bar value={p.daysLeft!} of={90} tone="warn" />}
      end={soon ? `${plural(p.daysLeft!, 'day')} left` : shortDate(p.coveredUntil!, today)}
    >
      <Item p={p} />
    </Fact>
  );
}
/** What the Purchases page shows beside the list until one is opened. */
export function PurchasesOverview() {
  const { all, error } = useAll(),
    { today } = useMe();
  if (!all) return error ? <Problem error={error} /> : <Loading />;
  const { purchases, categories, totals } = all,
    property = new Set(categories.filter((c) => c.kind === 'property').map((c) => c.id)),
    still = covered(purchases),
    soon = still.filter((p) => p.coverage === 'ends_soon'),
    later = still.filter((p) => p.coverage === 'covered').slice(0, 8),
    missing = purchases.filter((p) => !property.has(p.categoryId) && !p.hasReceipt).slice(0, 8),
    spent = categories.filter((c) => c.kind !== 'property' && c.valueCents > 0),
    most = Math.max(...spent.map((c) => c.valueCents), 1),
    newest = purchases.toSorted((a, b) => b.purchasedOn.localeCompare(a.purchasedOn)).slice(0, 6);
  return (
    <>
      <div>
        <h2>What you own</h2>
        <p className="meta">Pick a purchase in the list to open it here.</p>
      </div>
      <dl className="stats">
        {(
          [
            ['Under warranty', totals.underWarranty],
            ['Ending soon', totals.endsSoon],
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
        <Block title="Warranties ending soon">
          {soon.length ? (
            soon.map((p) => <Ending key={p.id} p={p} />)
          ) : (
            <Fact icon={Check}>None end in the next 90 days.</Fact>
          )}
        </Block>
        {later.length > 0 && (
          <Block title="Ending after that">
            {later.map((p) => (
              <Ending key={p.id} p={p} />
            ))}
          </Block>
        )}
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
/** What goes with an open purchase: who to call, what else is kept there, and what needs looking after. */
export function PurchaseSide({ id }: { id: string }) {
  const { access } = useMe(),
    { data: p, error } = useAction('purchases.get', { id }),
    { all, error: failed } = useAll();
  // Beside it, the purchase itself says what is wrong.
  if (!p || p.id !== id) return error ? null : <Loading />;
  if (!all && !failed) return <Loading />;
  const call = p.warranties.find((w) => w.coverage !== 'ended' && w.claimContactId)?.claimContactId,
    others = (all?.purchases ?? []).filter((o) => o.id !== id),
    here = p.location ? others.filter((o) => o.location === p.location).slice(0, 8) : [],
    ending = covered(others).slice(0, 6);
  return (
    <>
      {call && (access.shared_contacts !== 'none' || access.private_contacts !== 'none') && (
        <ContactBrief id={call} title="Who to call" />
      )}
      {here.length > 0 && (
        <Related title={`Same place: ${p.location}`}>
          {here.map((o) => (
            <Fact key={o.id} end={o.priceCents !== null && money(o.priceCents)}>
              <Item p={o} />
            </Fact>
          ))}
        </Related>
      )}
      {ending.length > 0 && (
        <Related title="Next warranties to end">
          {ending.map((o) => (
            <Ending key={o.id} p={o} />
          ))}
        </Related>
      )}
      {all && !call && !here.length && !ending.length && <p className="muted">Nothing else goes with this.</p>}
    </>
  );
}

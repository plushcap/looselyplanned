import type { ActionOutput } from '@lp/server/api';
import { Check, Layers, Link2, Pencil, Plus, Receipt, ReceiptText, Tag, Trash2, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useLocation, useParams, useSearchParams } from 'react-router';
import { DocumentBrowser } from '../documents-browser.tsx';
import { useAction, useActionPages, useDo, useMe } from '../lib/api.ts';
import { fullDate, money, plural } from '../lib/format.ts';
import { useKept, useWide } from '../lib/layout.ts';
import { CloseLink, Fact, LAYOUTS, LayoutSwitch, Panes, SortTable, type Column } from '../panes.tsx';
import { Choose } from '../picker.tsx';
import {
  Back,
  Badge,
  Confirm,
  Empty,
  Folder,
  ItemLink,
  Loading,
  PageHead,
  Problem,
  SearchBox,
  SectionHead,
  ShowMore,
  TYPE_ICON,
  TYPE_NAME,
  useSettled,
} from '../ui.tsx';
import { SharedLinks } from '../shared-links.tsx';
import { Notes } from './projects.tsx';
import { CategoryTile } from './purchase-categories.tsx';
import { PurchaseSide, PurchasesOverview } from './purchases-overview.tsx';
import { LinkPicker, LinkedTasks } from './tasks.tsx';
import { PurchaseForm, untilText, useFor } from './thing-tabs.tsx';

type One = ActionOutput<'purchases.get'>;
/** The cars, houses and stuff it was for, each of which shows it too, with the warranties that came with it. */
function WhatFor({ p, can }: { p: One; can: boolean }) {
  const put = useFor(),
    [linking, setLinking] = useState(false);
  return (
    <section className="card pad stack sm">
      <div className="row between wrap">
        <div>
          <h2>What it was for</h2>
          <p className="meta">It shows there too, and counts in what that cost.</p>
        </div>
        {can && (
          <button type="button" className="link" onClick={() => setLinking(true)}>
            <Link2 aria-hidden />
            Choose
          </button>
        )}
      </div>
      {p.for.length > 0 && (
        <div>
          {p.for.map((x) => (
            <Fact
              key={x.id}
              icon={TYPE_ICON[x.type]!}
              meta={[
                TYPE_NAME[x.type],
                ...p.warranties.filter((w) => w.assetId === x.id).map((w) => `${w.name}, to ${untilText(w)}`),
              ].join(' · ')}
              end={
                can && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Take off ${x.name}`}
                    onClick={() => void put(p.id, x.id, false)}
                  >
                    <X aria-hidden />
                  </button>
                )
              }
            >
              <ItemLink type={x.type} id={x.id}>
                {x.name}
              </ItemLink>
            </Fact>
          ))}
        </div>
      )}
      {p.for.length === 0 && (
        <p className="muted">
          Nothing in particular. For something with upkeep or a warranty, choose a car, house or stuff.
        </p>
      )}
      {linking && (
        <LinkPicker
          types={['auto', 'house', 'stuff']}
          onClose={() => setLinking(false)}
          onPick={(x) => put(p.id, x.id, true)}
        />
      )}
    </section>
  );
}
function Purchase({ id }: { id: string }) {
  const { search } = useLocation(),
    { tab: given = '' } = useParams(),
    { data: p, error } = useAction('purchases.get', { id }),
    me = useMe(),
    go = useDo(),
    nav = useNavigate(),
    can = me.access.purchases === 'all',
    sees = me.access.documents !== 'none',
    tab = ['links', ...(sees ? ['documents'] : [])].includes(given) ? given : 'overview',
    files = useAction('documents.tree', { for: { type: 'purchase', id } }, sees).data?.all,
    [open, setOpen] = useState<'edit' | 'delete' | null>(null);
  if (!p)
    return error ? (
      <>
        <Back to="/purchases">Purchases</Back>
        <Problem error={error} />
      </>
    ) : (
      <Loading />
    );
  const facts: [string, string, boolean?][] = [
    ['Category', p.category?.name ?? 'None'],
    ['Bought', fullDate(p.purchasedOn)],
    ['Price', money(p.priceCents)],
    ['Store', p.store || 'None'],
    ['Order number', p.orderNo || 'None', true],
  ];
  return (
    <>
      <Back to="/purchases">Purchases</Back>
      <div className="row" style={{ gap: 20 }}>
        <CategoryTile icon={p.category?.icon ?? 'package'} tint="rose" big />
        <div className="grow">
          <PageHead
            big
            title={p.item}
            sub={[p.store && `Bought at ${p.store}`, p.addedBy && `Added by ${p.addedBy}`].filter(Boolean).join(' · ')}
          >
            {can && (
              <button type="button" className="btn" onClick={() => setOpen('edit')}>
                <Pencil aria-hidden />
                Edit
              </button>
            )}
            <CloseLink to={{ pathname: '/purchases', search }} />
          </PageHead>
        </div>
      </div>
      <Folder
        label="Sections"
        value={tab}
        tabs={[
          ['overview', 'Overview'],
          ...(sees ? [['documents', `Documents${files ? ` (${files})` : ''}`]] : []),
          ['links', `Links${p.links.length ? ` (${p.links.length})` : ''}`],
        ].map(([t, name]) => ({
          id: t!,
          name: name!,
          to: `/purchases/${id}${t === 'overview' ? '' : `/${t}`}${search}`,
        }))}
      >
        {tab === 'documents' ? (
          <DocumentBrowser of={{ type: 'purchase', id }} hint="Drop the receipt, manual or photos" />
        ) : tab === 'links' ? (
          <SharedLinks of={{ type: 'purchase', id }} links={p.links} can={can} />
        ) : (
          <div className="stack">
            <section className="card pad stack">
              <h2>Details</h2>
              <dl className="facts-grid">
                {facts.map(([k, v, mono]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd className={mono && v !== 'None' ? 'mono' : ''}>{v}</dd>
                  </div>
                ))}
              </dl>
            </section>
            <WhatFor p={p} can={can} />
            {p.projects.length > 0 && (
              <section className="card pad stack sm">
                <h2>Projects it was for</h2>
                <div>
                  {p.projects.map((x) => (
                    <Fact key={x.id} icon={Layers}>
                      <ItemLink type="project" id={x.id}>
                        {x.name}
                      </ItemLink>
                    </Fact>
                  ))}
                </div>
              </section>
            )}
            <LinkedTasks tasks={p.tasks} link={{ type: 'purchase', id }} name={p.item} />
            <Notes value={p.notes} canEdit={can} save={(notes) => void go('purchases.update', { id, notes })} />
            {can && (
              <button type="button" className="link danger to-start" onClick={() => setOpen('delete')}>
                <Trash2 aria-hidden />
                Delete purchase
              </button>
            )}
          </div>
        )}
      </Folder>
      {open === 'edit' && <PurchaseForm id={id} initial={p} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          files={!!p.folder}
          title="Delete this purchase"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async (files) => {
            await nav('/purchases');
            await go('purchases.delete', { id, files }, 'Purchase deleted');
          }}
        >
          What it was for stays, with its warranties. So do its tasks.
        </Confirm>
      )}
    </>
  );
}
type Listed = ActionOutput<'purchases.list'>;
const OnFile = ({ yes }: { yes: boolean }) =>
  yes ? (
    <Badge tint="green" icon={Check}>
      On file
    </Badge>
  ) : (
    <Badge tint="amber" icon={ReceiptText}>
      Missing
    </Badge>
  );
const forWhat = (p: Listed['purchases'][number]): string => p.for.map((x) => x.name).join(', ');
/** One category's purchases. */
function Category({ c, purchases }: { c: Listed['categories'][number]; purchases: Listed['purchases'] }) {
  return (
    <section className="stack sm">
      <div className="row">
        <CategoryTile icon={c.icon} />
        <div className="grow">
          <SectionHead title={c.name} sub={`${plural(c.count, 'purchase')} · ${money(c.valueCents)}`} />
        </div>
      </div>
      <div className="card clip">
        <div className="table-wrap">
          <table className="adapt even-cols">
            <thead>
              <tr>
                <th>Item</th>
                <th>Bought</th>
                <th className="num">Price</th>
                <th>For</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody>
              {purchases.map((p) => (
                <tr key={p.id} className="go">
                  <td data-label="" className="lead">
                    <Link className="title" to={`/purchases/${p.id}`}>
                      {p.item}
                    </Link>
                    <span className="meta">{p.store}</span>
                  </td>
                  <td data-label="Bought">{fullDate(p.purchasedOn)}</td>
                  <td data-label="Price" className="num">
                    {money(p.priceCents)}
                  </td>
                  <td data-label="For">{forWhat(p) || <span className="muted">Nothing in particular</span>}</td>
                  <td data-label="Receipt">
                    <OnFile yes={p.hasReceipt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
/** `within` is the category chosen in the address, which opening one keeps. */
const PurchaseLine = ({ p, on, within }: { p: Listed['purchases'][number]; on: boolean; within: URLSearchParams }) => (
  <Link
    className="line"
    to={{ pathname: `/purchases/${p.id}`, search: String(within) }}
    aria-current={on ? 'true' : undefined}
  >
    {p.hasReceipt ? (
      <Receipt className="success" aria-label="Receipt on file" />
    ) : (
      <ReceiptText aria-label="No receipt" />
    )}
    <span className="title grow">{p.item}</span>
    {/* The thing it bought is often called the same. */}
    <span className="meta">{(forWhat(p) !== p.item && forWhat(p)) || p.store}</span>
    <span className="meta num">{p.priceCents === null ? '' : money(p.priceCents)}</span>
  </Link>
);
function purchaseColumns(
  categories: Listed['categories'],
  within: URLSearchParams,
): Column<Listed['purchases'][number]>[] {
  const of = (p: Listed['purchases'][number]) => categories.find((c) => c.id === p.categoryId);
  return [
    {
      name: 'Item',
      by: (p) => p.item,
      cell: (p) => (
        <Link className="title" to={{ pathname: `/purchases/${p.id}`, search: String(within) }}>
          {p.item}
        </Link>
      ),
    },
    { name: 'Category', by: (p) => of(p)?.name ?? null, cell: (p) => of(p)?.name },
    { name: 'Bought', by: (p) => p.purchasedOn, cell: (p) => fullDate(p.purchasedOn) },
    {
      name: 'Price',
      num: true,
      by: (p) => p.priceCents,
      cell: (p) => (p.priceCents === null ? '' : money(p.priceCents)),
    },
    { name: 'Store', by: (p) => p.store, cell: (p) => p.store },
    { name: 'For', by: forWhat, cell: forWhat },
    {
      name: 'Receipt',
      by: (p) => (p.hasReceipt ? 'On file' : 'Missing'),
      cell: (p) => <OnFile yes={p.hasReceipt} />,
    },
  ];
}
const STATUSES = [
  ['all', 'All'],
  ['no_receipt', 'No receipt'],
] as const;
export default function Purchases() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    [status, setStatus] = useState<(typeof STATUSES)[number][0]>('all'),
    [params, setParams] = useSearchParams(),
    asked = params.get('category') ?? '',
    // An address someone mistyped shows everything.
    category = /^(none|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(asked) ? asked : '',
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    wide = useWide(),
    [layout, setLayout] = useKept('purchases', LAYOUTS, 'list'),
    table = wide && layout === 'table' && !id,
    [adding, setAdding] = useState(false);
  const { pages, error, more } = useActionPages(
      'purchases.list',
      {
        status,
        ...(category ? { categoryId: category === 'none' ? null : category } : {}),
        ...(search ? { search } : {}),
      },
      (p) => p.purchases.length,
      { enabled: !id || wide, all: table },
    ),
    data = pages?.[0],
    purchases = pages?.flatMap((p) => p.purchases) ?? [],
    can = me.access.purchases === 'all';
  const gone = !!data && !!category && !data.categories.some((c) => (c.id ?? 'none') === category);
  useEffect(() => {
    if (gone) setParams({}, { replace: true });
  }, [gone]); // oxlint-disable-line react-hooks/exhaustive-deps -- only once a category turns out to be deleted
  const chosen = data?.categories.find((c) => (c.id ?? 'none') === category),
    groups = (data?.categories ?? [])
      .map((c) => ({ ...c, rows: purchases.filter((p) => p.categoryId === c.id) }))
      .filter((c) => c.rows.length);
  const waiting = error ? <Problem error={error} /> : <Loading />;
  const list = wide && !table,
    edit = me.member.role === 'owner' && (
      <Link className={list ? 'link' : 'btn'} to="/settings/purchase-categories">
        <Tag aria-hidden />
        Edit categories
      </Link>
    );
  const head = (
    <PageHead title="Purchases" second={!!id} sub="What was bought, for what, with the receipts">
      {!list && edit}
      {can && (
        <button type="button" className="btn primary" onClick={() => setAdding(true)}>
          <Plus aria-hidden />
          Add purchase
        </button>
      )}
    </PageHead>
  );
  const inCategory = (
    <Choose
      className="slim"
      label="Category"
      value={category}
      onChange={(v) => setParams(v ? { category: v } : {}, { replace: true })}
      options={[['', 'All categories'], ...(data?.categories ?? []).map((c) => [c.id ?? 'none', c.name] as const)]}
    />
  );
  const inStatus = (
    <select
      className="input slim"
      aria-label="Status"
      value={status}
      onChange={(e) => setStatus(e.target.value as typeof status)}
    >
      {STATUSES.map(([v, t]) => (
        <option key={v} value={v}>
          {v === 'all' ? 'Any status' : t}
        </option>
      ))}
    </select>
  );
  const find = <SearchBox label="Search, order numbers included" value={q} onChange={setQ} />;
  const none = (
    <Empty
      icon={Receipt}
      title={
        search || status !== 'all'
          ? 'No purchases match'
          : chosen?.id
            ? `Nothing in ${chosen.name} yet`
            : 'No purchases yet'
      }
    >
      Add things worth keeping a receipt for.
    </Empty>
  );
  const add = adding && (
    <PurchaseForm
      {...(chosen?.id ? { initial: { categoryId: chosen.id } } : {})}
      onClose={() => setAdding(false)}
      onMade={(made) => nav({ pathname: `/purchases/${made}`, search: String(params) })}
    />
  );
  let page: ReactNode;
  if (table)
    page = (
      <>
        {head}
        <div className="row wrap tools">
          <LayoutSwitch value={layout} onChange={setLayout} />
          {inCategory}
          {inStatus}
          {find}
        </div>
        {!data ? (
          waiting
        ) : purchases.length ? (
          <>
            {error && <Problem error={error} />}
            <SortTable label="Purchases" columns={purchaseColumns(data.categories, params)} rows={purchases} />
            {error && <ShowMore more={more} />}
          </>
        ) : (
          <div className="card">{none}</div>
        )}
      </>
    );
  else if (id || wide)
    page = (
      <Panes
        label="Purchases"
        open={id}
        alone
        head={
          <>
            {head}
            <div className="row pair">
              {inCategory}
              {inStatus}
            </div>
            <div className="row wrap between">
              <LayoutSwitch value={layout} onChange={setLayout} />
              {edit}
            </div>
            {find}
          </>
        }
        list={
          <>
            {data ? error && <Problem error={error} /> : waiting}
            {groups.map((c) => (
              <section key={c.id ?? 'none'}>
                <div className="line-head">
                  <h2>{c.name}</h2>
                  <span>{money(c.valueCents)}</span>
                </div>
                {c.rows.map((p) => (
                  <PurchaseLine key={p.id} p={p} on={p.id === id} within={params} />
                ))}
              </section>
            ))}
            {data && !groups.length && none}
            <ShowMore more={more} />
          </>
        }
        side={id && <PurchaseSide key={id} id={id} />}
      >
        {id ? <Purchase key={id} id={id} /> : <PurchasesOverview />}
      </Panes>
    );
  else if (!data) page = waiting;
  else
    page = (
      <>
        {head}
        <div className="card pad">
          <dl className="facts-grid two">
            {(
              [
                ['Purchases', data.total],
                ['Missing a receipt', data.totals.noReceipt],
                ['Tracked value', money(data.totals.valueCents)],
              ] as const
            ).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd className="figure">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="stack sm">
          {find}
          <div className="row wrap" style={{ minWidth: 0 }}>
            {inCategory}
            <div className="scroll-x" role="group" aria-label="Status">
              {STATUSES.map(([v, t]) => (
                <button
                  type="button"
                  key={v}
                  className="filter"
                  aria-pressed={status === v}
                  onClick={() => setStatus(v)}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
        </div>
        {groups.map((c) => (
          <Category key={c.id ?? 'none'} c={c} purchases={c.rows} />
        ))}
        {!groups.length && <div className="card">{none}</div>}
        <ShowMore more={more} />
      </>
    );
  // The form keeps its place whatever is behind it, so it isn't emptied when the window changes size.
  return (
    <>
      {page}
      {add}
    </>
  );
}

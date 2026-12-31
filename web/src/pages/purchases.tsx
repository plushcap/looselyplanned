import type { ActionInput, ActionOutput } from '@lp/server/api';
import {
  Check,
  Pencil,
  Phone,
  Plus,
  Receipt,
  ReceiptText,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Tag,
  TriangleAlert,
  Trash2,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useLocation, useParams, useSearchParams } from 'react-router';
import { DocumentBrowser } from '../documents-browser.tsx';
import { useAct, useAction, useActionPages, useDo, useMe } from '../lib/api.ts';
import { findContacts } from '../lib/choices.ts';
import { fullDate, money, plural } from '../lib/format.ts';
import { useKept, useWide } from '../lib/layout.ts';
import { CloseLink, LAYOUTS, LayoutSwitch, Panes, SortTable, type Column } from '../panes.tsx';
import { Choose } from '../picker.tsx';
import {
  Back,
  Badge,
  Confirm,
  Empty,
  Folder,
  FormDialog,
  Loading,
  PageHead,
  Problem,
  SearchBox,
  SectionHead,
  ShowMore,
  useSettled,
  type FieldSpec,
  type Values,
} from '../ui.tsx';
import { WebLinks } from '../kept.tsx';
import { PurchaseHouse, PurchaseIsHouse, placeField, placeFrom } from './house-cards.tsx';
import { Notes } from './projects.tsx';
import { CategoryTile } from './purchase-categories.tsx';
import { PurchaseSide, PurchasesOverview } from './purchases-overview.tsx';
import { LinkedTasks } from './tasks.tsx';

const Coverage = ({ c, days }: { c: string; days?: number | null }) =>
  c === 'covered' ? (
    <Badge tint="green" icon={Check}>
      Covered
    </Badge>
  ) : c === 'ends_soon' ? (
    <Badge tint="amber" icon={TriangleAlert}>
      Ends in {plural(days ?? 0, 'day')}
    </Badge>
  ) : (
    <Badge>{c === 'ended' ? 'Ended' : 'No warranty'}</Badge>
  );
const CODE_NAME = { orderNo: 'Order number', model: 'Model', serial: 'Serial number' };
function PurchaseForm({
  id,
  initial,
  onClose,
}: {
  id?: string;
  initial?: Record<string, unknown>;
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    me = useMe(),
    categories = useAction('purchases.list_categories', {}).data ?? [],
    houses = useAction('house.list', {}, !id).data ?? [];
  const property = (v: Values) => categories.find((c) => c.id === v['categoryId'])?.kind === 'property',
    item = (v: Values) => !property(v);
  const fields: FieldSpec[] = [
    {
      name: 'categoryId',
      label: 'Category',
      type: 'select',
      options: [['', 'No category'], ...categories.map((c) => [c.id, c.name] as const)],
    },
    { name: 'item', label: 'Item', required: true, max: 160, when: item },
    { name: 'item', label: 'Name', required: true, max: 160, placeholder: 'The lake house', when: property },
    { name: 'location', label: 'Where it is', max: 120, half: true, placeholder: 'Kitchen', when: item },
    { name: 'location', label: 'Address', max: 120, when: property },
    { name: 'store', label: 'Store', max: 120, half: true, when: item },
    { name: 'store', label: 'Bought from', max: 120, when: property },
    { name: 'purchasedOn', label: 'Bought', type: 'date', required: true, half: true },
    { name: 'priceCents', label: 'Price in dollars', type: 'money', half: true },
    // A property has none of these, but one already typed stays to be seen and cleared.
    ...(['orderNo', 'model', 'serial'] as const).map((name) => ({
      name,
      label: CODE_NAME[name],
      max: 100,
      half: true,
      when: (v: Values) => item(v) || !!v[name],
    })),
    // Once it is bought, its own card says where in the house it is.
    ...(id ? [] : placeField(houses, item)),
  ];
  return (
    <FormDialog
      title={id ? 'Edit purchase' : 'Add a purchase'}
      submit={id ? 'Save' : 'Add purchase'}
      onClose={() => onClose()}
      fields={fields}
      initial={{ purchasedOn: me.today, ...initial }}
      onSubmit={async (v) => {
        if (id) await act('purchases.update', { id, ...v });
        else {
          const r = await act('purchases.create', placeFrom(v, houses) as ActionInput<'purchases.create'>);
          onClose(r.id);
        }
      }}
    />
  );
}
type Warranty = ActionOutput<'purchases.get'>['warranties'][number];
function WarrantyForm({ purchaseId, w, onClose }: { purchaseId: string; w?: Warranty; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    { access } = useMe();
  return (
    <FormDialog
      title={w ? 'Edit warranty' : 'Add a warranty'}
      submit={w ? 'Save' : 'Add warranty'}
      onClose={onClose}
      initial={w ?? {}}
      intro={
        w && (
          <button
            type="button"
            className="link danger"
            onClick={() => void go('purchases.remove_warranty', { id: w.id }, 'Warranty removed').then(onClose)}
          >
            <Trash2 aria-hidden />
            Remove this warranty
          </button>
        )
      }
      fields={[
        { name: 'name', label: 'Coverage', required: true, max: 100, placeholder: 'Manufacturer, parts and labor' },
        { name: 'lengthMonths', label: 'Length in months', type: 'number', half: true },
        {
          name: 'coveredUntil',
          label: 'Covered until',
          type: 'date',
          half: true,
          required: !!w,
          ...(w ? {} : { help: 'Or leave it out, and the length counts from the purchase.' }),
        },
        { name: 'provider', label: 'Provider', max: 120, half: true },
        { name: 'planNo', label: 'Plan number', max: 100, half: true },
        {
          name: 'claimContactId',
          label: 'Who to call for a claim',
          type: 'pick',
          pick: {
            find: access.shared_contacts === 'none' && access.private_contacts === 'none' ? undefined : findContacts(),
            none: 'Nobody yet',
            current: w?.claimContactName,
          },
        },
      ]}
      onSubmit={({ coveredUntil, ...v }) => {
        const input = { ...v, ...(coveredUntil ? { coveredUntil } : {}) };
        return w
          ? act('purchases.update_warranty', { id: w.id, ...input })
          : act('purchases.add_warranty', { purchaseId, ...input } as ActionInput<'purchases.add_warranty'>);
      }}
    />
  );
}
function Purchase({ id }: { id: string }) {
  const { search } = useLocation(),
    { tab: given = '' } = useParams(),
    { data: p, error } = useAction('purchases.get', { id }),
    me = useMe(),
    go = useDo(),
    act = useAct(),
    nav = useNavigate(),
    can = me.access.purchases === 'all',
    sees = me.access.documents !== 'none',
    tab = ['warranty', 'links', ...(sees ? ['documents'] : [])].includes(given) ? given : 'overview',
    files = useAction('documents.tree', { for: { type: 'purchase', id } }, sees).data?.all,
    [open, setOpen] = useState<'edit' | 'delete' | 'warranty' | Warranty | null>(null);
  if (!p)
    return error ? (
      <>
        <Back to="/purchases">Purchases</Back>
        <Problem error={error} />
      </>
    ) : (
      <Loading />
    );
  const best = p.warranties.filter((w) => w.coverage !== 'ended').at(-1),
    claim = p.warranties.find((w) => w.coverage !== 'ended' && w.claimContactId);
  const property = p.category?.kind === 'property';
  const codes: [string, string, boolean?][] = [
    [CODE_NAME.orderNo, p.orderNo || 'None', true],
    [CODE_NAME.model, p.model || 'None', true],
    [CODE_NAME.serial, p.serial || 'None', true],
  ];
  const facts: [string, string, boolean?][] = [
    ['Category', p.category?.name ?? 'None'],
    ['Bought', fullDate(p.purchasedOn)],
    ['Price', money(p.priceCents)],
    ['Warranty', best ? `Covered to ${fullDate(best.coveredUntil)}` : p.warranties.length ? 'Ended' : 'None'],
    [property ? 'Bought from' : 'Store', p.store || 'None'],
    // A property has none of these, but one filed as something else before may.
    ...codes.filter(([, v]) => !property || v !== 'None'),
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
            sub={[
              p.location,
              p.store && `Bought ${property ? 'from' : 'at'} ${p.store}`,
              p.addedBy && `Added by ${p.addedBy}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            {can && (
              <button type="button" className="btn" onClick={() => setOpen('edit')}>
                <Pencil aria-hidden />
                Edit
              </button>
            )}
            {claim && (
              <Link className="btn primary" to={`/contacts/${claim.claimContactId}`}>
                <Phone aria-hidden />
                Start a claim
              </Link>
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
          ['warranty', `Warranty${p.warranties.length ? ` (${p.warranties.length})` : ''}`],
          ['links', `Links${p.links.length ? ` (${p.links.length})` : ''}`],
        ].map(([t, name]) => ({
          id: t!,
          name: name!,
          to: `/purchases/${id}${t === 'overview' ? '' : `/${t}`}${search}`,
        }))}
      >
        {tab === 'documents' ? (
          <DocumentBrowser
            of={{ type: 'purchase', id }}
            property={property}
            hint={property ? 'Drop closing papers, surveys or permits' : 'Drop the receipt, manual or photos'}
          />
        ) : tab === 'warranty' ? (
          <section className="card clip">
            <div className="row between wrap" style={{ padding: '14px 20px' }}>
              <div className="row">
                <h2>Warranty</h2>
                {best && (
                  <Badge tint="green" icon={Check}>
                    Covered to {fullDate(best.coveredUntil)}
                  </Badge>
                )}
              </div>
              {can && (
                <button type="button" className="link" onClick={() => setOpen('warranty')}>
                  <Plus aria-hidden />
                  Add warranty
                </button>
              )}
            </div>
            {p.warranties.length ? (
              <div className="table-wrap">
                <table className="adapt">
                  <thead>
                    <tr>
                      <th>Coverage</th>
                      <th>Length</th>
                      <th>Covered until</th>
                      <th>Status</th>
                      {can && (
                        <th>
                          <span className="sr">Change</span>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {p.warranties.map((w) => (
                      <tr key={w.id}>
                        <td data-label="" className="lead">
                          <span className="title">{w.name}</span>
                          <span className="meta">
                            {[
                              w.provider,
                              w.planNo && `Plan ${w.planNo}`,
                              w.claimContactName && `Claims: ${w.claimContactName}`,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </td>
                        <td data-label="Length" className="muted">
                          {w.lengthMonths
                            ? w.lengthMonths % 12
                              ? plural(w.lengthMonths, 'month')
                              : plural(w.lengthMonths / 12, 'year')
                            : 'Not given'}
                        </td>
                        <td data-label="Covered until">{fullDate(w.coveredUntil)}</td>
                        <td data-label="Status">
                          <Coverage c={w.coverage} days={w.daysLeft} />
                        </td>
                        {can && (
                          <td data-label="">
                            <button
                              type="button"
                              className="link"
                              aria-label={`Edit ${w.name}`}
                              onClick={() => setOpen(w)}
                            >
                              Edit
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted" style={{ padding: '0 20px 20px' }}>
                No warranty recorded.
              </p>
            )}
          </section>
        ) : tab === 'links' ? (
          <WebLinks links={p.links} can={can} save={(links) => act('purchases.update', { id, links })} />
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
            {p.isHome && <PurchaseIsHouse p={p} />}
            {!p.isHome && p.home && <PurchaseHouse p={p} homeId={p.home.id} can={can} />}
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
      {open === 'warranty' && <WarrantyForm purchaseId={id} onClose={() => setOpen(null)} />}
      {open && typeof open === 'object' && <WarrantyForm purchaseId={id} w={open} onClose={() => setOpen(null)} />}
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
          Its warranties go with it. Its tasks stay on your lists.
        </Confirm>
      )}
    </>
  );
}
type Listed = ActionOutput<'purchases.list'>;
const OnFile = ({ yes, late }: { yes: boolean; late?: boolean }) =>
  yes ? (
    <Badge tint="green" icon={Check}>
      On file
    </Badge>
  ) : late ? (
    <Badge tint="amber" icon={ReceiptText}>
      Missing
    </Badge>
  ) : (
    <Badge>Not added</Badge>
  );
/** One category's purchases. A property's row has who sold it and its closing papers in place of a serial and receipt. */
function Category({ c, purchases }: { c: Listed['categories'][number]; purchases: Listed['purchases'] }) {
  const property = c.kind === 'property',
    [code, papers] = property ? ['Bought from', 'Closing papers'] : ['Serial', 'Receipt'];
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
                <th>{property ? 'Property' : 'Item'}</th>
                <th>Bought</th>
                <th className="num">Price</th>
                <th>{code}</th>
                <th>Warranty</th>
                <th>{papers}</th>
              </tr>
            </thead>
            <tbody>
              {purchases.map((p) => (
                <tr key={p.id} className="go">
                  <td data-label="" className="lead">
                    <Link className="title" to={`/purchases/${p.id}`}>
                      {p.item}
                    </Link>
                    <span className="meta">{[!property && p.store, p.location].filter(Boolean).join(' · ')}</span>
                  </td>
                  <td data-label="Bought">{fullDate(p.purchasedOn)}</td>
                  <td data-label="Price" className="num">
                    {money(p.priceCents)}
                  </td>
                  <td data-label={code} className={property ? '' : 'mono'}>
                    {(property ? p.store : p.serialLast4) || 'None'}
                  </td>
                  <td data-label="Warranty">
                    <Coverage c={p.coverage} days={p.daysLeft} />
                  </td>
                  <td data-label={papers}>
                    {property ? <OnFile yes={p.hasClosingPapers} /> : <OnFile yes={p.hasReceipt} late />}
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
    {p.coverage === 'covered' ? (
      <ShieldCheck className="success" aria-label="Covered" />
    ) : p.coverage === 'ends_soon' ? (
      <ShieldAlert className="warning" aria-label="Ends soon" />
    ) : (
      <Shield aria-label={p.coverage === 'ended' ? 'Warranty ended' : 'No warranty'} />
    )}
    <span className="title grow">{p.item}</span>
    <span className={`meta ${p.coverage === 'ends_soon' ? 'warning' : ''}`}>
      {p.coverage === 'ends_soon' ? `${plural(p.daysLeft ?? 0, 'day')} left` : p.location}
    </span>
    <span className="meta num">{p.priceCents === null ? '' : money(p.priceCents)}</span>
  </Link>
);
function purchaseColumns(
  categories: Listed['categories'],
  within: URLSearchParams,
): Column<Listed['purchases'][number]>[] {
  const of = (p: Listed['purchases'][number]) => categories.find((c) => c.id === p.categoryId),
    property = (p: Listed['purchases'][number]) => of(p)?.kind === 'property';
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
    { name: 'Where', by: (p) => p.location, cell: (p) => p.location },
    { name: 'Serial', by: (p) => p.serialLast4, cell: (p) => <span className="mono">{p.serialLast4}</span> },
    { name: 'Warranty', by: (p) => p.coveredUntil, cell: (p) => <Coverage c={p.coverage} days={p.daysLeft} /> },
    {
      name: 'Papers',
      by: (p) => ((property(p) ? p.hasClosingPapers : p.hasReceipt) ? 'On file' : 'Missing'),
      cell: (p) => (property(p) ? <OnFile yes={p.hasClosingPapers} /> : <OnFile yes={p.hasReceipt} late />),
    },
  ];
}
const STATUSES = [
  ['all', 'All'],
  ['covered', 'Covered'],
  ['ends_soon', 'Ends soon'],
  ['ended', 'Ended'],
  ['no_receipt', 'No receipt'],
] as const;
export default function Purchases() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    [status, setStatus] = useState<'all' | 'covered' | 'ends_soon' | 'ended' | 'no_receipt'>('all'),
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
    <PageHead title="Purchases" second={!!id} sub="Receipts, papers and warranties in one place">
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
  const find = <SearchBox label="Search, serial numbers included" value={q} onChange={setQ} />;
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
      {chosen?.kind === 'property'
        ? 'Add a home or land, and keep its closing papers, deed and inspections with it.'
        : 'Add things worth keeping a receipt for.'}
    </Empty>
  );
  const add = adding && (
    <PurchaseForm
      {...(chosen?.id ? { initial: { categoryId: chosen.id } } : {})}
      onClose={(made) => {
        setAdding(false);
        if (made) void nav({ pathname: `/purchases/${made}`, search: String(params) });
      }}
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
                ['Under warranty', data.totals.underWarranty],
                ['Ending soon', data.totals.endsSoon],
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

import type { ActionInput, ActionOutput } from '@lp/server/api';
import { Check, Pencil, Phone, Plus, Receipt, ReceiptText, TriangleAlert, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ItemFiles } from '../files.tsx';
import { useAct, useAction, useActionPages, useDo, useMe } from '../lib/api.ts';
import { fullDate, money, plural } from '../lib/format.ts';
import {
  Back,
  Badge,
  Confirm,
  Empty,
  FormDialog,
  Loading,
  PageHead,
  Problem,
  SearchBox,
  ShowMore,
  Tile,
  useSettled,
  type FieldSpec,
} from '../ui.tsx';
import { Notes } from './projects.tsx';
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
    me = useMe();
  const fields: FieldSpec[] = [
    { name: 'item', label: 'Item', required: true, max: 160 },
    { name: 'type', label: 'Type', max: 40, half: true, placeholder: 'Appliance' },
    { name: 'location', label: 'Where it is', max: 120, half: true, placeholder: 'Kitchen' },
    { name: 'store', label: 'Store', max: 120, half: true },
    { name: 'orderNo', label: 'Order number', max: 100, half: true },
    { name: 'purchasedOn', label: 'Bought', type: 'date', required: true, half: true },
    { name: 'priceCents', label: 'Price in dollars', type: 'money', half: true },
    { name: 'model', label: 'Model', max: 100, half: true },
    { name: 'serial', label: 'Serial number', max: 100, half: true },
  ];
  return (
    <FormDialog
      title={id ? 'Edit purchase' : 'Add a purchase'}
      submit={id ? 'Save' : 'Add purchase'}
      onClose={() => onClose()}
      fields={fields}
      initial={initial ?? { purchasedOn: me.today }}
      onSubmit={async (v) => {
        if (id) await act('purchases.update', { id, ...v });
        else {
          const r = await act('purchases.create', v as ActionInput<'purchases.create'>);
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
    contacts = useAction('contacts.list', { limit: 200 }).data?.contacts ?? [];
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
          type: 'select',
          options: [['', 'Nobody yet'], ...contacts.map((c) => [c.id, c.displayName] as const)],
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
  const { data: p, error } = useAction('purchases.get', { id }),
    me = useMe(),
    go = useDo(),
    nav = useNavigate(),
    can = me.access.purchases === 'all',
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
  const facts: [string, string, boolean?][] = [
    ['Bought', fullDate(p.purchasedOn)],
    ['Price', money(p.priceCents)],
    ['Store', p.store || 'None'],
    ['Order number', p.orderNo || 'None', true],
    ['Model', p.model || 'None', true],
    ['Serial number', p.serial || 'None', true],
  ];
  return (
    <>
      <Back to="/purchases">Purchases</Back>
      <div className="row" style={{ gap: 20 }}>
        <Tile icon={Receipt} tint="rose" big />
        <div className="grow">
          <PageHead
            big
            title={p.item}
            sub={[p.location, p.store && `Bought at ${p.store}`, p.addedBy && `Added by ${p.addedBy}`]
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
          </PageHead>
        </div>
      </div>
      <div className="split">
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
          <LinkedTasks tasks={p.tasks} link={{ type: 'purchase', id }} name={p.item} />
          <Notes value={p.notes} canEdit={can} save={(notes) => void go('purchases.update', { id, notes })} />
        </div>
        <div className="stack">
          <ItemFiles
            kinds
            of={{ type: 'purchase', id }}
            folder={p.folder}
            root="Purchases"
            hint="Drop receipts, warranty cards or photos"
          />
          {can && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete purchase
            </button>
          )}
        </div>
      </div>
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
export default function Purchases() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    [status, setStatus] = useState<'all' | 'covered' | 'ends_soon' | 'ended' | 'no_receipt'>('all'),
    [type, setType] = useState(''),
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    [adding, setAdding] = useState(false);
  const { pages, error, more } = useActionPages(
      'purchases.list',
      { status, ...(type ? { type } : {}), ...(search ? { search } : {}) },
      (p) => p.purchases.length,
      !id,
    ),
    data = pages?.[0],
    purchases = pages?.flatMap((p) => p.purchases) ?? [];
  if (id) return <Purchase key={id} id={id} />;
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  return (
    <>
      <PageHead title="Purchases" sub="Receipts, serial numbers and warranties in one place">
        {me.access.purchases === 'all' && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add purchase
          </button>
        )}
      </PageHead>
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
        <SearchBox label="Search, serial numbers included" value={q} onChange={setQ} />
        <div className="scroll-x" role="group" aria-label="Status">
          {(
            [
              ['all', 'All'],
              ['covered', 'Covered'],
              ['ends_soon', 'Ends soon'],
              ['ended', 'Ended'],
              ['no_receipt', 'No receipt'],
            ] as const
          ).map(([v, t]) => (
            <button type="button" key={v} className="filter" aria-pressed={status === v} onClick={() => setStatus(v)}>
              {t}
            </button>
          ))}
        </div>
        {data.types.filter(Boolean).length > 0 && (
          <label className="row">
            <span className="muted">Type</span>
            <select className="input slim" value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">Any</option>
              {data.types.filter(Boolean).map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="card clip">
        {purchases.length ? (
          <div className="table-wrap">
            <table className="adapt">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Bought</th>
                  <th className="num">Price</th>
                  <th>Serial</th>
                  <th>Warranty</th>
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
                      <span className="meta">{[p.store, p.location].filter(Boolean).join(' · ')}</span>
                    </td>
                    <td data-label="Bought">{fullDate(p.purchasedOn)}</td>
                    <td data-label="Price" className="num">
                      {money(p.priceCents)}
                    </td>
                    <td data-label="Serial" className="mono">
                      {p.serialLast4 || 'None'}
                    </td>
                    <td data-label="Warranty">
                      <Coverage c={p.coverage} days={p.daysLeft} />
                    </td>
                    <td data-label="Receipt">
                      {p.hasReceipt ? (
                        <Badge tint="green" icon={Check}>
                          On file
                        </Badge>
                      ) : (
                        <Badge tint="amber" icon={ReceiptText}>
                          Missing
                        </Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon={Receipt} title={search || type || status !== 'all' ? 'No purchases match' : 'No purchases yet'}>
            Add things worth keeping a receipt for.
          </Empty>
        )}
      </div>
      <ShowMore more={more} />
      {adding && (
        <PurchaseForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(`/purchases/${made}`);
          }}
        />
      )}
    </>
  );
}

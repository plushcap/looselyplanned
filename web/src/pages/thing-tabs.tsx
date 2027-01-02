import type { ActionInput } from '@lp/server/api';
import { ASSET_PATHS, costOf, mi } from '@lp/shared';
import { Camera, Check, Link2, Receipt, ShieldCheck, Trash2, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { AddButton, None, Rows } from '../kept.tsx';
import { call, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { findContacts } from '../lib/choices.ts';
import { fullDate, money, plural } from '../lib/format.ts';
import { useThings, type Coverage, type Thing, type Warranty } from '../lib/things.ts';
import { LANDSCAPE, PhotoCrop } from '../photo-crop.tsx';
import { Badge, Confirm, FormDialog, PageHead, SectionHead } from '../ui.tsx';
import { LinkPicker } from './tasks.tsx';

// What was bought for a car, a house or other stuff, and what its warranties cover: the same tabs on all three.

export const CoverageBadge = ({ c, days, miles }: { c: Coverage; days?: number | null; miles?: number | null }) =>
  c === 'covered' ? (
    <Badge tint="green" icon={Check}>
      Covered
    </Badge>
  ) : c === 'ends_soon' ? (
    <Badge tint="amber" icon={TriangleAlert}>
      {typeof days === 'number' && days <= 90
        ? `Ends in ${plural(days, 'day')}`
        : typeof miles === 'number'
          ? `Ends in ${mi(miles)}`
          : 'Ends soon'}
    </Badge>
  ) : (
    <Badge>{c === 'ended' ? 'Ended' : 'No warranty'}</Badge>
  );
/** When a warranty ends: "March 4, 2027 or 60,000 mi". */
export const untilText = (w: Pick<Warranty, 'coveredUntil' | 'endsMiles'>): string =>
  [w.coveredUntil && fullDate(w.coveredUntil), w.endsMiles !== null && mi(w.endsMiles)].filter(Boolean).join(' or ');

function WarrantyForm({ s, w, onClose }: { s: Thing; w?: Warranty; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    { access } = useMe(),
    car = s.kind === 'auto';
  return (
    <FormDialog
      title={w ? 'Edit warranty' : 'Add a warranty'}
      submit={w ? 'Save' : 'Add warranty'}
      onClose={onClose}
      initial={w ?? {}}
      intro={
        w ? (
          <button
            type="button"
            className="link danger"
            onClick={() => void go('warranties.remove', { id: w.id }, 'Warranty removed').then(onClose)}
          >
            <Trash2 aria-hidden />
            Remove this warranty
          </button>
        ) : (
          car && 'Give a date, a mileage, or both. It ends at whichever comes first.'
        )
      }
      fields={[
        { name: 'name', label: 'Coverage', required: true, max: 100, placeholder: 'Manufacturer, parts and labor' },
        {
          name: 'coveredUntil',
          label: 'Covered until',
          type: 'date',
          half: true,
          required: !car && !!w,
          ...(!w && s.purchases.length ? { help: 'Or give its length, and choose the purchase it counts from.' } : {}),
        },
        ...(car ? [{ name: 'endsMiles', label: 'Or until this mileage', type: 'number', half: true } as const] : []),
        { name: 'lengthMonths', label: 'Length in months', type: 'number', half: true },
        {
          name: 'purchaseId',
          label: 'Came with this purchase',
          type: 'select',
          half: true,
          options: [
            ['', 'None'],
            ...s.purchases.map((p) => [p.id, `${p.name}, ${fullDate(p.purchasedOn)}`] as const),
            // The one it came with may not be for this any more.
            ...(w?.purchaseId && !s.purchases.some((p) => p.id === w.purchaseId)
              ? [[w.purchaseId, w.purchaseName ?? 'A purchase'] as const]
              : []),
          ],
        },
        { name: 'provider', label: 'Provider', max: 120, half: true },
        { name: 'planNo', label: 'Plan number', max: 100, half: true },
        {
          name: 'claimContactId',
          label: 'Who to call for a claim',
          type: 'pick',
          pick: {
            find: access.shared_contacts === 'none' ? undefined : findContacts(),
            none: 'Nobody yet',
            current: w?.claimContactName,
          },
        },
      ]}
      onSubmit={({ coveredUntil, ...v }) => {
        const input = { ...v, ...(coveredUntil || w ? { coveredUntil: coveredUntil ?? null } : {}) };
        return w
          ? act('warranties.update', { id: w.id, ...input } as ActionInput<'warranties.update'>)
          : act('warranties.add', { assetId: s.id, ...input } as ActionInput<'warranties.add'>);
      }}
    />
  );
}
/** The Warranty tab. */
export function Warranties({ s, can }: { s: Thing; can: boolean }) {
  const [open, setOpen] = useState<'add' | Warranty | null>(null),
    seesPurchases = useMe().access.purchases !== 'none';
  return (
    <>
      <SectionHead
        title="Warranty"
        sub={
          s.kind === 'auto' ? 'Each ends by date or miles, whichever comes first' : 'What is covered, and until when'
        }
      >
        {can && <AddButton onClick={() => setOpen('add')}>Add warranty</AddButton>}
      </SectionHead>
      {s.warranties.length ? (
        <Rows of={['Coverage', 'Length', 'Covered until', 'Status', ...(can ? ['~Change'] : [])]}>
          {s.warranties.map((w) => (
            <tr key={w.id}>
              <td data-label="" className="lead">
                <span className="title">{w.name}</span>
                <span className="meta">
                  {[w.provider, w.planNo && `Plan ${w.planNo}`].filter(Boolean).join(' · ')}
                  {w.claimContactId && (
                    <>
                      {(w.provider || w.planNo) && ' · '}Claims:{' '}
                      <Link className="inline-link" to={`/contacts/${w.claimContactId}`}>
                        {w.claimContactName}
                      </Link>
                    </>
                  )}
                </span>
                {w.purchaseId && (
                  <span className="meta">
                    From{' '}
                    {seesPurchases ? (
                      <Link className="inline-link" to={`/purchases/${w.purchaseId}`}>
                        {w.purchaseName}
                      </Link>
                    ) : (
                      w.purchaseName
                    )}
                  </span>
                )}
              </td>
              <td data-label="Length" className="muted">
                {w.lengthMonths
                  ? w.lengthMonths % 12
                    ? plural(w.lengthMonths, 'month')
                    : plural(w.lengthMonths / 12, 'year')
                  : 'Not given'}
              </td>
              <td data-label="Covered until">{untilText(w)}</td>
              <td data-label="Status">
                <CoverageBadge c={w.coverage} days={w.daysLeft} miles={w.milesLeft} />
              </td>
              {can && (
                <td data-label="">
                  <button type="button" className="link" aria-label={`Edit ${w.name}`} onClick={() => setOpen(w)}>
                    Edit
                  </button>
                </td>
              )}
            </tr>
          ))}
        </Rows>
      ) : (
        <None icon={ShieldCheck} title="No warranty yet">
          Add what is covered and who to call, and be reminded before it ends.
        </None>
      )}
      {open && <WarrantyForm s={s} {...(open === 'add' ? {} : { w: open })} onClose={() => setOpen(null)} />}
    </>
  );
}

/** The photo of one, or a drawing until there is one. Its version is in the address, so a new one shows at once. */
export const ThingPhoto = ({
  s,
  icon: Icon,
  small,
  alt = '',
}: {
  s: { id: string; photo: string | null };
  icon: LucideIcon;
  small?: boolean;
  alt?: string;
}) =>
  s.photo ? (
    <img src={`/api/assets/${s.id}/photo?${small ? 'size=small&' : ''}v=${s.photo}`} alt={alt} />
  ) : (
    <Icon aria-hidden />
  );
/** The top of a page of one: its photo, which can be changed here, and its name with what can be done. */
export function ThingHead({
  s,
  icon,
  sub,
  can,
  inside,
  children,
}: {
  s: Thing;
  icon: LucideIcon;
  sub: string;
  can: boolean;
  /** Something in it is open, which has the room. */
  inside?: boolean;
  children: ReactNode;
}) {
  const act = useAct(),
    [picked, setPicked] = useState<File | null>(null),
    says = s.photo ? 'Change the photo' : 'Add a photo';
  return (
    <div className={`car-head ${inside ? 'inside' : ''}`}>
      <span className="car-photo">
        <ThingPhoto s={s} icon={icon} alt={s.name} />
        {can && (
          <label className="icon-btn" title={says}>
            <Camera aria-hidden />
            <span className="sr">{says}</span>
            <input
              className="sr"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) setPicked(f);
              }}
            />
          </label>
        )}
      </span>
      <div className="grow">
        <PageHead big title={s.name} sub={sub}>
          {children}
        </PageHead>
      </div>
      {picked && (
        <PhotoCrop
          file={picked}
          shape={LANDSCAPE}
          onClose={() => setPicked(null)}
          onSave={(imageBase64) => act(SET_PHOTO[s.kind], { id: s.id, imageBase64 })}
        />
      )}
    </div>
  );
}
const SET_PHOTO = { auto: 'autos.set_photo', house: 'house.set_photo', stuff: 'stuff.set_photo' } as const;
/** What stands over the fields when one is changed: its photo taken off, or all of it deleted. */
export function EditIntro({ s, name, onDelete }: { s: Thing; name: string; onDelete: () => void }) {
  const go = useDo();
  return (
    <span className="row wrap">
      {s.photo && (
        <button
          type="button"
          className="link"
          onClick={() => void go(SET_PHOTO[s.kind], { id: s.id, imageBase64: null }, 'Photo removed')}
        >
          Remove photo
        </button>
      )}
      <button type="button" className="link danger" onClick={onDelete}>
        <Trash2 aria-hidden />
        Delete {name}
      </button>
    </span>
  );
}

const DELETE = { auto: 'autos.delete', house: 'house.delete', stuff: 'stuff.delete' } as const;
/** Asks before one goes, saying what goes with it. */
export function DeleteThing({
  s,
  name = s.name,
  onClose,
  children,
}: {
  s: Thing;
  name?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const go = useDo(),
    nav = useNavigate(),
    { access } = useMe();
  return (
    <Confirm
      title={`Delete ${name}`}
      action="Delete"
      files={access.documents !== 'none'}
      onClose={() => onClose()}
      onConfirm={async (files) => {
        await nav(ASSET_PATHS[s.kind]);
        await go(DELETE[s.kind], { id: s.id, files }, `${s.name} deleted`);
      }}
    >
      {children}
    </Confirm>
  );
}

export function PurchaseForm({
  id,
  initial,
  onClose,
  onMade,
}: {
  id?: string;
  initial?: Record<string, unknown>;
  onClose: () => void;
  onMade?: (id: string) => Promise<unknown> | void;
}) {
  const act = useAct(),
    me = useMe(),
    categories = useAction('purchases.list_categories', {}).data ?? [],
    given = initial?.['assetIds'] as string[] | undefined,
    asks = !id && !given,
    all = useThings({ auto: asks, house: asks, stuff: asks }),
    things = [...all.houses, ...all.cars, ...all.stuff].map((x) => [x.id, x.name] as const);
  return (
    <FormDialog
      title={id ? 'Edit purchase' : 'Add a purchase'}
      submit={id ? 'Save' : 'Add purchase'}
      onClose={onClose}
      fields={[
        { name: 'item', label: 'What was bought', required: true, max: 160 },
        // A bought one's page has all it was for.
        ...(id || given || !things.length
          ? []
          : ([
              {
                name: 'for',
                label: 'What it was for',
                type: 'select',
                half: true,
                options: [['', 'Nothing in particular'], ...things],
                help: 'It shows there too, and counts in what that cost.',
              },
            ] as const)),
        {
          name: 'categoryId',
          label: 'Category',
          type: 'select',
          half: true,
          options: [['', 'No category'], ...categories.map((c) => [c.id, c.name] as const)],
        },
        { name: 'store', label: 'Store', max: 120, half: true },
        { name: 'purchasedOn', label: 'Bought', type: 'date', required: true, half: true },
        { name: 'priceCents', label: 'Price in dollars', type: 'money', half: true },
        { name: 'orderNo', label: 'Order number', max: 100, half: true },
      ]}
      initial={{ purchasedOn: me.today, ...initial }}
      onSubmit={async ({ for: one, ...v }) => {
        if (id) {
          await act('purchases.update', { id, ...v });
          return;
        }
        const assetIds = given ?? (one ? [String(one)] : []),
          r = await act('purchases.create', {
            ...v,
            ...(assetIds.length ? { assetIds } : {}),
          } as ActionInput<'purchases.create'>);
        await onMade?.(r.id);
      }}
    />
  );
}
interface Bought {
  id: string;
  name: string;
  priceCents: number | null;
  store?: string;
  purchasedOn?: string;
  hasReceipt?: boolean;
  tasks?: { id: string; name: string }[];
}
/** What was bought for something, with the total, and ways to add to it. */
export function Purchases({
  bought,
  can,
  assetId,
  add,
  remove,
  kept = () => true,
  sub,
  children,
}: {
  bought: Bought[];
  can: boolean;
  /** What a new one is for. */
  assetId?: string | undefined;
  /** Puts one here that was there already, or that was just added. */
  add: (purchaseId: string, isNew: boolean) => Promise<unknown>;
  remove?: (purchaseId: string) => Promise<unknown>;
  /** Whether one is here itself, and so can be taken off. */
  kept?: (p: Bought) => boolean;
  sub?: string;
  children?: ReactNode;
}) {
  const { access } = useMe(),
    [open, setOpen] = useState<'add' | 'find' | null>(null),
    sees = access.purchases !== 'none',
    priced = bought.filter((p) => p.priceCents !== null),
    dated = bought.some((p) => p.purchasedOn),
    takes = can && sees && !!remove;
  return (
    <div className="stack">
      <SectionHead
        title="Purchases"
        sub={
          priced.length
            ? `${plural(bought.length, 'purchase')} · ${money(priced.reduce((n, p) => n + p.priceCents!, 0))} in all`
            : (sub ?? 'What was bought for it, and what that cost')
        }
      >
        {can && sees && (
          <span className="row wrap">
            <button type="button" className="btn" onClick={() => setOpen('find')}>
              <Link2 aria-hidden />
              Use a saved purchase
            </button>
            {access.purchases === 'all' && <AddButton onClick={() => setOpen('add')}>Add purchase</AddButton>}
          </span>
        )}
      </SectionHead>
      {children}
      {bought.length ? (
        <Rows of={['What', ...(dated ? ['Bought', 'Receipt'] : []), 'Price#', ...(takes ? ['~Change'] : [])]}>
          {bought.map((p) => (
            <tr key={p.id} className={sees ? 'go' : ''}>
              <td data-label="" className="lead">
                {sees ? (
                  <Link className="title" to={`/purchases/${p.id}`}>
                    {p.name}
                  </Link>
                ) : (
                  <span className="title">{p.name}</span>
                )}
                <span className="meta">
                  {[p.store, p.tasks?.length && `For ${p.tasks.map((t) => t.name).join(', ')}`]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </td>
              {dated && (
                <>
                  <td data-label="Bought">{p.purchasedOn ? fullDate(p.purchasedOn) : ''}</td>
                  <td data-label="Receipt">
                    {p.hasReceipt === undefined ? '' : p.hasReceipt ? 'On file' : <span className="muted">None</span>}
                  </td>
                </>
              )}
              <td data-label="Price" className="num">
                {p.priceCents === null ? <span className="muted">Not given</span> : money(p.priceCents)}
              </td>
              {takes && (
                <td data-label="">
                  {kept(p) && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Take off ${p.name}`}
                      onClick={() => void remove(p.id)}
                    >
                      <X aria-hidden />
                    </button>
                  )}
                </td>
              )}
            </tr>
          ))}
        </Rows>
      ) : (
        <None icon={Receipt} title="Nothing bought for it yet">
          Add what you buy for it, with the receipt.
        </None>
      )}
      {open === 'add' && (
        <PurchaseForm
          initial={{ assetIds: assetId ? [assetId] : [] }}
          onClose={() => setOpen(null)}
          onMade={(id) => add(id, true)}
        />
      )}
      {open === 'find' && (
        <LinkPicker types={['purchase']} onClose={() => setOpen(null)} onPick={(p) => add(p.id, false)} />
      )}
    </div>
  );
}
/** Says that a purchase was for something, or wasn't, and leaves what else it was for. */
export function useFor() {
  const go = useDo();
  return async (purchaseId: string, assetId: string, on: boolean, said?: string) => {
    const was = await call('purchases.get', { id: purchaseId }, true),
      rest = was.for.map((x) => x.id).filter((x) => x !== assetId);
    await go('purchases.update', { id: purchaseId, assetIds: on ? [...rest, assetId] : rest }, said);
  };
}
/** The Purchases tab of a car, a house or other stuff. */
export function BoughtFor({ s, can }: { s: Thing; can: boolean }) {
  const put = useFor(),
    { access } = useMe(),
    typed = costOf(
      s.history.map((h) =>
        h.purchases.some((p) => p.priceCents !== null) ? { ...h, costCents: 0, purchases: [] } : h,
      ),
    );
  return (
    <Purchases
      bought={s.purchases}
      can={can && access.purchases === 'all'}
      assetId={s.id}
      // A new one says what it is for as it is added.
      add={async (id, isNew) => isNew || put(id, s.id, true)}
      remove={(id) => put(id, s.id, false, 'Taken off. It’s still in Purchases')}
    >
      {typed > 0 && (
        <p className="meta">
          Another {money(typed)} is typed in the history with no purchase: {money(s.spentCents)} in all.
        </p>
      )}
    </Purchases>
  );
}

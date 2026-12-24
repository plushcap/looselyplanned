import type { ActionInput } from '@lp/server/api';
import { PURCHASE_ICONS, type PurchaseIcon } from '@lp/shared';
import {
  Baby,
  Bike,
  Car,
  Dumbbell,
  Gem,
  House,
  Laptop,
  Music,
  Package,
  PawPrint,
  Plus,
  Refrigerator,
  Sailboat,
  Shirt,
  Sofa,
  Trees,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useAct, useAction, useDo } from '../lib/api.ts';
import { plural } from '../lib/format.ts';
import {
  Empty,
  FormDialog,
  Loading,
  Problem,
  RankedList,
  SectionHead,
  Tile,
  type FieldSpec,
  type Tint,
} from '../ui.tsx';

const ICONS: Record<PurchaseIcon, readonly [LucideIcon, string]> = {
  package: [Package, 'Box'],
  house: [House, 'House'],
  car: [Car, 'Car'],
  refrigerator: [Refrigerator, 'Refrigerator'],
  laptop: [Laptop, 'Laptop'],
  sofa: [Sofa, 'Sofa'],
  wrench: [Wrench, 'Wrench'],
  trees: [Trees, 'Trees'],
  sailboat: [Sailboat, 'Boat'],
  bike: [Bike, 'Bike'],
  dumbbell: [Dumbbell, 'Dumbbell'],
  music: [Music, 'Music'],
  gem: [Gem, 'Gem'],
  shirt: [Shirt, 'Shirt'],
  baby: [Baby, 'Baby'],
  'paw-print': [PawPrint, 'Paw print'],
};
export const categoryIcon = (icon: string): LucideIcon => ICONS[icon as PurchaseIcon]?.[0] ?? Package;
export const CategoryTile = ({ icon, tint, big }: { icon: string; tint?: Tint; big?: boolean }) => (
  <Tile icon={categoryIcon(icon)} {...(tint ? { tint } : {})} {...(big ? { big } : {})} />
);

const FIELDS: FieldSpec[] = [
  { name: 'name', label: 'Name', required: true, max: 40, placeholder: 'Musical instruments' },
  { name: 'icon', label: 'Icon', type: 'select', options: PURCHASE_ICONS.map((i) => [i, ICONS[i][1]]) },
  {
    name: 'kind',
    label: 'What goes in it',
    type: 'select',
    options: [
      ['item', 'Things, with a receipt and serial number'],
      ['property', 'Homes or land, with an address and closing papers'],
    ],
  },
];
/** Settings › Purchase categories: the Owner's. */
export default function PurchaseCategories() {
  const { data, error } = useAction('purchases.list_categories', {}),
    act = useAct(),
    go = useDo(),
    [open, setOpen] = useState<'add' | { id: string; mode: 'edit' | 'delete' } | null>(null);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const it = open && typeof open === 'object' ? data.find((c) => c.id === open.id) : undefined,
    mode = open && typeof open === 'object' ? open.mode : null,
    close = () => setOpen(null);
  return (
    <>
      <section className="stack">
        <SectionHead title="Purchase categories" sub="The Purchases page is grouped by these, in this order.">
          <button type="button" className="btn primary" onClick={() => setOpen('add')}>
            <Plus aria-hidden />
            Add category
          </button>
        </SectionHead>
        {data.length ? (
          <RankedList
            items={data}
            can
            mayEmpty
            icon={(c) => <CategoryTile icon={c.icon} />}
            meta={(c) => `${plural(c.purchases, 'purchase')}${c.kind === 'property' ? ' · Homes or land' : ''}`}
            onMove={(id, after) => void go('purchases.rank_category', { id, after })}
            onEdit={(id) => setOpen({ id, mode: 'edit' })}
            onDelete={(id) => setOpen({ id, mode: 'delete' })}
          />
        ) : (
          <div className="card">
            <Empty icon={Package} title="No categories">
              Purchases show in one list until you add some.
            </Empty>
          </div>
        )}
      </section>
      {open === 'add' && (
        <FormDialog
          narrow
          title="Add a category"
          submit="Add"
          onClose={close}
          fields={FIELDS}
          onSubmit={(v) => act('purchases.create_category', v as ActionInput<'purchases.create_category'>)}
        />
      )}
      {it && mode === 'edit' && (
        <FormDialog
          narrow
          title="Edit category"
          submit="Save"
          initial={it}
          onClose={close}
          fields={FIELDS}
          onSubmit={(v) => act('purchases.update_category', { id: it.id, ...v })}
        />
      )}
      {it && mode === 'delete' && (
        <FormDialog
          narrow
          title={`Delete ${it.name}`}
          submit="Delete"
          onClose={close}
          fields={[
            {
              name: 'moveTo',
              label: 'Move its purchases to',
              type: 'select',
              options: [['', 'No category'], ...data.filter((c) => c.id !== it.id).map((c) => [c.id, c.name] as const)],
            },
          ]}
          onSubmit={(v) => act('purchases.delete_category', { id: it.id, moveTo: v['moveTo'] })}
        />
      )}
    </>
  );
}

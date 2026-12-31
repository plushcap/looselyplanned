import type { ActionInput } from '@lp/server/api';
import { withScheme, type RoutineState } from '@lp/shared';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CirclePlay,
  Clock,
  ExternalLink,
  Link2,
  Paperclip,
  Pencil,
  Plus,
  Ruler,
  ShoppingCart,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { call, errorText, useAct, useAction, useDo } from './lib/api.ts';
import { isVideo, siteOf, type Car } from './lib/autos.ts';
import { changed } from './lib/changed.ts';
import { NEW } from './lib/choices.ts';
import { fromCents, money, plural, toCents } from './lib/format.ts';
import { WHOLE, type House } from './lib/house.ts';
import { Fact } from './panes.tsx';
import {
  Badge,
  Confirm,
  Empty,
  FormDialog,
  moved,
  Problem,
  Ranked,
  SectionHead,
  toast,
  type FieldSpec,
} from './ui.tsx';

// What a car, a house and an appliance each keep: parts, sizes, and how routine maintenance is done.

/** How many videos and documents routine maintenance has. */
export const Attached = ({ r }: { r: { links: unknown[]; files: number } }) =>
  r.links.length + r.files > 0 && (
    <span className="meta has">
      <Paperclip aria-hidden />
      {[r.links.length && plural(r.links.length, 'link'), r.files && plural(r.files, 'document')]
        .filter(Boolean)
        .join(' · ')}
    </span>
  );
/** The rooms and appliances of a house to choose one of. */
export const whereFields = (h: Pick<House, 'rooms' | 'appliances'>): FieldSpec[] => [
  ...(h.rooms.length
    ? [
        {
          name: 'roomId',
          label: 'Room',
          type: 'select',
          half: true,
          options: [['', WHOLE], ...h.rooms.map((r) => [r.id, r.name] as const)],
        } satisfies FieldSpec,
      ]
    : []),
  ...(h.appliances.length
    ? [
        {
          name: 'applianceId',
          label: 'Appliance, if any',
          type: 'select',
          half: true,
          options: [['', 'None'], ...h.appliances.map((a) => [a.id, a.name] as const)],
        } satisfies FieldSpec,
      ]
    : []),
];
/** Where a piece of routine maintenance is. */
export const State = ({ r }: { r: { state: RoutineState } }) =>
  r.state === 'late' ? (
    <Badge tint="rose" icon={TriangleAlert}>
      Overdue
    </Badge>
  ) : r.state === 'soon' ? (
    <Badge tint="amber" icon={Clock}>
      Due soon
    </Badge>
  ) : (
    <Badge tint="green" icon={Check}>
      {r.state === 'done' ? 'Done' : 'On track'}
    </Badge>
  );

export const stepsOf = (r: { steps: string }): string[] =>
  r.steps
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
export const Steps = ({ steps }: { steps: string[] }) => (
  <ol className="steps roomy">
    {steps.map((s, n) => (
      // oxlint-disable-next-line react/no-array-index-key -- two steps can say the same
      <li key={n}>{s}</li>
    ))}
  </ol>
);
/** Videos and pages about something. They open where they are: nothing of theirs is loaded here. */
export const LinkFact = ({ l, end }: { l: WebLink; end?: ReactNode }) => (
  <Fact icon={isVideo(l.url) ? CirclePlay : Link2} meta={l.title && siteOf(l.url)} end={end}>
    <a href={l.url} target="_blank" rel="noreferrer">
      {l.title || (isVideo(l.url) ? 'Video' : siteOf(l.url))}
    </a>
  </Fact>
);
interface WebLink {
  id: string;
  title: string;
  url: string;
}
type Links = Omit<WebLink, 'id'>[];
/** The videos and pages about something, added to and taken off where they show. */
export function WebLinks({
  links,
  can,
  save,
  example = 'How it’s done, start to finish',
}: {
  links: WebLink[];
  can: boolean;
  /** Writes the whole list. */
  save: (links: Links) => Promise<unknown>;
  example?: string;
}) {
  const [open, setOpen] = useState<number | 'new' | null>(null),
    all = links.map(({ title, url }) => ({ title, url })),
    at = typeof open === 'number' ? all[open] : undefined;
  return (
    <section className="card pad stack sm">
      <div className="row between wrap">
        <h2>Videos and links</h2>
        {can && (
          <button type="button" className="link" onClick={() => setOpen('new')}>
            <Plus aria-hidden />
            Add a link
          </button>
        )}
      </div>
      {links.length ? (
        <div>
          {links.map((l, n) => (
            <LinkFact
              key={l.id}
              l={l}
              end={
                can && (
                  <span className="row">
                    <button
                      type="button"
                      className="link"
                      aria-label={`Edit ${l.title || siteOf(l.url)}`}
                      onClick={() => setOpen(n)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove ${l.title || siteOf(l.url)}`}
                      onClick={() =>
                        void save(all.filter((_, x) => x !== n))
                          .then(() => toast('Link removed'))
                          .catch((e: unknown) => toast(errorText(e), { bad: true }))
                      }
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                )
              }
            />
          ))}
        </div>
      ) : (
        <p className="muted">Add a YouTube video or a page that shows how it’s done.</p>
      )}
      {open !== null && (
        <FormDialog
          narrow
          title={at ? 'Edit link' : 'Add a link'}
          submit={at ? 'Save' : 'Add link'}
          onClose={() => setOpen(null)}
          initial={at ?? {}}
          fields={[
            { name: 'url', label: 'Link', required: true, max: 2000, placeholder: 'https://www.youtube.com/watch?v=…' },
            { name: 'title', label: 'What it is', max: 200, placeholder: example },
          ]}
          onSubmit={(v) => {
            const link = { title: String(v['title']).trim(), url: withScheme(String(v['url'])) };
            return save(at ? all.map((l, n) => (n === open ? link : l)) : [...all, link]);
          }}
        />
      )}
    </section>
  );
}

// ── Parts ────────────────────────────────────────────────────────────────────────────
type Kinds = Car['kinds'] | House['kinds'];
type AnyPart = Kinds[number]['parts'][number];
/** The car or the house whose parts these are. */
interface Shop {
  type: 'auto' | 'house';
  id: string;
  kinds: Kinds;
  appliances?: House['appliances'];
}
const DO = {
  auto: {
    create: 'autos.create_part',
    update: 'autos.update_part',
    remove: 'autos.delete_part',
    rename: 'autos.rename_part_kind',
    removeKind: 'autos.delete_part_kind',
  },
  house: {
    create: 'house.create_supply',
    update: 'house.update_supply',
    remove: 'house.delete_supply',
    rename: 'house.rename_supply_kind',
    removeKind: 'house.delete_supply_kind',
  },
} as const;
export const Shelf = ({ n, need = 1 }: { n: number; need?: number }) =>
  n >= need ? (
    <Badge tint="green" icon={Check}>
      {n} on the shelf
    </Badge>
  ) : (
    <Badge tint="amber" icon={ShoppingCart}>
      {n ? `Only ${n} of ${need}` : 'None left'}
    </Badge>
  );
export const StoreLinks = ({ stores }: { stores: AnyPart['stores'] }) =>
  stores.length > 0 && (
    <span className="stores">
      {stores.map((s) => (
        <a key={s.id} className="store" href={s.url} target="_blank" rel="noreferrer" title={siteOf(s.url)}>
          {s.name}
          {s.priceCents !== null && <span className="muted">{money(s.priceCents)}</span>}
          <ExternalLink aria-hidden />
        </a>
      ))}
    </span>
  );
/** The name of a kind that was picked, or of a new one that was typed. */
export const kindName = (kinds: Kind[], picked: string): string =>
  picked.startsWith(NEW) ? picked.slice(NEW.length) : kinds.find((k) => k.id === picked)!.name;
interface StoreDraft {
  key: string;
  name: string;
  url: string;
  price: string;
}
let made = 0;
const key = (): string => `new-${++made}`;
export function PartForm({
  of,
  part,
  kindId,
  applianceId,
  onClose,
}: {
  of: Shop;
  part?: AnyPart | undefined;
  kindId?: string | undefined;
  /** What a new one is for. */
  applianceId?: string | undefined;
  onClose: () => void;
}) {
  const act = useAct(),
    go = useDo(),
    house = of.type === 'house',
    what = house ? 'supply' : 'part',
    [renaming, setRenaming] = useState(false),
    kind = of.kinds.find((k) => k.id === kindId),
    [stores, setStores] = useState<StoreDraft[]>(
      () =>
        part?.stores.map((s) => ({ key: s.id, name: s.name, url: s.url, price: fromCents(s.priceCents) })) ?? [
          { key: key(), name: '', url: '', price: '' },
        ],
    );
  const set = (at: string, to: Partial<StoreDraft>) =>
    setStores((all) => all.map((s) => (s.key === at ? { ...s, ...to } : s)));
  if (renaming && kind) return <RenameKind of={of} kind={kind} onClose={onClose} />;
  return (
    <FormDialog
      title={part ? `Edit ${what}` : `Add a ${what}`}
      submit={part ? 'Save' : `Add ${what}`}
      onClose={onClose}
      initial={{ isUsual: false, onHand: 0, applianceId, ...part, kind: kindId ?? '' }}
      intro={
        part && (
          <span className="row wrap">
            {house && kind && (
              <button type="button" className="link" onClick={() => setRenaming(true)}>
                <Pencil aria-hidden />
                Rename {kind.name}
              </button>
            )}
            <button
              type="button"
              className="link danger"
              onClick={() =>
                void go(DO[of.type].remove, { id: part.id }, house ? 'Supply deleted' : 'Part deleted').then(onClose)
              }
            >
              <Trash2 aria-hidden />
              Delete this {what}
            </button>
          </span>
        )
      }
      fields={[
        {
          name: 'kind',
          label: 'What it is',
          type: 'pick',
          required: true,
          max: 120,
          help: house
            ? 'With its size, such as Furnace filter 16 x 25 x 1. Brands of one kind stand in for each other.'
            : 'Such as Oil filter. Parts of one kind stand in for each other.',
          pick: { options: of.kinds.map((k) => ({ id: k.id, name: k.name })), add: true },
        },
        { name: 'name', label: 'Brand and name', required: true, max: 160, half: true },
        { name: 'partNo', label: 'Part number', max: 120, half: true },
        { name: 'onHand', label: house ? 'How many on hand' : 'How many on the shelf', type: 'number', half: true },
        ...(of.appliances?.length
          ? [
              {
                name: 'applianceId',
                label: 'Appliance it is for, if any',
                type: 'select',
                half: true,
                options: [['', 'None'], ...of.appliances.map((a) => [a.id, a.name] as const)],
              } as const,
            ]
          : []),
        { name: 'isUsual', label: 'The one we usually use', type: 'check' },
        { name: 'notes', label: 'Notes', type: 'textarea', max: 1000 },
      ]}
      more={
        <fieldset className="rows">
          <legend>Where to buy it</legend>
          {stores.map((s, n) => (
            <div className="store-row" key={s.key}>
              <input
                className="input"
                aria-label={`Store ${n + 1}, name`}
                placeholder="Store"
                maxLength={80}
                value={s.name}
                onChange={(e) => set(s.key, { name: e.target.value })}
              />
              <input
                className="input"
                aria-label={`Store ${n + 1}, link`}
                placeholder="Paste its link"
                inputMode="url"
                maxLength={2000}
                value={s.url}
                onChange={(e) => set(s.key, { url: e.target.value })}
              />
              <input
                className="input"
                aria-label={`Store ${n + 1}, price in dollars`}
                placeholder="Price"
                inputMode="decimal"
                value={s.price}
                onChange={(e) => set(s.key, { price: e.target.value })}
              />
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove store ${n + 1}`}
                onClick={() => setStores((all) => all.filter((x) => x.key !== s.key))}
              >
                <X aria-hidden />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="link"
            onClick={() => setStores((all) => [...all, { key: key(), name: '', url: '', price: '' }])}
          >
            <Plus aria-hidden />
            Add a store
          </button>
        </fieldset>
      }
      onSubmit={async ({ kind: chosen, onHand, ...v }) => {
        const input = {
          ...v,
          kind: kindName(of.kinds, String(chosen)),
          onHand: onHand ?? 0,
          stores: stores
            .filter((s) => s.name.trim() || s.url.trim() || s.price.trim())
            .map((s) => {
              const link = withScheme(s.url);
              if (!link) throw new Error(`Add the link for ${s.name.trim() || 'the store'}, or remove it.`);
              return { name: s.name.trim() || siteOf(link).slice(0, 80), url: link, priceCents: toCents(s.price) };
            }),
        };
        const was = {
          ...part,
          kind: of.kinds.find((k) => k.id === kindId)?.name,
          stores: part?.stores.map(({ id: _i, ...x }) => x),
        };
        await (part
          ? act(DO[of.type].update, { id: part.id, ...changed(was, input) })
          : // Not ticked isn't no: the first of its kind is the usual one until another is.
            act(DO[of.type].create, {
              [house ? 'homeId' : 'autoId']: of.id,
              ...input,
              isUsual: v['isUsual'] || undefined,
            } as unknown as ActionInput<'autos.create_part'> & ActionInput<'house.create_supply'>));
      }}
    />
  );
}
interface Kind {
  id: string;
  name: string;
}
const RenameKind = ({ of, kind, onClose }: { of: Shop; kind: Kind; onClose: () => void }) => {
  const act = useAct();
  return (
    <FormDialog
      narrow
      title={`Rename ${kind.name}`}
      submit="Save"
      onClose={onClose}
      initial={kind}
      fields={[{ name: 'name', label: 'What it is', required: true, max: 120 }]}
      onSubmit={(v) => act(DO[of.type].rename, { id: kind.id, name: String(v['name']) })}
    />
  );
};
const DeleteKind = ({ of, kind, onClose }: { of: Shop; kind: Kind; onClose: () => void }) => {
  const go = useDo();
  return (
    <Confirm
      title={`Delete ${kind.name}`}
      action="Delete"
      onClose={onClose}
      onConfirm={() => go(DO[of.type].removeKind, { id: kind.id }, 'Deleted')}
    >
      Every {of.type === 'house' ? 'supply' : 'part'} of this kind goes with it, and routine maintenance stops asking
      for it. The history keeps what was used.
    </Confirm>
  );
};
/** For a kind of part: add one, rename it, delete it. */
export function KindButtons({ of, kind, add, onAdd }: { of: Shop; kind: Kind; add: string; onAdd: () => void }) {
  const [open, setOpen] = useState<'rename' | 'delete' | null>(null);
  return (
    <span className="row">
      {(
        [
          [add, Plus, onAdd],
          ['Rename', Pencil, () => setOpen('rename')],
          ['Delete', Trash2, () => setOpen('delete')],
        ] as const
      ).map(([what, Icon, go]) => (
        <button
          type="button"
          className="icon-btn"
          key={what}
          aria-label={`${what} ${kind.name}`}
          title={`${what} ${kind.name}`}
          onClick={go}
        >
          <Icon aria-hidden />
        </button>
      ))}
      {open === 'rename' && <RenameKind of={of} kind={kind} onClose={() => setOpen(null)} />}
      {open === 'delete' && <DeleteKind of={of} kind={kind} onClose={() => setOpen(null)} />}
    </span>
  );
}

// ── Sizes and specs ──────────────────────────────────────────────────────────────────
interface LineDraft {
  key: string;
  id?: string;
  name: string;
  value: string;
}
interface CardDraft {
  key: string;
  id?: string;
  name: string;
  lines: LineDraft[];
}
/** Blank lines to start from. Every one can be renamed, moved or deleted. */
type Starter = [string, string[]][];
const STARTERS = {
  auto: [
    ['Engine oil', ['Oil', 'How much', 'Drain plug', 'Drain plug torque', 'Filter']],
    ['Wheels and tires', ['Tire size', 'Pressure, cold', 'Lug nuts', 'Lug nut torque']],
    ['Wipers and lights', ['Driver wiper', 'Passenger wiper', 'Rear wiper']],
    ['The car', ['VIN', 'Plate', 'Key fob battery']],
  ],
  house: [
    ['Shut-offs', ['Water main', 'Gas', 'Breaker panel']],
    ['Heating and cooling', ['Filter sizes', 'Furnace', 'Air conditioner']],
    ['Around the house', ['Roof', 'Siding', 'Septic tank']],
  ],
  appliance: [
    ['Connections', ['Breaker', 'Water shut-off', 'Gas shut-off']],
    ['Sizes', ['Width', 'Height', 'Filter']],
  ],
} satisfies Record<string, Starter>;
const ABOUT = {
  auto: 'Oil, sockets, torque and pressures, so you don’t look them up again',
  house: 'Shut-offs, breakers and filter sizes, so you don’t look for them again',
  appliance: 'Its breaker, its shut-off and its sizes, so you don’t look for them again',
};
/** The car, the house or the appliance whose sizes these are. */
interface Measured {
  type: keyof typeof STARTERS;
  id: string;
  specs: Car['specs'];
  specsVersion: string;
}
const blank = (cards: Starter): CardDraft[] =>
  cards.map(([name, lines]) => ({
    key: key(),
    name,
    lines: lines.map((l) => ({ key: key(), name: l, value: '' })),
  }));
export function Specs({ of: c, can }: { of: Measured; can: boolean }) {
  const [editing, setEditing] = useState<CardDraft[] | null>(null);
  if (editing) return <SpecsEdit of={c} start={editing} onDone={() => setEditing(null)} />;
  const edit = () =>
    setEditing(c.specs.map((s) => ({ ...s, key: s.id, lines: s.lines.map((l) => ({ ...l, key: l.id })) })));
  // On a purchase it is one card among others, so an empty one takes little room.
  if (c.type === 'appliance' && !c.specs.length)
    return (
      <section className="card pad stack sm">
        <div className="row between wrap">
          <h2>Sizes and specs</h2>
          {can && (
            <button type="button" className="link" onClick={() => setEditing(blank(STARTERS[c.type]))}>
              <Plus aria-hidden />
              Add some
            </button>
          )}
        </div>
        <p className="muted">{ABOUT[c.type]}.</p>
      </section>
    );
  return (
    <>
      <SectionHead title="Sizes and specs" sub={ABOUT[c.type]}>
        {can && (
          <button type="button" className="btn" onClick={edit}>
            <Pencil aria-hidden />
            Edit
          </button>
        )}
      </SectionHead>
      {c.specs.length === 0 ? (
        <div className="card">
          <Empty icon={Ruler} title="Nothing written down yet">
            Your own cards and lines, whatever you want to keep.
            {can && (
              <p>
                <button type="button" className="btn" onClick={() => setEditing(blank(STARTERS[c.type]))}>
                  Start with the usual ones
                </button>
              </p>
            )}
          </Empty>
        </div>
      ) : (
        <div className="cards specs">
          {c.specs.map((s) => (
            <section className="card block" key={s.id}>
              <h3>{s.name}</h3>
              <dl className="kv">
                {s.lines.map((l) => (
                  <div key={l.id}>
                    <dt>{l.name}</dt>
                    <dd>{l.value || <span className="muted">Not added</span>}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
function SpecsEdit({ of: c, start, onDone }: { of: Measured; start: CardDraft[]; onDone: () => void }) {
  const act = useAct(),
    auto = c.type === 'auto',
    others = (useAction('autos.list', {}, auto).data?.cars ?? []).filter((x) => x.id !== c.id),
    // The one these were opened from: what someone else saves meanwhile is never written over.
    [version] = useState(c.specsVersion),
    [cards, setCards] = useState(start),
    [copying, setCopying] = useState(false),
    [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  const change = (at: string, to: (x: CardDraft) => CardDraft) =>
      setCards((all) => all.map((x) => (x.key === at ? to(x) : x))),
    line = (at: string, l: string, to: Partial<LineDraft>) =>
      change(at, (x) => ({ ...x, lines: x.lines.map((y) => (y.key === l ? { ...y, ...to } : y)) })),
    shift = (n: number, by: -1 | 1) =>
      setCards((all) => {
        const next = [...all];
        [next[n], next[n + by]] = [next[n + by]!, next[n]!];
        return next;
      });
  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const nameless = cards.find((x) => !x.name.trim() || x.lines.some((l) => !l.name.trim() && l.value.trim()));
      if (nameless) throw new Error('Every card, and every line with something in it, needs a name.');
      const input = {
        version,
        cards: cards.map((x) => ({
          ...(x.id ? { id: x.id } : {}),
          name: x.name.trim(),
          lines: x.lines
            .filter((l) => l.name.trim())
            .map((l) => ({ ...(l.id ? { id: l.id } : {}), name: l.name.trim(), value: l.value.trim() })),
        })),
      };
      await (auto
        ? act('autos.save_specs', { autoId: c.id, ...input })
        : act('purchases.save_specs', { purchaseId: c.id, ...input }));
      toast('Saved');
      onDone();
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };
  return (
    <>
      <SectionHead title="Edit sizes and specs" sub="Your own cards and lines. Drag a line by its handle to move it.">
        <span className="row wrap">
          {auto && others.length > 0 && (
            <button type="button" className="btn" onClick={() => setCopying(true)}>
              Copy from another car
            </button>
          )}
          <button type="button" className="btn" onClick={onDone}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </span>
      </SectionHead>
      {error !== null && <Problem error={error} />}
      <div className="cards specs">
        {cards.map((x, n) => (
          <section className="card pad spec-edit" key={x.key}>
            <div className="spec-line top">
              <input
                className="input strong"
                aria-label="Card name"
                placeholder="Card name"
                maxLength={80}
                value={x.name}
                onChange={(e) => change(x.key, (y) => ({ ...y, name: e.target.value }))}
              />
              <button
                type="button"
                className="icon-btn"
                aria-label={`Move ${x.name} earlier`}
                disabled={n === 0}
                onClick={() => shift(n, -1)}
              >
                <ArrowUp aria-hidden />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Move ${x.name} later`}
                disabled={n === cards.length - 1}
                onClick={() => shift(n, 1)}
              >
                <ArrowDown aria-hidden />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Delete ${x.name}`}
                onClick={() => setCards((all) => all.filter((y) => y.key !== x.key))}
              >
                <Trash2 aria-hidden />
              </button>
            </div>
            <Ranked
              items={x.lines.map((l) => ({ ...l, id: l.key }))}
              name={(l) => l.name || 'the new line'}
              move={(id, to) => change(x.key, (y) => ({ ...y, lines: moved(y.lines, (l) => l.key, id, to) }))}
            >
              {(l, handle, cls) => (
                <div className={`spec-line ${cls}`} key={l.key} data-rank={l.key}>
                  {handle}
                  <input
                    className="input"
                    aria-label="Name"
                    placeholder="Name"
                    maxLength={80}
                    value={l.name}
                    onChange={(e) => line(x.key, l.key, { name: e.target.value })}
                  />
                  <input
                    className="input"
                    aria-label={`${l.name || 'New line'}, value`}
                    placeholder="Size or spec"
                    maxLength={300}
                    value={l.value}
                    onChange={(e) => line(x.key, l.key, { value: e.target.value })}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Delete ${l.name || 'the new line'}`}
                    onClick={() => change(x.key, (y) => ({ ...y, lines: y.lines.filter((z) => z.key !== l.key) }))}
                  >
                    <X aria-hidden />
                  </button>
                </div>
              )}
            </Ranked>
            <button
              type="button"
              className="link"
              onClick={() => change(x.key, (y) => ({ ...y, lines: [...y.lines, { key: key(), name: '', value: '' }] }))}
            >
              <Plus aria-hidden />
              Add a line
            </button>
          </section>
        ))}
        <button
          type="button"
          className="card add-card"
          onClick={() =>
            setCards((all) => [...all, { key: key(), name: '', lines: [{ key: key(), name: '', value: '' }] }])
          }
        >
          <Plus aria-hidden />
          Add a card
        </button>
      </div>
      {copying && (
        <FormDialog
          narrow
          title="Copy from another car"
          submit="Copy"
          onClose={() => setCopying(false)}
          intro="Adds its cards and lines here, with the sizes left blank. Nothing is saved until you press Save."
          fields={[{ name: 'from', label: 'Car', type: 'select', options: others.map((x) => [x.id, x.name]) }]}
          onSubmit={async (v) => {
            const from = await call('autos.get', { id: String(v['from']) }, true);
            if (!from.specs.length) throw new Error(`${from.name} has none written down.`);
            setCards((all) => [...all, ...blank(from.specs.map((s) => [s.name, s.lines.map((l) => l.name)]))]);
          }}
        />
      )}
    </>
  );
}

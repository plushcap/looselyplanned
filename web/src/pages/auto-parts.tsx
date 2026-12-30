import type { ActionInput } from '@lp/server/api';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ExternalLink,
  Package,
  Pencil,
  Plus,
  Ruler,
  ShoppingCart,
  Trash2,
  X,
} from 'lucide-react';
import { Fragment, useState } from 'react';
import { call, useAct, useAction, useDo } from '../lib/api.ts';
import { changed } from '../lib/changed.ts';
import { siteOf, toUrl, type Car, type Part } from '../lib/autos.ts';
import { NEW } from '../lib/choices.ts';
import { fromCents, money, toCents } from '../lib/format.ts';
import { Badge, Confirm, Empty, FormDialog, Problem, Ranked, SectionHead, toast } from '../ui.tsx';

/** A list with one put next to another. */
export function moved<T>(list: T[], at: (t: T) => string, id: string, to: { after: string } | { before: string }): T[] {
  const one = list.find((x) => at(x) === id),
    rest = list.filter((x) => at(x) !== id),
    by = 'after' in to ? to.after : to.before,
    n = rest.findIndex((x) => at(x) === by);
  return one && n >= 0 ? rest.toSpliced('after' in to ? n + 1 : n, 0, one) : list;
}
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
export const StoreLinks = ({ stores }: { stores: Part['stores'] }) =>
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
interface StoreDraft {
  key: string;
  name: string;
  url: string;
  price: string;
}
let made = 0;
const key = (): string => `new-${++made}`;
export function PartForm({ c, part, kindId, onClose }: { c: Car; part?: Part; kindId?: string; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    [stores, setStores] = useState<StoreDraft[]>(
      () =>
        part?.stores.map((s) => ({ key: s.id, name: s.name, url: s.url, price: fromCents(s.priceCents) })) ?? [
          { key: key(), name: '', url: '', price: '' },
        ],
    );
  const set = (at: string, to: Partial<StoreDraft>) =>
    setStores((all) => all.map((s) => (s.key === at ? { ...s, ...to } : s)));
  return (
    <FormDialog
      title={part ? 'Edit part' : 'Add a part'}
      submit={part ? 'Save' : 'Add part'}
      onClose={onClose}
      initial={{ isUsual: false, onHand: 0, ...part, kind: kindId ?? '' }}
      intro={
        part && (
          <button
            type="button"
            className="link danger"
            onClick={() => void go('autos.delete_part', { id: part.id }, 'Part deleted').then(onClose)}
          >
            <Trash2 aria-hidden />
            Delete this part
          </button>
        )
      }
      fields={[
        {
          name: 'kind',
          label: 'What it is',
          type: 'pick',
          required: true,
          max: 120,
          help: 'Such as Oil filter. Parts of one kind stand in for each other.',
          pick: { options: c.kinds.map((k) => ({ id: k.id, name: k.name })), add: true },
        },
        { name: 'name', label: 'Brand and name', required: true, max: 160, half: true },
        { name: 'partNo', label: 'Part number', max: 120, half: true },
        { name: 'onHand', label: 'How many on the shelf', type: 'number', half: true },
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
        const id = String(chosen),
          input = {
            ...v,
            kind: id.startsWith(NEW) ? id.slice(NEW.length) : c.kinds.find((k) => k.id === id)!.name,
            onHand: onHand ?? 0,
            stores: stores
              .filter((s) => s.name.trim() || s.url.trim() || s.price.trim())
              .map((s) => {
                const link = toUrl(s.url);
                if (!link) throw new Error(`Add the link for ${s.name.trim() || 'the store'}, or remove it.`);
                return { name: s.name.trim() || siteOf(link).slice(0, 80), url: link, priceCents: toCents(s.price) };
              }),
          };
        const was = {
          ...part,
          kind: c.kinds.find((k) => k.id === kindId)?.name,
          stores: part?.stores.map(({ id: _i, ...x }) => x),
        };
        await (part
          ? act('autos.update_part', { id: part.id, ...changed(was, input) })
          : act('autos.create_part', { autoId: c.id, ...input } as unknown as ActionInput<'autos.create_part'>));
      }}
    />
  );
}
export function Parts({ c, can }: { c: Car; can: boolean }) {
  const act = useAct(),
    go = useDo(),
    [open, setOpen] = useState<{ part?: Part; kindId?: string } | null>(null),
    [kind, setKind] = useState<{ id: string; name: string; rename: boolean } | null>(null);
  return (
    <>
      <SectionHead title="Parts" sub="What fits, how many are on the shelf, and where to buy more">
        {can && (
          <button type="button" className="btn" onClick={() => setOpen({})}>
            <Plus aria-hidden />
            Add a part
          </button>
        )}
      </SectionHead>
      {c.kinds.length === 0 ? (
        <div className="card">
          <Empty icon={Package} title="No parts yet">
            Add the filters, oil and blades that fit, each with links to where you buy it.
          </Empty>
        </div>
      ) : (
        <div className="card clip">
          <div className="table-wrap">
            <table className="adapt autos parts">
              <thead>
                <tr>
                  <th>Part</th>
                  <th>Part number</th>
                  <th>On the shelf</th>
                  <th>Where to buy</th>
                  {can && (
                    <th>
                      <span className="sr">Change</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {c.kinds.map((k) => (
                  <Fragment key={k.id}>
                    <tr className="kind">
                      <td data-label="" className="lead" colSpan={can ? 5 : 4}>
                        <span className="row between">
                          <h3>{k.name}</h3>
                          {can && (
                            <span className="row">
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Add another ${k.name}`}
                                title={`Add another ${k.name}`}
                                onClick={() => setOpen({ kindId: k.id })}
                              >
                                <Plus aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Rename ${k.name}`}
                                title={`Rename ${k.name}`}
                                onClick={() => setKind({ ...k, rename: true })}
                              >
                                <Pencil aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Delete ${k.name}`}
                                title={`Delete ${k.name}`}
                                onClick={() => setKind({ ...k, rename: false })}
                              >
                                <Trash2 aria-hidden />
                              </button>
                            </span>
                          )}
                        </span>
                      </td>
                    </tr>
                    {k.parts.map((p) => (
                      <tr key={p.id}>
                        <td data-label="" className="lead">
                          <span className="row wrap">
                            <span className="title">{p.name}</span>
                            {p.isUsual && k.parts.length > 1 && <Badge tint="plum">The usual</Badge>}
                          </span>
                          {p.notes && <span className="meta">{p.notes}</span>}
                        </td>
                        <td data-label="Part number">
                          <span className={p.partNo ? 'mono' : 'muted'}>{p.partNo || 'Not added'}</span>
                        </td>
                        <td data-label="On the shelf">
                          <Shelf n={p.onHand} />
                        </td>
                        <td data-label="">
                          {p.stores.length ? (
                            <StoreLinks stores={p.stores} />
                          ) : (
                            <span className="muted">No links yet</span>
                          )}
                        </td>
                        {can && (
                          <td data-label="">
                            <button
                              type="button"
                              className="link"
                              aria-label={`Edit ${p.name}`}
                              onClick={() => setOpen({ part: p, kindId: k.id })}
                            >
                              Edit
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                    {k.parts.length === 0 && (
                      <tr>
                        <td data-label="" className="lead muted" colSpan={can ? 5 : 4}>
                          None added yet.
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {open && <PartForm c={c} {...open} onClose={() => setOpen(null)} />}
      {kind?.rename && (
        <FormDialog
          narrow
          title={`Rename ${kind.name}`}
          submit="Save"
          onClose={() => setKind(null)}
          initial={kind}
          fields={[{ name: 'name', label: 'What it is', required: true, max: 120 }]}
          onSubmit={(v) => act('autos.rename_part_kind', { id: kind.id, name: String(v['name']) })}
        />
      )}
      {kind && !kind.rename && (
        <Confirm
          title={`Delete ${kind.name}`}
          action="Delete"
          onClose={() => setKind(null)}
          onConfirm={() => go('autos.delete_part_kind', { id: kind.id }, 'Deleted')}
        >
          Every part of this kind goes with it, and routine maintenance stops asking for it. The history keeps what was
          used.
        </Confirm>
      )}
    </>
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
const STARTER: [string, string[]][] = [
  ['Engine oil', ['Oil', 'How much', 'Drain plug', 'Drain plug torque', 'Filter']],
  ['Wheels and tires', ['Tire size', 'Pressure, cold', 'Lug nuts', 'Lug nut torque']],
  ['Wipers and lights', ['Driver wiper', 'Passenger wiper', 'Rear wiper']],
  ['The car', ['VIN', 'Plate', 'Key fob battery']],
];
const blank = (cards: [string, string[]][]): CardDraft[] =>
  cards.map(([name, lines]) => ({
    key: key(),
    name,
    lines: lines.map((l) => ({ key: key(), name: l, value: '' })),
  }));
export function Specs({ c, can }: { c: Car; can: boolean }) {
  const [editing, setEditing] = useState<CardDraft[] | null>(null);
  if (editing) return <SpecsEdit c={c} start={editing} onDone={() => setEditing(null)} />;
  const edit = () =>
    setEditing(c.specs.map((s) => ({ ...s, key: s.id, lines: s.lines.map((l) => ({ ...l, key: l.id })) })));
  return (
    <>
      <SectionHead title="Sizes and specs" sub="Oil, sockets, torque and pressures, so you don’t look them up again">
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
                <button type="button" className="btn" onClick={() => setEditing(blank(STARTER))}>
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
function SpecsEdit({ c, start, onDone }: { c: Car; start: CardDraft[]; onDone: () => void }) {
  const act = useAct(),
    others = (useAction('autos.list', {}).data?.cars ?? []).filter((x) => x.id !== c.id),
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
      await act('autos.save_specs', {
        autoId: c.id,
        version,
        cards: cards.map((x) => ({
          ...(x.id ? { id: x.id } : {}),
          name: x.name.trim(),
          lines: x.lines
            .filter((l) => l.name.trim())
            .map((l) => ({ ...(l.id ? { id: l.id } : {}), name: l.name.trim(), value: l.value.trim() })),
        })),
      });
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
          {others.length > 0 && (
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

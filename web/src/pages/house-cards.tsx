import { nextDate } from '@lp/shared';
import { Check, Layers, Minus, Package, Pencil, Plus, Repeat, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ItemFiles } from '../files.tsx';
import { PartForm, Specs, State, Steps, StoreLinks, WebLinks, stepsOf } from '../kept.tsx';
import { useAct, useAction, useDo, useMe, type SignedIn } from '../lib/api.ts';
import { changed } from '../lib/changed.ts';
import { NEW } from '../lib/choices.ts';
import { fullDate, money, shortDate } from '../lib/format.ts';
import {
  housePath,
  lastChanged,
  leftText,
  linesOf,
  usedText,
  type House,
  type HouseLine,
  type Line,
  type Routine,
  type Time,
} from '../lib/house.ts';
import { Fact } from '../panes.tsx';
import { Picker } from '../picker.tsx';
import { FormDialog, toast, usePeople, type FieldSpec, type Values } from '../ui.tsx';
import { STATUS, ProjectForm } from './projects.tsx';

/** Whether this person may change routine maintenance, which is a task as well. */
export const canMaintain = (me: SignedIn): boolean =>
  me.access.purchases === 'all' && me.access.tasks !== 'none' && me.access.tasks !== 'view';

// ── Supplies ─────────────────────────────────────────────────────────────────────────
/** How many are on hand: used one, bought some, changed where it is read. */
export function Count({ line, can }: { line: Line; can: boolean }) {
  const go = useDo(),
    s = line.supply,
    [busy, setBusy] = useState(false);
  if (!s) return <span className="muted">None added yet</span>;
  const set = (onHand: number) => {
    setBusy(true);
    void go('house.update_supply', { id: s.id, onHand }).finally(() => setBusy(false));
  };
  const name = `${line.kind}, ${s.name}`;
  return (
    <span className="count">
      {can && (
        <button
          type="button"
          className="icon-btn"
          aria-label={`One fewer ${name}`}
          disabled={busy || s.onHand === 0}
          onClick={() => set(s.onHand - 1)}
        >
          <Minus aria-hidden />
        </button>
      )}
      <b className={line.short ? 'warning' : ''}>{s.onHand}</b>
      {can && (
        <button
          type="button"
          className="icon-btn"
          aria-label={`One more ${name}`}
          disabled={busy}
          onClick={() => set(s.onHand + 1)}
        >
          <Plus aria-hidden />
        </button>
      )}
      <span className={`meta ${line.short ? 'warning' : ''}`}>
        {line.short ? `Buy ${line.short} more` : line.need ? `Uses ${line.need} each time` : ''}
      </span>
    </span>
  );
}
/** One supply on a card: what it is, how many there are, and where to get more. */
const SupplyRow = ({ line, can, children }: { line: Line; can: boolean; children?: ReactNode }) => (
  <div className="need-part">
    <div className="row between wrap">
      <span>
        <span className="strong">{line.kind}</span>
        <span className="meta">
          {line.supply &&
            [line.supply.name, line.supply.partNo && `Part ${line.supply.partNo}`].filter(Boolean).join(' · ')}
        </span>
      </span>
      <Count line={line} can={can} />
    </div>
    {line.supply && <StoreLinks stores={line.supply.stores} />}
    {children}
  </div>
);

export interface Need {
  key: number;
  place: string;
  /** A kind's id, or a new one's name after `NEW`. */
  kind: string;
  quantity: string;
}
let made = 0;
export const newNeed = (n: Partial<Need> = {}): Need => ({ key: ++made, place: '', kind: '', quantity: '1', ...n });
export const needsFrom = (h: House, rows: Need[]) =>
  rows
    .filter((r) => r.kind)
    .map((r) => ({
      kind: r.kind.startsWith(NEW) ? r.kind.slice(NEW.length) : h.kinds.find((k) => k.id === r.kind)!.name,
      place: r.place.trim(),
      quantity: Number(r.quantity),
    }));
/** What routine maintenance uses each time, and where each goes. */
export const NeedRows = ({ h, rows, set }: { h: House; rows: Need[]; set: (rows: Need[]) => void }) => {
  const change = (key: number, to: Partial<Need>) => set(rows.map((r) => (r.key === key ? { ...r, ...to } : r)));
  return (
    <fieldset className="rows">
      <legend>What it uses each time</legend>
      {rows.map((r, n) => (
        <div className="need-row" key={r.key}>
          <Picker
            label={`Supply ${n + 1}`}
            max={120}
            value={r.kind}
            options={h.kinds.map((k) => ({ id: k.id, name: k.name }))}
            add
            none="Which supply"
            onChange={(kind) => change(r.key, { kind })}
          />
          <input
            className="input"
            aria-label={`Supply ${n + 1}, where it goes`}
            placeholder="Where it goes"
            maxLength={80}
            value={r.place}
            onChange={(e) => change(r.key, { place: e.target.value })}
          />
          <input
            className="input n"
            type="number"
            min={1}
            max={1000}
            required
            aria-label={`Supply ${n + 1}, how many`}
            value={r.quantity}
            onChange={(e) => change(r.key, { quantity: e.target.value })}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove supply ${n + 1}`}
            onClick={() => set(rows.filter((x) => x.key !== r.key))}
          >
            <X aria-hidden />
          </button>
        </div>
      ))}
      <button type="button" className="link" onClick={() => set([...rows, newNeed()])}>
        <Plus aria-hidden />
        {rows.length ? 'Add another' : 'Add a supply it uses'}
      </button>
    </fieldset>
  );
};

// ── Marking it done ──────────────────────────────────────────────────────────────────
const NOBODY = 'nobody';
interface UsedRow {
  key: string;
  on: boolean;
  place: string;
  kind: string;
  partId: string;
  quantity: string;
  brands: { id: string; name: string }[];
}
/** What a time used, from what it takes now and what was written down for it. */
function usedRows(h: House, r: Routine, time: Time | undefined, fresh: boolean): UsedRow[] {
  const left = (time?.parts ?? []).filter((p) => p.partId),
    rows = r.needs.map((n): UsedRow => {
      const parts = h.kinds.find((k) => k.id === n.kindId)?.parts ?? [],
        at = left.findIndex((p) => p.place === n.place && parts.some((x) => x.id === p.partId)),
        was = at < 0 ? undefined : left.splice(at, 1)[0];
      return {
        key: `${n.kindId} ${n.place}`,
        on: !!parts.length && (fresh || !!was),
        place: n.place,
        kind: n.kind,
        // The usual one comes first, unless only another is on hand.
        partId: was?.partId ?? (parts.find((p) => p.onHand > 0) ?? parts[0])?.id ?? '',
        quantity: String(was?.quantity ?? n.quantity),
        brands: parts.map((p) => ({ id: p.id, name: p.name })),
      };
    });
  // What it used then and doesn't take any more is still what it used.
  return [
    ...rows,
    ...left.map((p) => ({
      key: `${p.partId} ${p.place}`,
      on: true,
      place: p.place,
      kind: p.name,
      partId: p.partId!,
      quantity: String(p.quantity),
      brands: [{ id: p.partId!, name: p.name }],
    })),
  ];
}
/**
 * Mark routine maintenance done, with what it used. With `time`, correct one that was, or, when its task was just
 * `ticked`, fill it in.
 */
export function DoneForm({
  h,
  r,
  time: given,
  ticked = false,
  onClose,
}: {
  h: House;
  r: Routine;
  time?: Time | undefined;
  ticked?: boolean;
  onClose: () => void;
}) {
  const act = useAct(),
    me = useMe(),
    people = usePeople(),
    // As it was opened, whatever is loaded meanwhile.
    [time] = useState(given),
    [rows, setRows] = useState(() => usedRows(h, r, given, !given || ticked)),
    set = (key: string, to: Partial<UsedRow>) =>
      setRows((all) => all.map((x) => (x.key === key ? { ...x, ...to } : x))),
    using = rows.filter((x) => x.on),
    count = using.reduce((n, x) => n + Number(x.quantity || 0), 0);
  return (
    <FormDialog
      title={time && !ticked ? `${r.name}: ${fullDate(time.doneOn)}` : `${r.name}: done`}
      submit={time ? 'Save' : 'Mark done'}
      onClose={onClose}
      intro={ticked && 'It is marked done. Say what it used, or close this.'}
      initial={{ doneOn: me.today, ...time, by: time ? (time.memberId ?? NOBODY) : me.member.id }}
      fields={[
        { name: 'doneOn', label: 'Date', type: 'date', required: true, half: true },
        {
          name: 'by',
          label: 'Done by',
          type: 'select',
          half: true,
          options: [
            ...people.map((p) => [p.id, p.name] as const),
            // They may have left the household since.
            ...(time?.memberId && !people.some((p) => p.id === time.memberId)
              ? [[time.memberId, time.byName ?? 'Someone who left'] as const]
              : []),
            [NOBODY, 'Someone else'],
          ],
        },
        { name: 'notes', label: 'Notes for next time', type: 'textarea' },
      ]}
      more={
        rows.length > 0 && (
          <fieldset className="rows">
            <legend>Changed</legend>
            {rows.map((x) => (
              <div className="row used-row" key={x.key}>
                <label className="tick grow">
                  <input
                    type="checkbox"
                    checked={x.on}
                    disabled={!x.brands.length}
                    onChange={(e) => set(x.key, { on: e.target.checked })}
                  />
                  <span>
                    {x.place || x.kind}
                    <span className="meta">
                      {[x.place && x.kind, !x.brands.length && 'none added to Supplies yet']
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </label>
                {x.on && x.brands.length > 1 && (
                  <select
                    className="input slim"
                    aria-label={`Which one: ${x.place || x.kind}`}
                    value={x.partId}
                    onChange={(e) => set(x.key, { partId: e.target.value })}
                  >
                    {x.brands.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                )}
                {x.on && (
                  <input
                    className="input n"
                    type="number"
                    min={1}
                    max={1000}
                    required
                    aria-label={`How many: ${x.place || x.kind}`}
                    value={x.quantity}
                    onChange={(e) => set(x.key, { quantity: e.target.value })}
                  />
                )}
              </div>
            ))}
          </fieldset>
        )
      }
      preview={(v) => {
        const on = String(v['doneOn'] ?? ''),
          next = !time && r.repeat && r.repeatAnchor === 'done' && on ? nextDate(r.repeat, on) : null;
        return (
          (count > 0 || next) && (
            <p className="note t-green">
              <Check aria-hidden />
              <span>
                {count > 0 && `${count} come${count === 1 ? 's' : ''} off the count. `}
                {next && `The next one is due ${fullDate(next)}.`}
              </span>
            </p>
          )
        );
      }}
      onSubmit={async ({ by, ...v }) => {
        const input = {
          doneOn: String(v['doneOn']),
          notes: String(v['notes'] ?? ''),
          memberId: by === NOBODY ? null : String(by),
        };
        const supplies = using.map((x) => ({ partId: x.partId, place: x.place, quantity: Number(x.quantity) }));
        if (time) {
          await act('house.update_done', { taskId: time.taskId, ...changed(time, input), supplies });
          return;
        }
        const { nextDueOn } = await act('house.log_routine', { id: r.id, ...input, supplies });
        toast(nextDueOn ? `Done. The next one is due ${fullDate(nextDueOn)}` : 'Done');
      }}
    />
  );
}
/** Over another page, once a house's routine maintenance is ticked there: what it used, if it uses anything. */
export function DoneAfter({ homeId, taskId, onClose }: { homeId: string; taskId: string; onClose: () => void }) {
  const me = useMe(),
    { data: h } = useAction('house.get', { id: homeId }, canMaintain(me)),
    r = h?.routines.find((x) => x.times.some((t) => t.taskId === taskId));
  return h && r?.needs.length ? (
    <DoneForm h={h} r={r} time={r.times.find((t) => t.taskId === taskId)} ticked onClose={onClose} />
  ) : null;
}

// ── On its task ──────────────────────────────────────────────────────────────────────
function KeptForm({ h, r, onClose }: { h: House; r: Routine; onClose: () => void }) {
  const act = useAct(),
    [rows, setRows] = useState(() =>
      r.needs.map((n) => newNeed({ place: n.place, kind: n.kindId, quantity: String(n.quantity) })),
    );
  return (
    <FormDialog
      title={`${r.name}: in the house`}
      submit="Save"
      onClose={onClose}
      initial={{ steps: r.steps }}
      fields={[{ name: 'steps', label: 'How to do it, a step on each line', type: 'textarea' }]}
      more={<NeedRows h={h} rows={rows} set={setRows} />}
      onSubmit={(v) =>
        act('house.update_routine', { id: r.id, steps: String(v['steps']), supplies: needsFrom(h, rows) })
      }
    />
  );
}
/** On a task that is a house's routine maintenance: where things go, how it is done, and the times it was. */
export function TaskHouse({ homeId, id }: { homeId: string; id: string }) {
  const me = useMe(),
    act = useAct(),
    can = canMaintain(me),
    { data: h } = useAction('house.get', { id: homeId }),
    r = h?.routines.find((x) => x.id === id),
    [open, setOpen] = useState<'edit' | Time | null>(null);
  if (!h || !r) return null;
  const steps = stepsOf(r),
    lines = linesOf(h).filter((l) => r.needs.some((n) => n.kindId === l.kindId));
  return (
    <>
      <section className="card pad stack sm">
        <div className="row between wrap">
          <h2>In the house</h2>
          {can && (
            <button type="button" className="link" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
          )}
        </div>
        {r.needs.some((n) => n.place) && (
          <div className="table-wrap">
            <table className="adapt places">
              <thead>
                <tr>
                  <th>Where it goes</th>
                  <th>What goes there</th>
                  <th>Last changed</th>
                </tr>
              </thead>
              <tbody>
                {r.needs.map((n) => {
                  const last = lastChanged(h, r, n);
                  return (
                    <tr key={`${n.kindId} ${n.place}`}>
                      <td data-label="" className="lead">
                        <span className="title">{n.place || 'Anywhere'}</span>
                      </td>
                      <td data-label="What goes there" className="strong">
                        {n.quantity > 1 ? `${n.kind}, ${n.quantity}` : n.kind}
                      </td>
                      <td data-label="Last changed">
                        {last ? fullDate(last) : <span className="muted">Not logged yet</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {lines.map((l) => (
          <SupplyRow key={l.id} line={l} can={me.access.purchases === 'all'} />
        ))}
        {steps.length > 0 && (
          <>
            <h3>How to do it</h3>
            <Steps steps={steps} />
          </>
        )}
        {!r.needs.length && !steps.length && (
          <p className="muted">Add what it uses and how it’s done, to have it here next time.</p>
        )}
        <Link className="link" to={housePath(h.id)}>
          Routine maintenance for {h.name}
        </Link>
      </section>
      <WebLinks links={r.links} can={can} save={(links) => act('house.update_routine', { id: r.id, links })} />
      {r.times.length > 0 && (
        <section className="card pad stack sm">
          <h2>Times before</h2>
          <div>
            {r.times.slice(0, 12).map((t) => (
              <Fact
                key={t.taskId}
                icon={Check}
                meta={[t.notes, usedText(t)].filter(Boolean).join(' · ')}
                end={
                  <span className="row">
                    {t.byName}
                    {can && (
                      <button
                        type="button"
                        className="link"
                        aria-label={`Correct ${fullDate(t.doneOn)}`}
                        onClick={() => setOpen(t)}
                      >
                        Edit
                      </button>
                    )}
                  </span>
                }
              >
                {fullDate(t.doneOn)}
              </Fact>
            ))}
          </div>
        </section>
      )}
      <ItemFiles
        kinds="item"
        of={{ type: 'routine', id: r.id }}
        folder={h.folder}
        root="Purchases"
        hint="Drop the manual’s pages, diagrams or photos for this"
      />
      {open === 'edit' && <KeptForm h={h} r={r} onClose={() => setOpen(null)} />}
      {open && open !== 'edit' && <DoneForm h={h} r={r} time={open} onClose={() => setOpen(null)} />}
    </>
  );
}

// ── On a purchase ────────────────────────────────────────────────────────────────────
const IN = 'room of ';
/** Which house something is in, and which of its rooms. Its values are read back with `placeFrom`. */
export const placeFields = (houses: HouseLine[], when: (v: Values) => boolean = () => true): FieldSpec[] =>
  houses.length
    ? [
        {
          name: 'homeId',
          label: 'House it is part of',
          type: 'select',
          half: true,
          when,
          options: [['', 'None'], ...houses.map((h) => [h.id, h.name] as const)],
        },
        ...houses
          .filter((h) => h.rooms.length)
          .map((h): FieldSpec => ({
            name: IN + h.id,
            label: 'Room',
            type: 'select',
            half: true,
            when: (v) => when(v) && v['homeId'] === h.id,
            options: [['', 'No room'], ...h.rooms.map((r) => [r.id, r.name] as const)],
          })),
      ]
    : [];
export const placeInitial = (p: { homeId: string | null; roomId: string | null }): Values =>
  p.homeId ? { [IN + p.homeId]: p.roomId } : {};
/** A form's values with the room of the house chosen in place of a field for each house. */
export const placeFrom = (v: Values): Values => {
  if (v['homeId'] === undefined) return v;
  return {
    ...Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith(IN))),
    roomId: v['homeId'] ? (v[IN + v['homeId']] ?? null) : null,
  };
};

type Bought = {
  id: string;
  item: string;
  homeId: string | null;
  roomId: string | null;
  room: { id: string; name: string } | null;
  specs: House['specs'];
  specsVersion: string;
  links: { id: string; title: string; url: string }[];
  projects: {
    id: string;
    name: string;
    status: string;
    startedOn: string;
    targetDate: string | null;
    isAbout: boolean;
  }[];
};
/** On something in a house: where it is, its sizes, its parts, and the work on it. */
export function PurchaseHouse({ p, homeId, can }: { p: Bought; homeId: string; can: boolean }) {
  const { access, today } = useMe(),
    act = useAct(),
    { data: h } = useAction('house.get', { id: homeId }),
    [open, setOpen] = useState<'place' | 'part' | 'project' | null>(null),
    houses = useAction('house.list', {}, open === 'place').data;
  if (!h) return null;
  const isHome = p.id === h.id,
    routines = h.routines.filter((r) => r.applianceIds.includes(p.id)),
    parts = linesOf(h).filter(
      (l) => l.supply?.applianceId === p.id || routines.some((r) => r.needs.some((n) => n.kindId === l.kindId)),
    ),
    work = h.projects.filter((x) => x.applianceIds.includes(p.id));
  return (
    <>
      <section className="card pad stack sm">
        <div className="row between">
          <h2>In the house</h2>
          {can && !isHome && (
            <button type="button" className="link" onClick={() => setOpen('place')}>
              <Pencil aria-hidden />
              Edit
            </button>
          )}
        </div>
        <Fact icon={Package} meta={isHome ? 'Its maintenance, rooms, paint and supplies' : (p.room?.name ?? 'No room')}>
          <Link to={p.room ? housePath(h.id, 'rooms', p.room.id) : housePath(h.id)}>{h.name}</Link>
        </Fact>
        {routines.map((r) => (
          <Fact key={r.id} icon={Repeat} meta="Routine maintenance" end={<State r={r} />}>
            <Link to={`/tasks/${r.taskId}`}>{r.name}</Link>
            <span className="meta">{leftText(r)}</span>
          </Fact>
        ))}
      </section>
      {(can || p.specs.length > 0) && <Specs of={{ type: isHome ? 'house' : 'appliance', ...p }} can={can} />}
      {!isHome && (
        <>
          {access.projects !== 'none' && (
            <section className="card pad stack sm">
              <div className="row between wrap">
                <h2>Work done</h2>
                {access.projects === 'all' && (
                  <button type="button" className="link" onClick={() => setOpen('project')}>
                    <Plus aria-hidden />
                    New project
                  </button>
                )}
              </div>
              {work.map((x) => (
                <Fact
                  key={x.id}
                  icon={Layers}
                  meta={STATUS[x.status as keyof typeof STATUS]}
                  end={
                    <>
                      {x.spentCents > 0 && <span>{money(x.spentCents)}</span>}
                      <span className="meta">{shortDate(x.targetDate ?? x.startedOn, today)}</span>
                    </>
                  }
                >
                  <Link to={`/projects/${x.id}`}>{x.name}</Link>
                </Fact>
              ))}
              {!work.length && <p className="muted">Repairs and other work on it show here, each a project.</p>}
            </section>
          )}
          <section className="card pad stack sm">
            <div className="row between wrap">
              <h2>Parts</h2>
              {can && (
                <button type="button" className="link" onClick={() => setOpen('part')}>
                  <Plus aria-hidden />
                  Add a part
                </button>
              )}
            </div>
            {parts.map((l) => (
              <SupplyRow key={l.id} line={l} can={can} />
            ))}
            {!parts.length && <p className="muted">Filters, wheels and other parts for it, with where to buy them.</p>}
          </section>
        </>
      )}
      {open === 'part' && (
        <PartForm
          of={{ type: 'house', id: h.id, kinds: h.kinds, appliances: h.appliances }}
          applianceId={p.id}
          onClose={() => setOpen(null)}
        />
      )}
      {open === 'project' && (
        <ProjectForm house={h} initial={{ applianceId: p.id, roomId: p.roomId }} onClose={() => setOpen(null)} />
      )}
      {open === 'place' && houses && (
        <FormDialog
          narrow
          title={`Where the ${p.item} is`}
          submit="Save"
          onClose={() => setOpen(null)}
          initial={{ homeId: p.homeId, ...placeInitial(p) }}
          fields={placeFields(houses)}
          onSubmit={(v) => act('purchases.update', { id: p.id, ...placeFrom(v) })}
        />
      )}
    </>
  );
}

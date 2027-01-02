import type { ActionInput } from '@lp/server/api';
import { ASSET_PATHS, mi, type AssetKind } from '@lp/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Layers,
  Link2,
  Paperclip,
  Pencil,
  Plus,
  Printer,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ItemFiles, kindOptions, uploadAll } from '../files.tsx';
import { AddButton, None, Rows, Shelf, Steps, StoreLinks, kindName, stepsOf, whereFields } from '../kept.tsx';
import { call, refresh, useAct, useDo, useMe } from '../lib/api.ts';
import { changed } from '../lib/changed.ts';
import { NEW, findContacts } from '../lib/choices.ts';
import { fileSize, fullDate, money, plural, shortDate } from '../lib/format.ts';
import { lastChanged, placesOf, timesOf, usedText, type Place } from '../lib/house.ts';
import {
  ROOT,
  about,
  byDate,
  byWhom,
  costOf,
  costOfAll,
  leftText,
  mayMaintain,
  partName,
  rhythm,
  seriesOf,
  thingPath,
  tone,
  useThing,
  whatOf,
  type Line,
  type Routine,
  type Thing,
} from '../lib/things.ts';
import { Fact } from '../panes.tsx';
import { Choose, Picker } from '../picker.tsx';
import {
  Confirm,
  FormDialog,
  Modal,
  SectionHead,
  repeatsText,
  useComplete,
  usePeople,
  type FieldSpec,
  type TaskLine,
  type Ticked,
  type Values,
} from '../ui.tsx';
import { STATUS } from './projects.tsx';
import { Purchases } from './thing-tabs.tsx';
import { LinkPicker, TaskPanel } from './tasks.tsx';

// Looking after a car, a house or other stuff: the tasks for it, still to do and done, and the history they leave.

/** What is still to do, the first due first: repairs, what comes round and, unless it is `of` a room, projects. */
export function ComingUp({ s, of }: { s: Place; of?: string }) {
  const me = useMe(),
    { today } = me,
    complete = useComplete(),
    may = mayMaintain(me, s.kind),
    at = thingPath(s.kind, s.id, 'maintenance');
  // The same part can go in several places, off one shelf.
  const buy = (r: Routine): string =>
    [...Map.groupBy(r.needs, (n) => n.kindId).values()]
      .map((of) => ({ kind: of[0]!.kind, short: of.reduce((sum, n) => sum + n.quantity, 0) - of[0]!.onHand }))
      .filter((n) => n.short > 0)
      .map((n) => `buy ${n.short} ${n.kind}`)
      .join(', ');
  const routines = s.routines
    .filter((r) => r.state !== 'done' && (!of || r.roomIds.includes(of)))
    .map((r) => ({
      id: r.id,
      name: r.name,
      to: `${at}/${r.taskId}`,
      by: r.state === 'late' ? '' : (r.aboutOn ?? r.dueOn ?? '9999'),
      meta: [placesOf(s, r), r.links.length > 0 && plural(r.links.length, 'link'), buy(r)],
      repeats: r.onceMiles === null ? rhythm(r) : 'Once',
      due:
        r.dueMiles === null || byDate(r) ? (r.dueOn ? shortDate(r.dueOn, today) : 'No date') : `At ${mi(r.dueMiles)}`,
      left: [r.dueMiles !== null && !byDate(r) && r.aboutOn && `About ${shortDate(r.aboutOn, today)}`, leftText(r)],
      tone: tone(r.state),
      who: r.assigneeName,
      tick: r.taskId,
    }));
  const tasks = s.tasks
    .filter((t) => !of || t.links.some((l) => l.id === of))
    .map((t: TaskLine) => ({
      id: t.id,
      name: t.title,
      to: `${at}/${t.id}`,
      by: t.dueOn ?? '9999',
      meta: t.links.filter((l) => l.id !== s.id && (l.type === 'room' || l.type === 'stuff')).map((l) => l.name),
      repeats: repeatsText(t),
      due: t.dueOn ? shortDate(t.dueOn, today) : 'No date',
      left: [t.dueOn && t.dueOn < today && 'Overdue', t.waitingOn.length > 0 && 'Waiting'],
      tone: t.dueOn && t.dueOn < today ? 'danger' : '',
      who: t.assigneeName,
      tick: t.id,
    }));
  const projects = s.projects
    .filter((p) => p.status !== 'done' && !of)
    .map((p) => ({
      id: p.id,
      name: p.name,
      to: `/projects/${p.id}`,
      by: p.targetDate ?? '9999',
      meta: [
        `Project · ${STATUS[p.status as keyof typeof STATUS]}`,
        p.progress.total > 0 && `${p.progress.done} of ${plural(p.progress.total, 'task')} done`,
      ],
      repeats: null,
      due: p.targetDate ? shortDate(p.targetDate, today) : 'No date',
      left: [],
      tone: p.targetDate && p.targetDate < today ? 'danger' : '',
      who: null,
      tick: null,
    }));
  const todo = [...routines, ...tasks, ...projects].toSorted((a, b) => a.by.localeCompare(b.by));
  if (!todo.length)
    return (
      <None icon={Wrench} title="Nothing to do">
        Add a repair, or upkeep that comes round.
      </None>
    );
  return (
    <Rows of={['What', 'Repeats', 'Due', 'Who', ...(may ? ['~Mark done'] : [])]}>
      {todo.map((t) => (
        <tr key={t.id} className="go">
          <td data-label="" className="lead">
            <Link className="title" to={t.to}>
              {t.name}
            </Link>
            <span className="meta">{t.meta.filter(Boolean).join(' · ')}</span>
          </td>
          <td data-label="Repeats">{t.repeats ?? <span className="muted">Once</span>}</td>
          <td data-label="Due">
            <span className={t.tone}>
              {t.due}
              <span className={`meta ${t.tone}`}>{t.left.filter(Boolean).join(' · ')}</span>
            </span>
          </td>
          <td data-label="Who">{t.who ?? (t.tick && <span className="muted">Nobody yet</span>)}</td>
          {may && (
            <td data-label="">
              {t.tick && (
                <button
                  type="button"
                  className="link"
                  aria-label={`Mark ${t.name} done`}
                  onClick={() => void complete({ id: t.tick, completedAt: null })}
                >
                  Mark done
                </button>
              )}
            </td>
          )}
        </tr>
      ))}
    </Rows>
  );
}
/** The Maintenance tab: what is coming up, and what was done. One of either opens in it. */
export function Maintenance({
  thing: s,
  can,
  part = '',
  gear,
}: {
  thing: Place;
  can: boolean;
  /** What is open: a task, a piece of routine maintenance or a line of the history. */
  part?: string | undefined;
  gear?: ReactNode;
}) {
  const me = useMe(),
    { access } = me,
    nav = useNavigate(),
    at = thingPath(s.kind, s.id, 'maintenance'),
    may = mayMaintain(me, s.kind),
    [open, setOpen] = useState<'add' | 'print' | null>(null);
  const line = s.history.find((h) => h.id === part),
    only = line?.jobs.length === 1 ? line.jobs[0]!.taskId : null,
    // A line of one task is that task, which has all about it. Without it, or of several, it has a page of its own.
    taskId = line ? only : (s.routines.find((r) => r.id === part)?.taskId ?? part);
  if (taskId && access.tasks !== 'none')
    return <TaskPanel key={taskId} id={taskId} order={[]} list="everyone" back={{ to: at, name: 'All maintenance' }} />;
  if (line) return <LinePage key={line.id} s={s} h={line} can={can} />;
  return (
    <>
      <SectionHead title="Maintenance" sub="Repairs and upkeep. Each one is a task, so it’s in Tasks too" gear={gear}>
        {gear && <span className="grow" />}
        {can && (may || access.tasks === 'all') && (
          <AddButton onClick={() => setOpen('add')}>Add maintenance</AddButton>
        )}
      </SectionHead>
      <h3 className="overline">Coming up</h3>
      <ComingUp s={s} />
      <History s={s} at={at} onPrint={() => setOpen('print')} />
      {s.kind !== 'house' && <Projects s={s} />}
      {open === 'add' && (
        <AddMaintenance
          s={s}
          onClose={(id) => {
            setOpen(null);
            if (id) void nav(`${at}/${id}`);
          }}
        />
      )}
      {open === 'print' && <PrintHistory s={s} onClose={() => setOpen(null)} />}
    </>
  );
}

// ── History ──────────────────────────────────────────────────────────────────────────
function History({ s, at, onPrint }: { s: Place; at: string; onPrint: () => void }) {
  const { today } = useMe(),
    [shown, show] = useState<string | null>(null),
    year = s.history.filter((h) => h.doneOn.slice(0, 4) === today.slice(0, 4)),
    car = s.kind === 'auto';
  const cost = (lines: Line[]) => {
    const all = costOfAll(lines);
    return all || lines.some((h) => costOf(h) !== null) ? money(all) : <span className="muted">None</span>;
  };
  const row = (h: Line, under = false) => (
    <tr key={h.id} className={`go ${under ? 'under' : ''}`}>
      <td data-label="" className="lead">
        <Link className="title" to={`${at}/${h.id}`}>
          {under ? fullDate(h.doneOn) : whatOf(h)}
        </Link>
        <span className="meta">
          {[
            placesOf(s, h),
            usedText(h),
            h.notes && 'Notes',
            h.purchases.length > 0 && plural(h.purchases.length, 'purchase'),
            h.files > 0 && plural(h.files, 'document'),
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </td>
      <td data-label="Done">
        <span>
          {fullDate(h.doneOn)}
          {car && <span className="meta">{about(h)}</span>}
        </span>
      </td>
      <td data-label="By">{byWhom(h)}</td>
      <td data-label="Cost" className="num">
        {cost([h])}
      </td>
    </tr>
  );
  return (
    <>
      <div className="row between wrap">
        <div>
          <h3 className="overline">History</h3>
          <p className="meta">
            {s.history.length
              ? `${plural(s.history.length, 'time')} · ${money(costOfAll(year))} this year · ${money(costOfAll(s.history))} in all`
              : 'Finishing a task adds it here. It stays even if the task is deleted'}
          </p>
        </div>
        {s.history.length > 0 && (
          <button type="button" className="btn" onClick={onPrint}>
            <Printer aria-hidden />
            Print history
          </button>
        )}
      </div>
      {s.history.length ? (
        <Rows className="history" of={['What', 'Done', 'By', 'Cost#']}>
          {seriesOf(s.history).map(({ id, name, lines }) => {
            const last = lines[0]!,
              is = shown === id;
            return lines.length === 1 ? (
              row(last)
            ) : (
              <Fragment key={id}>
                <tr>
                  <td data-label="" className="lead">
                    <button
                      type="button"
                      className="link plain"
                      aria-expanded={is}
                      onClick={() => show(is ? null : id)}
                    >
                      {is ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                      {name}
                    </button>
                    <span className="meta">
                      {[placesOf(s, last), `done ${plural(lines.length, 'time')}`].filter(Boolean).join(' · ')}
                    </span>
                  </td>
                  <td data-label="Done">
                    <span>
                      Last {fullDate(last.doneOn)}
                      {car && <span className="meta">{about(last)}</span>}
                    </span>
                  </td>
                  <td data-label="By">{byWhom(last)}</td>
                  <td data-label="Cost" className="num">
                    {cost(lines)}
                  </td>
                </tr>
                {is && lines.map((h) => row(h, true))}
              </Fragment>
            );
          })}
        </Rows>
      ) : (
        <None icon={Wrench} title="Nothing done yet">
          What you finish is kept here. You can add older work too, such as a roof from before you moved in.
        </None>
      )}
    </>
  );
}
/** The history as a page to give to whoever takes it on: no notes and no links. */
function PrintHistory({ s, onClose }: { s: Place; onClose: () => void }) {
  const { today } = useMe(),
    [costs, setCosts] = useState(true),
    receipts = new Set(s.purchases.filter((p) => p.hasReceipt).map((p) => p.id)),
    car = s.kind === 'auto';
  return (
    <Modal title="Print history" onClose={onClose}>
      <div className="stack printed">
        <p className="muted no-print">
          For a buyer, or your own files. Notes and links are left out. Your printer’s window can save it as a PDF.
        </p>
        <label className="tick no-print">
          <input type="checkbox" checked={costs} onChange={(e) => setCosts(e.target.checked)} />
          Show what it cost
        </label>
        <section className="stack sm">
          <h3>Maintenance history: {s.name}</h3>
          <p className="meta">
            {[s.make, s.model, s.serial && `${car ? 'VIN' : 'Serial number'} ${s.serial}`, `Made ${fullDate(today)}`]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <Rows
            of={['Date', 'What was done', ...(car ? ['Mileage'] : []), 'By', 'Receipt', ...(costs ? ['Cost#'] : [])]}
          >
            {s.history.map((h) => {
              const cost = costOf(h);
              return (
                <tr key={h.id}>
                  <td data-label="Date" className="no-wrap">
                    {fullDate(h.doneOn)}
                  </td>
                  <td data-label="What">{[placesOf(s, h), whatOf(h)].filter(Boolean).join(': ')}</td>
                  {car && <td data-label="Mileage">{about(h)}</td>}
                  <td data-label="By">{byWhom(h)}</td>
                  <td data-label="Receipt">
                    {h.files > 0 || h.purchases.some((p) => receipts.has(p.id)) ? 'On file' : ''}
                  </td>
                  {costs && (
                    <td data-label="Cost" className="num">
                      {cost === null ? '' : money(cost)}
                    </td>
                  )}
                </tr>
              );
            })}
          </Rows>
          {costs && <p className="strong">{money(costOfAll(s.history))} in all</p>}
        </section>
        <div className="row end no-print">
          <button type="button" className="btn primary" onClick={() => window.print()}>
            <Printer aria-hidden />
            Print or save as PDF
          </button>
        </div>
      </div>
    </Modal>
  );
}
/** One line of the history, where no one task has all about it: older work, or several jobs done together. */
function LinePage({ s, h, can }: { s: Place; h: Line; can: boolean }) {
  const go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'edit' | 'delete' | null>(null),
    at = thingPath(s.kind, s.id, 'maintenance'),
    own = h.purchases.filter((p) => !p.viaTask).map((p) => p.id),
    pay = (purchaseIds: string[]) => go('maintenance.update_history', { id: h.id, purchaseIds });
  return (
    <>
      <Link className="link to-all" to={at}>
        All maintenance
      </Link>
      <SectionHead
        title={whatOf(h)}
        sub={[fullDate(h.doneOn), s.kind === 'auto' && about(h), placesOf(s, h)].filter(Boolean).join(' · ')}
      >
        {can && (
          <button type="button" className="btn" onClick={() => setOpen('edit')}>
            <Pencil aria-hidden />
            Edit
          </button>
        )}
      </SectionHead>
      <section className="card pad stack">
        <LineFacts h={h} />
        {h.jobs.some((j) => j.taskId) && (
          <div>
            <h3>Done together</h3>
            {h.jobs.map((j) => (
              <Fact key={`${j.taskId}${j.routineId}${j.name}`} icon={Check}>
                {j.taskId ? <Link to={`${at}/${j.taskId}`}>{j.name}</Link> : j.name}
              </Fact>
            ))}
          </div>
        )}
        {h.notes && <p className="pre">{h.notes}</p>}
      </section>
      <Purchases
        bought={h.purchases}
        can={can}
        assetId={h.assetId}
        add={(id) => pay([...own, id])}
        remove={(id) => pay(own.filter((x) => x !== id))}
        kept={(p) => own.includes(p.id)}
      />
      <ItemFiles
        title="Receipts and documents"
        of={{ type: 'history', id: h.id }}
        folder={s.folder}
        root={ROOT[s.kind]}
        hint="Drop the receipt, the invoice or photos"
      />
      {can && (
        <button type="button" className="link danger to-start" onClick={() => setOpen('delete')}>
          <Trash2 aria-hidden />
          Delete from the history
        </button>
      )}
      {open === 'edit' && <LineForm s={s} line={h} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          title="Delete this from the history"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await nav(at);
            await go('maintenance.delete_history', { id: h.id }, 'Deleted');
          }}
        >
          The parts it used go back on the shelf. Its documents stay in the folder, and its purchases in Purchases.
        </Confirm>
      )}
    </>
  );
}
const LineFacts = ({ h }: { h: Line }) => (
  <dl className="facts-grid">
    <div>
      <dt>Done by</dt>
      <dd>
        {h.contactId ? (
          <Link className="inline-link" to={`/contacts/${h.contactId}`}>
            {h.shop}
          </Link>
        ) : (
          byWhom(h) || 'Someone else'
        )}
      </dd>
    </div>
    <div>
      <dt>Cost</dt>
      <dd>{costOf(h) === null ? 'None' : money(costOf(h))}</dd>
    </div>
    {h.parts.length > 0 && (
      <div>
        <dt>Used</dt>
        <dd>{usedText(h).replace(/^Used /, '')}</dd>
      </div>
    )}
  </dl>
);

// ── Writing down what was done ───────────────────────────────────────────────────────
const COMPANY = 'company',
  NOBODY = 'nobody';
interface UsedRow {
  key: string;
  on: boolean;
  place: string;
  kind: string;
  partId: string;
  quantity: string;
  brands: { id: string; name: string }[];
}
const byBrand = (p: { id: string; name: string; partNo: string; onHand: number }) => ({
  id: p.id,
  name: `${partName(p)} (${p.onHand})`,
});
/** What one time used, from what its routine takes now and what was written down for it. */
function usedRows(s: Thing, line: Line | undefined, fresh: boolean): UsedRow[] {
  const left = (line?.parts ?? []).filter((p) => p.partId),
    its = s.routines.filter((r) => line?.jobs.some((j) => j.routineId === r.id));
  const rows = its.flatMap((r) =>
    r.needs.map((n): UsedRow => {
      const parts = s.kinds.find((k) => k.id === n.kindId)?.parts ?? [],
        at = left.findIndex((p) => p.place === n.place && parts.some((x) => x.id === p.partId)),
        was = at < 0 ? undefined : left.splice(at, 1)[0];
      return {
        key: `${r.id} ${n.kindId} ${n.place}`,
        on: (fresh && parts.some((p) => p.onHand > 0)) || !!was,
        place: n.place,
        kind: n.kind,
        // The usual one comes first, unless only another is on hand.
        partId: was?.partId ?? (parts.find((p) => p.onHand > 0) ?? parts[0])?.id ?? '',
        quantity: String(was?.quantity ?? n.quantity),
        brands: parts.map(byBrand),
      };
    }),
  );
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
/** Who did some work, as its form asks and as it is sent. */
const whoFields = (
  people: { id: string; name: string }[],
  line: Line | undefined,
  contacts: boolean,
  when: (v: Values) => boolean = () => true,
): FieldSpec[] => [
  {
    name: 'by',
    label: 'Who did it',
    type: 'select',
    half: true,
    when,
    options: [
      ...people.map((p) => [p.id, p.name] as const),
      // They may have left the household since.
      ...(line?.memberId && !people.some((p) => p.id === line.memberId)
        ? [[line.memberId, line.memberName ?? 'Someone who left'] as const]
        : []),
      [COMPANY, 'A company or a shop'],
      [NOBODY, 'Someone else'],
    ],
  },
  { name: 'costCents', label: 'Cost in dollars', type: 'money', half: true, when },
  {
    name: 'shop',
    label: 'Company',
    type: 'pick',
    max: 120,
    when: (v) => when(v) && v['by'] === COMPANY,
    help: 'From Contacts, or type a new name.',
    pick: { find: contacts ? findContacts() : undefined, add: true, none: 'Not said', current: line?.shop },
  },
];
const whoFrom = (by: unknown, shop: unknown) => {
  const at = String(shop ?? ''),
    company = by === COMPANY;
  return {
    atShop: company,
    shop: company && at.startsWith(NEW) ? at.slice(NEW.length) : '',
    contactId: company && at && !at.startsWith(NEW) ? at : null,
    memberId: company || by === NOBODY || !by ? null : String(by),
  };
};
/** Correct a line of the history or, when its task was just `ticked`, fill it in. */
function LineForm({
  s,
  line: given,
  ticked = false,
  onClose,
}: {
  s: Thing;
  line: Line;
  ticked?: boolean;
  onClose: () => void;
}) {
  const act = useAct(),
    me = useMe(),
    people = usePeople(),
    car = s.kind === 'auto',
    // As it was opened, whatever is loaded meanwhile.
    [line] = useState(given),
    [rows, setRows] = useState(() => usedRows(s, given, ticked)),
    [files, setFiles] = useState<File[]>([]),
    [kind, setKind] = useState('receipt'),
    all = s.kinds.flatMap((k) => k.parts.map((p) => ({ ...p, kind: k.name }))),
    set = (key: string, to: Partial<UsedRow>) =>
      setRows((was) => was.map((x) => (x.key === key ? { ...x, ...to } : x))),
    now = s.mileage && 'estimated' in s.mileage && !s.mileage.estimated ? s.mileage.miles : undefined;
  return (
    <FormDialog
      title={ticked ? `${whatOf(line)}: done` : 'Correct what was done'}
      intro={ticked && 'It is in the history. Fill in what you know, or close this.'}
      submit="Save"
      onClose={onClose}
      initial={{
        ...line,
        // A guess is only shown: saved, it would be a reading that the real one may be refused by.
        ...(line.milesGuessed ? { miles: ticked ? now : undefined } : {}),
        by: line.atShop ? COMPANY : (line.memberId ?? NOBODY),
        shop: line.contactId ?? (line.shop ? NEW + line.shop : ''),
      }}
      fields={[
        ...(car
          ? [
              {
                name: 'miles',
                label: 'Mileage',
                type: 'number',
                half: true,
                required: !line.milesGuessed && line.miles !== null,
                placeholder: about(line),
              } satisfies FieldSpec,
            ]
          : []),
        { name: 'doneOn', label: 'Date', type: 'date', required: true, half: true },
        ...whoFields(people, line, me.access.shared_contacts !== 'none'),
        {
          name: 'other',
          label: line.jobs.length ? 'Anything else that was done' : 'What was done',
          required: !line.jobs.length,
          max: 500,
        },
        { name: 'notes', label: 'Notes for next time', type: 'textarea' },
      ]}
      more={
        <>
          {(rows.length > 0 || all.length > 0) && (
            <fieldset className="rows">
              <legend>What it used, taken off the shelf</legend>
              {rows.map((x) => (
                <div className="row" key={x.key}>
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
                        {[
                          x.place && x.kind,
                          x.brands.length === 1 && x.brands[0]!.name,
                          !x.brands.length && 'none added yet',
                        ]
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
              {all.some((p) => !rows.some((x) => x.partId === p.id)) && (
                <Choose
                  label="Add a part that was used"
                  value=""
                  options={[
                    ['', 'Add a part…'],
                    ...all
                      .filter((p) => !rows.some((x) => x.partId === p.id))
                      .map((p) => [p.id, `${p.kind}: ${byBrand(p).name}`] as const),
                  ]}
                  onChange={(partId) => {
                    const p = all.find((x) => x.id === partId);
                    if (p)
                      setRows((was) => [
                        ...was,
                        {
                          key: p.id,
                          on: true,
                          place: '',
                          kind: p.kind,
                          partId: p.id,
                          quantity: '1',
                          brands: [byBrand(p)],
                        },
                      ]);
                  }}
                />
              )}
            </fieldset>
          )}
          {ticked && me.access.documents === 'all' && (
            <Receipts files={files} setFiles={setFiles} kind={kind} setKind={setKind} />
          )}
        </>
      }
      onSubmit={async ({ by, shop, ...v }) => {
        const parts = rows
            .filter((x) => x.on)
            .map((x) => ({ partId: x.partId, place: x.place, quantity: Number(x.quantity) })),
          { miles, ...rest } = changed(line, {
            ...v,
            ...whoFrom(by, shop),
            // The name of a contact is the contact's: sent, it would be a second one.
            ...(shop === line.contactId ? { shop: line.shop } : {}),
          }) as Record<string, unknown>;
        if ('shop' in rest || 'contactId' in rest || 'atShop' in rest || 'memberId' in rest)
          Object.assign(rest, whoFrom(by, shop));
        await (files.length ? call : act)('maintenance.update_history', {
          id: line.id,
          ...rest,
          parts,
          ...(typeof miles === 'number' ? { miles } : {}),
        });
        if (!files.length) return;
        // It is written down: a file that can't be added is said so, and can be added on its page.
        await uploadAll(files, { kind, for: { type: 'history', id: line.id } });
        await refresh();
      }}
    />
  );
}
function Receipts({
  files,
  setFiles,
  kind,
  setKind,
}: {
  files: File[];
  setFiles: (of: (was: File[]) => File[]) => void;
  kind: string;
  setKind: (k: string) => void;
}) {
  return (
    <fieldset className="rows">
      <legend>Receipts and documents</legend>
      {files.map((f, n) => (
        <Fact
          // oxlint-disable-next-line react/no-array-index-key -- the same file can be chosen twice
          key={n}
          icon={FileText}
          meta={fileSize(f.size)}
          end={
            <button
              type="button"
              className="icon-btn"
              aria-label={`Leave out ${f.name}`}
              onClick={() => setFiles((was) => was.filter((_, i) => i !== n))}
            >
              <X aria-hidden />
            </button>
          }
        >
          {f.name}
        </Fact>
      ))}
      <div className="row wrap">
        <select
          className="input slim"
          aria-label="What they are"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          {kindOptions().map(([v, t]) => (
            <option key={v} value={v}>
              {t}
            </option>
          ))}
        </select>
        <label className="btn">
          <Paperclip aria-hidden />
          Choose files
          <input
            className="sr"
            type="file"
            multiple
            onChange={(e) => {
              const chosen = [...(e.target.files ?? [])];
              setFiles((was) => [...was, ...chosen]);
              e.target.value = '';
            }}
          />
        </label>
      </div>
    </fieldset>
  );
}
/** Over another page, once maintenance is ticked there: what was done, to fill in. */
export function LineAfter({ id, assetId, type, onClose }: Ticked & { onClose: () => void }) {
  const s = useThing(type, assetId),
    line = s?.history.find((h) => h.id === id);
  return s && line ? <LineForm s={s} line={line} ticked onClose={onClose} /> : null;
}

// ── Adding some ──────────────────────────────────────────────────────────────────────
interface Need {
  key: number;
  place: string;
  /** A kind's id, or a new one's name after `NEW`. */
  kind: string;
  quantity: string;
}
let made = 0;
const newNeed = (n: Partial<Need> = {}): Need => ({ key: ++made, place: '', kind: '', quantity: '1', ...n });
const needsFrom = (s: Thing, rows: Need[]) =>
  rows
    .filter((r) => r.kind)
    .map((r) => ({ kind: kindName(s.kinds, r.kind), place: r.place.trim(), quantity: Number(r.quantity) }));
/** What routine maintenance uses each time, and where each goes. */
const NeedRows = ({ s, rows, set }: { s: Thing; rows: Need[]; set: (rows: Need[]) => void }) => {
  const change = (key: number, to: Partial<Need>) => set(rows.map((r) => (r.key === key ? { ...r, ...to } : r)));
  return (
    <fieldset className="rows">
      <legend>What it uses each time</legend>
      {rows.map((r, n) => (
        <div className="need-row" key={r.key}>
          <Picker
            label={`Part ${n + 1}`}
            max={120}
            value={r.kind}
            options={s.kinds.map((k) => ({ id: k.id, name: k.name }))}
            add
            none="Which part or supply"
            onChange={(kind) => change(r.key, { kind })}
          />
          <input
            className="input"
            aria-label={`Part ${n + 1}, where it goes`}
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
            aria-label={`Part ${n + 1}, how many`}
            value={r.quantity}
            onChange={(e) => change(r.key, { quantity: e.target.value })}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove part ${n + 1}`}
            onClick={() => set(rows.filter((x) => x.key !== r.key))}
          >
            <X aria-hidden />
          </button>
        </div>
      ))}
      <button type="button" className="link" onClick={() => set([...rows, newNeed()])}>
        <Plus aria-hidden />
        {rows.length ? 'Add another' : 'Add a part or supply it uses'}
      </button>
    </fieldset>
  );
};
const UNITS = [
  ['day', 'Days'],
  ['week', 'Weeks'],
  ['month', 'Months'],
  ['year', 'Years'],
] as const;
const MILES_HELP = 'Fill in miles, a time, or both. Whichever comes first counts.';
/** A repair, upkeep that comes round, or work that is done already. */
export function AddMaintenance({
  s,
  roomId,
  onClose,
}: {
  s: Place;
  /** The room it starts in. */
  roomId?: string;
  /** With the id of what was added. */
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    me = useMe(),
    people = usePeople(),
    [rows, setRows] = useState<Need[]>([]),
    car = s.kind === 'auto',
    may = mayMaintain(me, s.kind),
    done = (v: Values) => v['when'] === 'done',
    again = (v: Values) => !done(v) && v['repeats'] === 'again',
    atMiles = (v: Values) => !done(v) && v['repeats'] === 'miles',
    once = (v: Values) => !done(v) && v['repeats'] === 'no';
  const fields: FieldSpec[] = [
    { name: 'name', label: 'What', required: true, max: 200, placeholder: car ? 'Change the oil' : 'Fix the drain' },
    {
      name: 'when',
      label: 'Is it done already?',
      type: 'select',
      half: true,
      options: [
        ...(me.access.tasks === 'all' ? [['todo', 'No, still to do'] as const] : []),
        ['done', 'Yes, add it to the history'],
      ],
    },
    {
      name: 'repeats',
      label: 'Does it repeat?',
      type: 'select',
      half: true,
      when: (v) => !done(v),
      options: [
        ['no', 'No, once'],
        ...(may ? [['again', 'Yes, again and again'] as const] : []),
        ...(may && car ? [['miles', 'Once, at a mileage'] as const] : []),
      ],
    },
    { name: 'dueOn', label: 'Due', type: 'date', half: true, when: once },
    ...(car
      ? ([
          {
            name: 'everyMiles',
            label: 'Every how many miles',
            type: 'number',
            half: true,
            when: again,
            placeholder: '5000',
          },
        ] satisfies FieldSpec[])
      : []),
    {
      name: 'every',
      label: car ? 'Or every how long' : 'Every',
      type: 'number',
      half: true,
      required: !car,
      when: again,
      placeholder: '6',
    },
    {
      name: 'unit',
      label: 'Counted in',
      type: 'select',
      half: true,
      when: again,
      options: [...UNITS],
      ...(car ? { help: MILES_HELP } : {}),
    },
    { name: 'onceMiles', label: 'At this mileage', type: 'number', required: true, half: true, when: atMiles },
    ...(car
      ? ([
          { name: 'sinceMiles', label: 'Last done at, in miles', type: 'number', half: true, when: again },
        ] satisfies FieldSpec[])
      : ([
          {
            name: 'repeatAnchor',
            label: 'The next one counts from',
            type: 'select',
            half: true,
            when: again,
            options: [
              ['done', 'The day it is done'],
              ['due', 'The day it was due'],
            ],
          },
        ] satisfies FieldSpec[])),
    {
      name: 'sinceOn',
      label: 'Last done on, if you know',
      type: 'date',
      half: true,
      when: again,
      help: 'It is first due that long after. Without one, that long from today.',
    },
    {
      name: 'assigneeId',
      label: 'Who',
      type: 'select',
      half: true,
      when: (v) => !done(v),
      options: [['', 'Nobody yet'], ...people.map((p) => [p.id, p.name] as const)],
    },
    { name: 'doneOn', label: 'Done on', type: 'date', required: true, half: true, when: done },
    ...(car
      ? ([{ name: 'miles', label: 'Mileage then', type: 'number', half: true, when: done }] satisfies FieldSpec[])
      : []),
    ...whoFields(people, undefined, me.access.shared_contacts !== 'none', done),
    ...(s.rooms
      ? whereFields({ rooms: s.rooms, appliances: s.appliances ?? [] }).map((f) =>
          f.name === 'roomId' ? { ...f, when: (v: Values) => !done(v) } : f,
        )
      : []),
    {
      name: 'steps',
      label: 'How to do it, a step on each line',
      type: 'textarea',
      when: (v) => again(v) || atMiles(v),
    },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  return (
    <FormDialog
      title={`Add maintenance for ${s.name}`}
      intro="You can add links, purchases and documents next."
      submit="Add"
      onClose={() => onClose()}
      fields={fields}
      initial={{
        when: me.access.tasks === 'all' ? 'todo' : 'done',
        repeats: 'no',
        every: car ? undefined : 3,
        unit: 'month',
        repeatAnchor: 'done',
        assigneeId: me.member.id,
        doneOn: me.today,
        by: me.member.id,
        roomId,
      }}
      more={(v) => (again(v) || atMiles(v)) && <NeedRows s={s} rows={rows} set={setRows} />}
      onSubmit={async (v) => {
        const on = String(v['applianceId'] || s.id),
          type: AssetKind = on === s.id ? s.kind : 'stuff',
          name = String(v['name']),
          notes = String(v['notes'] ?? ''),
          rooms = v['roomId'] && type === 'house' ? [String(v['roomId'])] : [];
        if (done(v)) {
          const { id } = await act('maintenance.add_history', {
            assetId: on,
            doneOn: v['doneOn'],
            other: name,
            notes,
            costCents: v['costCents'] ?? null,
            ...(typeof v['miles'] === 'number' ? { miles: v['miles'] } : {}),
            ...whoFrom(v['by'], v['shop']),
          } as ActionInput<'maintenance.add_history'>);
          onClose(id);
          return;
        }
        const assigneeId = v['assigneeId'] || null;
        if (once(v)) {
          const { id } = await act('tasks.create', {
            title: name,
            notes,
            assigneeId,
            dueOn: v['dueOn'] || null,
            links: [{ type, id: on }, ...rooms.map((id) => ({ type: 'room', id }))],
          } as ActionInput<'tasks.create'>);
          onClose(id);
          return;
        }
        const { taskId } = await act('maintenance.create_routine', {
          assetId: on,
          name,
          notes,
          assigneeId,
          steps: v['steps'] ?? '',
          parts: needsFrom(s, rows),
          ...(atMiles(v)
            ? { onceMiles: v['onceMiles'] }
            : {
                repeat: v['every'] ? { every: v['every'], unit: v['unit'] } : null,
                ...(car ? { everyMiles: v['everyMiles'] ?? null } : { repeatAnchor: v['repeatAnchor'] }),
                ...(typeof v['sinceMiles'] === 'number' ? { sinceMiles: v['sinceMiles'] } : {}),
                ...(v['sinceOn'] ? { sinceOn: v['sinceOn'] } : {}),
              }),
          ...(rooms.length ? { roomIds: rooms } : {}),
        } as ActionInput<'maintenance.create_routine'>);
        onClose(taskId);
      }}
    />
  );
}

// ── On its task ──────────────────────────────────────────────────────────────────────
/** How routine maintenance is done and what it takes and, for a car, how often. */
function RoutineForm({ s, r, onClose }: { s: Place; r: Routine; onClose: () => void }) {
  const act = useAct(),
    car = s.kind === 'auto',
    // As it was opened, whatever is loaded meanwhile.
    [was] = useState(r),
    [specs, setSpecs] = useState(r.specs),
    [roomIds, setRooms] = useState(r.roomIds),
    [rows, setRows] = useState(() =>
      r.needs.map((n) => newNeed({ place: n.place, kind: n.kindId, quantity: String(n.quantity) })),
    ),
    again = (v: Values) => v['how'] === 'again';
  const lines = s.specs.flatMap((c) =>
      c.lines.map((l) => ({ id: l.id, name: l.name, meta: [c.name, l.value].filter(Boolean).join(' · ') })),
    ),
    ticks = (
      legend: string,
      of: { id: string; name: string; meta?: string }[],
      on: string[],
      set: (ids: string[]) => void,
    ) =>
      of.length > 0 && (
        <fieldset className="rows">
          <legend>{legend}</legend>
          <div className="picks">
            {of.map((x) => (
              <label key={x.id} className="tick">
                <input
                  type="checkbox"
                  checked={on.includes(x.id)}
                  onChange={(e) => set(e.target.checked ? [...on, x.id] : on.filter((y) => y !== x.id))}
                />
                <span>
                  {x.name}
                  {x.meta && <span className="meta">{x.meta}</span>}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      );
  return (
    <FormDialog
      title={`${r.name}: how it’s done`}
      submit="Save"
      onClose={onClose}
      initial={{
        ...was,
        every: was.repeat?.every,
        unit: was.repeat?.unit ?? 'month',
        // One that didn't count by miles until now starts from here.
        ...(!was.everyMiles && !was.sinceMiles ? { sinceMiles: s.mileage?.miles } : {}),
        how: was.onceMiles ? 'once' : 'again',
      }}
      fields={[
        ...(car
          ? ([
              {
                name: 'how',
                label: 'When it is due',
                type: 'select',
                options: [
                  ['again', 'Again and again'],
                  ['once', 'Once, at a mileage'],
                ],
              },
              { name: 'everyMiles', label: 'Every how many miles', type: 'number', half: true, when: again },
              { name: 'every', label: 'Or every how long', type: 'number', half: true, when: again },
              {
                name: 'unit',
                label: 'Counted in',
                type: 'select',
                half: true,
                when: again,
                options: [...UNITS],
                help: MILES_HELP,
              },
              { name: 'onceMiles', label: 'At this mileage', type: 'number', required: true, when: (v) => !again(v) },
              // What was done counts once there is any.
              ...(was.last
                ? []
                : ([
                    { name: 'sinceMiles', label: 'Last done at, in miles', type: 'number', half: true, when: again },
                    { name: 'sinceOn', label: 'Last done on', type: 'date', half: true, when: again },
                  ] satisfies FieldSpec[])),
            ] satisfies FieldSpec[])
          : []),
        { name: 'steps', label: 'How to do it, a step on each line', type: 'textarea' },
      ]}
      more={
        <>
          <NeedRows s={s} rows={rows} set={setRows} />
          {ticks('Sizes and specs to have ready', lines, specs, setSpecs)}
          {was.assetId === s.id && s.rooms && ticks('Rooms it is for', s.rooms, roomIds, setRooms)}
        </>
      }
      onSubmit={({ how, every, unit, sinceMiles, sinceOn, steps, everyMiles, onceMiles }) => {
        const same = was.repeat && was.repeat.every === every && was.repeat.unit === unit,
          input = {
            steps: String(steps ?? ''),
            specs,
            ...(s.kind === 'house' && was.assetId === s.id ? { roomIds } : {}),
            ...(!car
              ? {}
              : how === 'once'
                ? { everyMiles: null, repeat: null, onceMiles }
                : {
                    onceMiles: null,
                    everyMiles: everyMiles ?? null,
                    repeat: same ? was.repeat : every ? { every, unit } : null,
                  }),
            ...(car && typeof sinceMiles === 'number' ? { sinceMiles } : {}),
            ...(car && sinceOn ? { sinceOn } : {}),
          };
        return act('maintenance.update_routine', {
          id: was.id,
          ...changed(was, input),
          parts: needsFrom(s, rows),
        } as ActionInput<'maintenance.update_routine'>);
      }}
    />
  );
}
/** The sizes and specs it needs, large enough to read from under a car. */
const Ready = ({ lines }: { lines: { id: string; name: string; value: string }[] }) => (
  <dl className="facts-grid tight need">
    {lines.map((l) => (
      <div key={l.id}>
        <dt>{l.name}</dt>
        <dd>{l.value || 'Not added'}</dd>
      </div>
    ))}
  </dl>
);
/** On a task that is routine maintenance: how it is done, what it takes and where that goes, and the times before. */
export function TaskRoutine({
  type,
  assetId,
  id,
  taskId,
}: {
  type: AssetKind;
  assetId: string;
  id: string;
  taskId: string;
}) {
  const me = useMe(),
    can = mayMaintain(me, type),
    s = useThing(type, assetId) as Place | undefined,
    r = s?.routines.find((x) => x.id === id),
    [open, setOpen] = useState(false);
  if (!s || !r) return null;
  const steps = stepsOf(r),
    ready = s.specs.flatMap((c) => c.lines.filter((l) => r.specs.includes(l.id))),
    places = r.needs.some((n) => n.place),
    before = timesOf(s, r.id).filter((h) => !h.jobs.some((j) => j.taskId === taskId)),
    at = thingPath(type, assetId, 'maintenance');
  return (
    <>
      <section className="card pad stack sm">
        <div className="row between wrap">
          <h2>How it’s done</h2>
          {can && (
            <button type="button" className="link" onClick={() => setOpen(true)}>
              <Pencil aria-hidden />
              Edit<span className="sr"> how it’s done</span>
            </button>
          )}
        </div>
        {type === 'auto' && <p>{[rhythm(r), leftText(r)].join(' · ')}</p>}
        {ready.length > 0 && <Ready lines={ready} />}
        {places && (
          <div className="table-wrap">
            <table className="adapt">
              <thead>
                <tr>
                  <th>Where it goes</th>
                  <th>What goes there</th>
                  <th>Last changed</th>
                </tr>
              </thead>
              <tbody>
                {r.needs.map((n) => {
                  const last = lastChanged(s, r, n);
                  return (
                    <tr key={`${n.kindId} ${n.place}`}>
                      <td data-label="" className="lead">
                        <span className="title">{n.place || 'Anywhere'}</span>
                      </td>
                      <td data-label="Takes" className="strong">
                        {n.quantity > 1 ? `${n.kind}, ${n.quantity}` : n.kind}
                      </td>
                      <td data-label="Last changed">
                        {last ? fullDate(last) : <span className="muted">Not yet</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {[...new Set(r.needs.map((n) => n.kindId))].map((kindId) => {
          const its = r.needs.filter((n) => n.kindId === kindId),
            need = its.reduce((n, x) => n + x.quantity, 0),
            fits = s.kinds.find((k) => k.id === kindId)?.parts ?? [],
            onHand = fits.reduce((n, p) => n + p.onHand, 0),
            // The usual one comes first, unless only another is on the shelf.
            p = fits.find((x) => x.onHand) ?? fits[0];
          return (
            <div className="need-part" key={kindId}>
              <div className="row between wrap">
                <span>
                  <span className="strong">{need > 1 ? `${its[0]!.kind}, ${need}` : its[0]!.kind}</span>
                  <span className="meta">{p ? partName(p) : 'None added yet'}</span>
                </span>
                <Shelf n={onHand} need={need} />
              </div>
              {p && <StoreLinks stores={p.stores} />}
            </div>
          );
        })}
        {steps.length > 0 && <Steps steps={steps} />}
        {!r.needs.length && !steps.length && !ready.length && (
          <p className="muted">Add the steps and what it uses, to have them here each time.</p>
        )}
      </section>
      {before.length > 0 && (
        <section className="card pad stack sm">
          <h2>Times before</h2>
          <div>
            {before.slice(0, 12).map((h) => (
              <Fact
                key={h.id}
                icon={Check}
                meta={[type === 'auto' && about(h), h.notes, usedText(h)].filter(Boolean).join(' · ')}
                end={byWhom(h)}
              >
                <Link to={`${at}/${h.id}`}>{fullDate(h.doneOn)}</Link>
              </Fact>
            ))}
          </div>
        </section>
      )}
      {open && <RoutineForm s={s} r={r} onClose={() => setOpen(false)} />}
    </>
  );
}
/** On a finished task: what it says in the history of what it was for, with a way to correct that. */
export function TaskDone({ type, assetId, id, name }: { type: AssetKind; assetId: string; id: string; name: string }) {
  const me = useMe(),
    s = useThing(type, assetId),
    h = s?.history.find((x) => x.id === id),
    [open, setOpen] = useState(false);
  if (!s || !h) return null;
  return (
    <section className="card pad stack sm">
      <div className="row between wrap">
        <div>
          <h2>In the history</h2>
          <p className="meta">
            <Link className="inline-link" to={`${ASSET_PATHS[type]}/${assetId}/maintenance`}>
              {name}
            </Link>
            {type === 'auto' && ` · ${about(h)}`}
          </p>
        </div>
        {mayMaintain(me, type) && (
          <button type="button" className="link" onClick={() => setOpen(true)}>
            <Pencil aria-hidden />
            Edit<span className="sr"> what was done</span>
          </button>
        )}
      </div>
      <LineFacts h={h} />
      {h.other && <p>Also: {h.other}</p>}
      {h.notes && <p className="pre">{h.notes}</p>}
      {open && <LineForm s={s} line={h} onClose={() => setOpen(false)} />}
    </section>
  );
}

/** Jobs with several steps, each a project of its own. */
function Projects({ s }: { s: Thing }) {
  const { access } = useMe(),
    act = useAct(),
    go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'link' | 'start' | null>(null),
    to = { type: s.kind, id: s.id };
  if (access.projects === 'none') return null;
  return (
    <section className="card pad stack sm">
      <div className="row between wrap">
        <div>
          <h2>Projects</h2>
          <p className="meta">For big jobs, with their own tasks and budget.</p>
        </div>
        {access.projects === 'all' && (
          <span className="row wrap">
            <button type="button" className="link" onClick={() => setOpen('link')}>
              <Link2 aria-hidden />
              Link one
            </button>
            <button type="button" className="link" onClick={() => setOpen('start')}>
              <Plus aria-hidden />
              Start one
            </button>
          </span>
        )}
      </div>
      {s.projects.length > 0 && (
        <div>
          {s.projects.map((p) => (
            <Fact
              key={p.id}
              icon={Layers}
              meta={[STATUS[p.status as keyof typeof STATUS], p.spentCents > 0 && money(p.spentCents)]
                .filter(Boolean)
                .join(' · ')}
              end={
                access.projects === 'all' && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Unlink ${p.name}`}
                    onClick={() => void go('projects.unlink', { id: p.id, to }, 'Project unlinked')}
                  >
                    <X aria-hidden />
                  </button>
                )
              }
            >
              <Link to={`/projects/${p.id}`}>{p.name}</Link>
            </Fact>
          ))}
        </div>
      )}
      {open === 'link' && (
        <LinkPicker
          types={['project']}
          onClose={() => setOpen(null)}
          onPick={(p) => go('projects.link', { id: p.id, to }, 'Project linked')}
        />
      )}
      {open === 'start' && (
        <FormDialog
          narrow
          title={`Start a project for ${s.name}`}
          submit="Add project"
          onClose={() => setOpen(null)}
          fields={[{ name: 'name', label: 'Name', required: true, max: 100 }]}
          onSubmit={async (v) => {
            const { id } = await act('projects.create', { name: String(v['name']), links: [to] });
            await nav(`/projects/${id}`);
          }}
        />
      )}
    </section>
  );
}

import type { ActionInput } from '@lp/server/api';
import { everyText } from '@lp/shared';
import {
  Camera,
  DoorOpen,
  FileText,
  House as HouseIcon,
  Layers,
  Package,
  Paperclip,
  Pencil,
  Plus,
  Refrigerator,
  ShoppingCart,
  Trash2,
  Wrench,
} from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router';
import { ItemFiles } from '../files.tsx';
import { DeleteKind, PartForm, RenameKind, Specs, State, StoreLinks } from '../kept.tsx';
import { refresh, uploadFile, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { changed } from '../lib/changed.ts';
import { NEW, findPurchases } from '../lib/choices.ts';
import { fullDate, money, plural, shortDate } from '../lib/format.ts';
import {
  WHOLE,
  housePath,
  leftText,
  linesOf,
  placesOf,
  type Appliance,
  type House,
  type HouseLine,
  type Line,
  type Paint,
  type Room,
  type Routine,
} from '../lib/house.ts';
import { useWide } from '../lib/layout.ts';
import { Bar, Fact, Panes, Related } from '../panes.tsx';
import { LANDSCAPE, PhotoCrop } from '../photo-crop.tsx';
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
  SectionHead,
  fileHref,
  usePeople,
  type FieldSpec,
} from '../ui.tsx';
import { Count, DoneForm, NeedRows, canMaintain, needsFrom, type Need } from './house-cards.tsx';
import { ProjectForm, STATUS } from './projects.tsx';
import { LinkedTasks } from './tasks.tsx';

const TABS = [
  ['maintenance', 'Maintenance'],
  ['projects', 'Projects'],
  ['supplies', 'Supplies'],
  ['appliances', 'Appliances'],
  ['rooms', 'Rooms and paint'],
  ['documents', 'Documents'],
] as const;
type Tab = (typeof TABS)[number][0];

/** The house's newest photo, or a drawing until there is one this person can see. */
function Photo({ id, alt = '' }: { id: string | null; alt?: string }) {
  const { access } = useMe();
  return id && access.documents !== 'none' ? <img src={fileHref(id)} alt={alt} /> : <HouseIcon aria-hidden />;
}
const HouseRow = ({ h, on }: { h: HouseLine; on: boolean }) => (
  <Link className="line tall auto-line" to={housePath(h.id)} aria-current={on ? 'true' : undefined}>
    <span className="car-thumb house">
      <Photo id={h.photoId} />
    </span>
    <span className="grow">
      <span className="title">{h.name}</span>
      {h.routines > 0 && (
        <span className={`meta ${h.overdue ? 'danger' : h.soon ? 'warning' : ''}`}>
          {h.overdue ? `${h.overdue} overdue` : h.soon ? `${h.soon} due soon` : 'All on track'}
        </span>
      )}
    </span>
  </Link>
);
function HouseForm({ h, onClose }: { h?: House; onClose: (id?: string) => void }) {
  const act = useAct(),
    me = useMe(),
    [was] = useState(h),
    { data: categories, error } = useAction('purchases.list_categories', {}, !h),
    home = categories?.find((c) => c.kind === 'property');
  if (!h && !categories) return error ? <Problem error={error} /> : null;
  if (!h && !home)
    return (
      <Confirm title="Add a house" action="Close" onClose={() => onClose()} onConfirm={() => Promise.resolve()}>
        A house is a purchase in a category for homes and land, and there is none yet. The Owner can add one in
        Purchases.
      </Confirm>
    );
  return (
    <FormDialog
      title={h ? `Edit ${h.name}` : 'Add a house'}
      submit={h ? 'Save' : 'Add house'}
      onClose={() => onClose()}
      initial={h ? { item: h.name, location: h.address, purchasedOn: h.purchasedOn } : { purchasedOn: me.today }}
      intro={!h && 'It is kept in Purchases too, where its price and closing papers go.'}
      fields={[
        { name: 'item', label: 'What you call it', required: true, max: 160, placeholder: 'The lake house' },
        { name: 'location', label: 'Address', max: 120 },
        { name: 'purchasedOn', label: 'Bought', type: 'date', required: true },
      ]}
      onSubmit={async (v) => {
        if (was)
          await act('purchases.update', {
            id: was.id,
            ...changed({ item: was.name, location: was.address, purchasedOn: was.purchasedOn }, v),
          });
        else
          onClose(
            (await act('purchases.create', { ...v, categoryId: home!.id } as ActionInput<'purchases.create'>)).id,
          );
      }}
    />
  );
}

const Heads = ({ of }: { of: string[] }) => (
  <thead>
    <tr>
      {of.map((x) => (
        <th key={x}>{x.startsWith('~') ? <span className="sr">{x.slice(1)}</span> : x}</th>
      ))}
    </tr>
  </thead>
);
const Rows = ({ of, className = '', children }: { of: string[]; className?: string; children: ReactNode }) => (
  <div className="card clip">
    <div className="table-wrap">
      <table className={`adapt autos ${className}`}>
        <Heads of={of} />
        <tbody>{children}</tbody>
      </table>
    </div>
  </div>
);
const Add = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button type="button" className="btn" onClick={onClick}>
    <Plus aria-hidden />
    {children}
  </button>
);

// ── Routine maintenance ──────────────────────────────────────────────────────────────
/** The rooms and appliances to choose one of. */
const whereFields = (h: House): FieldSpec[] => [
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
function RoutineForm({ h, roomId, onClose }: { h: House; roomId?: string | undefined; onClose: () => void }) {
  const act = useAct(),
    { member, access } = useMe(),
    people = usePeople(),
    [rows, setRows] = useState<Need[]>([]);
  return (
    <FormDialog
      title="Add routine maintenance"
      submit="Add"
      onClose={onClose}
      initial={{ every: 3, unit: 'month', repeatAnchor: 'done', assigneeId: member.id, roomId }}
      fields={[
        { name: 'name', label: 'What to do', required: true, max: 200, placeholder: 'Change the furnace filters' },
        { name: 'every', label: 'Repeats every', type: 'number', required: true, half: true },
        {
          name: 'unit',
          label: 'Counted in',
          type: 'select',
          half: true,
          options: [
            ['day', 'Days'],
            ['week', 'Weeks'],
            ['month', 'Months'],
            ['year', 'Years'],
          ],
        },
        {
          name: 'repeatAnchor',
          label: 'The next one counts from',
          type: 'select',
          options: [
            ['done', 'The day it is marked done'],
            ['due', 'The day it was due'],
          ],
        },
        {
          name: 'lastDoneOn',
          label: 'Last done on, if you know',
          type: 'date',
          half: true,
          help: 'It is first due that long after. Without one, that long from today.',
        },
        ...(access.tasks === 'own'
          ? []
          : [
              {
                name: 'assigneeId',
                label: 'Whose task it is',
                type: 'select',
                half: true,
                options: [['', 'Nobody yet'], ...people.map((p) => [p.id, p.name] as const)],
              } satisfies FieldSpec,
            ]),
        ...whereFields(h),
        { name: 'steps', label: 'How to do it, a step on each line', type: 'textarea' },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      more={<NeedRows h={h} rows={rows} set={setRows} />}
      onSubmit={({ every, unit, lastDoneOn, roomId: room, applianceId, ...v }) =>
        act('house.create_routine', {
          ...v,
          homeId: h.id,
          repeat: { every, unit },
          ...(lastDoneOn ? { lastDoneOn } : {}),
          roomIds: room ? [room] : [],
          applianceIds: applianceId ? [applianceId] : [],
          supplies: needsFrom(h, rows),
        } as ActionInput<'house.create_routine'>)
      }
    />
  );
}
function Routines({ h, list, can }: { h: House; list: Routine[]; can: boolean }) {
  const { today } = useMe(),
    [done, setDone] = useState<Routine | null>(null);
  return (
    <>
      <Rows
        className="routines upkeep"
        of={['Task', 'Repeats', 'Last done', 'Next due', 'Status', ...(can ? ['~Mark done'] : [])]}
      >
        {list.map((r) => (
          <tr key={r.id} className="go">
            <td data-label="" className="lead">
              <Link className="title" to={`/tasks/${r.taskId}`}>
                {r.name}
              </Link>
              <span className="meta">{placesOf(h, r) || WHOLE}</span>
              {r.links.length + r.files > 0 && (
                <span className="meta has">
                  <Paperclip aria-hidden />
                  {[r.links.length && plural(r.links.length, 'link'), r.files && plural(r.files, 'document')]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              )}
            </td>
            <td data-label="Repeats">{r.repeat ? everyText({ everyMiles: null, repeat: r.repeat }) : 'Once'}</td>
            <td data-label="Last done">
              {r.times[0] ? fullDate(r.times[0].doneOn) : <span className="muted">Not logged yet</span>}
            </td>
            <td data-label="Next due">
              {r.state === 'done' ? (
                <span className="muted">Not again</span>
              ) : (
                <span className="used">
                  <span>{r.dueOn ? shortDate(r.dueOn, today) : 'No date'}</span>
                  <Bar value={r.used} of={1} tone={r.state === 'ok' ? '' : 'warn'} />
                  {r.dueOn && <span className="meta">{leftText(r)}</span>}
                </span>
              )}
            </td>
            <td data-label="Status" className={r.state === 'ok' ? 'calm' : ''}>
              <State r={r} />
            </td>
            {can && (
              <td data-label="">
                {r.state !== 'done' && (
                  <button type="button" className="link" aria-label={`Mark ${r.name} done`} onClick={() => setDone(r)}>
                    Mark done
                  </button>
                )}
              </td>
            )}
          </tr>
        ))}
      </Rows>
      {done && <DoneForm h={h} r={done} onClose={() => setDone(null)} />}
    </>
  );
}
function Maintenance({ h }: { h: House }) {
  const me = useMe(),
    can = canMaintain(me),
    [adding, setAdding] = useState(false);
  return (
    <>
      <SectionHead
        title="Routine maintenance"
        sub="Repeating tasks for the house. Each shows in Tasks when it is nearly due"
      >
        {can && <Add onClick={() => setAdding(true)}>Add routine maintenance</Add>}
      </SectionHead>
      {h.routines.length ? (
        <Routines h={h} list={h.routines} can={can} />
      ) : (
        <div className="card">
          <Empty icon={Wrench} title="No routine maintenance yet">
            Add what comes round, such as changing the furnace filters every 90 days.
          </Empty>
        </div>
      )}
      <LinkedTasks tasks={h.tasks} link={{ type: 'purchase', id: h.id }} name={h.name} title="Other tasks" />
      {adding && <RoutineForm h={h} onClose={() => setAdding(false)} />}
    </>
  );
}

// ── Projects ─────────────────────────────────────────────────────────────────────────
const TINT = { active: 'amber', planned: 'plum', on_hold: 'quiet', done: 'green' } as const;
const ProjectRows = ({ h, list }: { h: House; list: House['projects'] }) => {
  const { today, access } = useMe();
  return (
    <Rows of={['Project', 'Status', 'When', ...(access.tasks === 'none' ? [] : ['Tasks']), 'Cost']}>
      {list.map((p) => (
        <tr key={p.id} className="go">
          <td data-label="" className="lead">
            <Link className="title" to={`/projects/${p.id}`}>
              {p.name}
            </Link>
            <span className="meta">{placesOf(h, p) || WHOLE}</span>
          </td>
          <td data-label="Status">
            <Badge tint={TINT[p.status as keyof typeof TINT]}>{STATUS[p.status as keyof typeof STATUS]}</Badge>
          </td>
          <td data-label="When">{shortDate(p.targetDate ?? p.startedOn, today)}</td>
          {access.tasks !== 'none' && (
            <td data-label="Tasks">
              {p.progress.total ? (
                `${p.progress.done} of ${p.progress.total} done`
              ) : (
                <span className="muted">None</span>
              )}
            </td>
          )}
          <td data-label="Cost">{p.spentCents ? money(p.spentCents) : <span className="muted">Nothing yet</span>}</td>
        </tr>
      ))}
    </Rows>
  );
};
function Projects({ h }: { h: House }) {
  const { access } = useMe(),
    nav = useNavigate(),
    [adding, setAdding] = useState(false);
  return (
    <>
      <SectionHead title="Projects" sub="Repairs and bigger work, from Projects">
        {access.projects === 'all' && <Add onClick={() => setAdding(true)}>New project</Add>}
      </SectionHead>
      {h.projects.length ? (
        <ProjectRows h={h} list={h.projects} />
      ) : (
        <div className="card">
          <Empty icon={Layers} title="No projects yet">
            Add one for a repair or an improvement, with what was bought for it and notes for next time.
          </Empty>
        </div>
      )}
      {adding && (
        <ProjectForm
          house={h}
          onClose={(id) => {
            setAdding(false);
            if (id) void nav(`/projects/${id}`);
          }}
        />
      )}
    </>
  );
}

// ── Supplies ─────────────────────────────────────────────────────────────────────────
function Supplies({ h, can }: { h: House; can: boolean }) {
  const of = { type: 'house' as const, id: h.id, kinds: h.kinds, appliances: h.appliances },
    [open, setOpen] = useState<{ line?: Line } | null>(null),
    [kind, setKind] = useState<{ id: string; name: string; rename: boolean } | null>(null),
    lines = linesOf(h),
    groups = [...new Set(lines.map((l) => l.group))],
    heads = ['Supply', 'Used for', 'On hand', 'Where to buy', ...(can ? ['~Change'] : [])];
  return (
    <>
      <SectionHead title="Supplies and parts" sub="How many are on hand, what each is for, and where to buy more">
        {can && <Add onClick={() => setOpen({})}>Add a supply</Add>}
      </SectionHead>
      {lines.length ? (
        <Rows of={heads} className="supplies">
          {groups.map((g) => (
            <Fragment key={g}>
              {groups.length > 1 && (
                <tr className="kind">
                  <td data-label="" className="lead" colSpan={heads.length}>
                    <h3>{g}</h3>
                  </td>
                </tr>
              )}
              {lines
                .filter((l) => l.group === g)
                .map((l) => (
                  <tr key={l.id}>
                    <td data-label="" className="lead">
                      <span className="title">{l.kind}</span>
                      {l.supply && (
                        <span className="meta">
                          {[l.supply.name, l.supply.partNo && `Part ${l.supply.partNo}`, l.supply.notes]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </td>
                    <td data-label="Used for">
                      <span>
                        {l.uses.map((u) => (
                          <span className="use" key={u.routine.id}>
                            <Link to={`/tasks/${u.routine.taskId}`}>{u.routine.name}</Link>
                            {u.places.length > 0 && <span className="meta">{u.places.join(', ')}</span>}
                          </span>
                        ))}
                        {l.appliance && (
                          <span className="use">
                            <Link to={`/purchases/${l.appliance.id}`}>{l.appliance.name}</Link>
                          </span>
                        )}
                        {!l.uses.length && !l.appliance && <span className="muted">Nothing yet</span>}
                      </span>
                    </td>
                    <td data-label="On hand">
                      <Count line={l} can={can} />
                    </td>
                    <td data-label="">
                      {l.supply?.stores.length ? (
                        <StoreLinks stores={l.supply.stores} />
                      ) : (
                        <span className="muted">No links yet</span>
                      )}
                    </td>
                    {can && (
                      <td data-label="">
                        {l.supply ? (
                          <button
                            type="button"
                            className="link"
                            aria-label={`Edit ${l.kind}, ${l.supply.name}`}
                            onClick={() => setOpen({ line: l })}
                          >
                            Edit
                          </button>
                        ) : (
                          <span className="row">
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Add ${l.kind}`}
                              title={`Add ${l.kind}`}
                              onClick={() => setOpen({ line: l })}
                            >
                              <Plus aria-hidden />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Rename ${l.kind}`}
                              title={`Rename ${l.kind}`}
                              onClick={() => setKind({ id: l.kindId, name: l.kind, rename: true })}
                            >
                              <Pencil aria-hidden />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Delete ${l.kind}`}
                              title={`Delete ${l.kind}`}
                              onClick={() => setKind({ id: l.kindId, name: l.kind, rename: false })}
                            >
                              <Trash2 aria-hidden />
                            </button>
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
            </Fragment>
          ))}
        </Rows>
      ) : (
        <div className="card">
          <Empty icon={ShoppingCart} title="No supplies yet">
            Add the filters, bulbs and parts the house takes, how many you have, and links to where you buy them.
          </Empty>
        </div>
      )}
      <Specs of={{ type: 'house', ...h }} can={can} />
      {open && (
        <PartForm
          of={of}
          part={open.line?.supply ?? undefined}
          kindId={open.line?.kindId}
          onClose={() => setOpen(null)}
        />
      )}
      {kind?.rename && <RenameKind of={of} kind={kind} onClose={() => setKind(null)} />}
      {kind && !kind.rename && <DeleteKind of={of} kind={kind} onClose={() => setKind(null)} />}
    </>
  );
}

// ── Appliances ───────────────────────────────────────────────────────────────────────
function ApplianceForm({ h, roomId, onClose }: { h: House; roomId?: string | undefined; onClose: () => void }) {
  const act = useAct(),
    { today } = useMe(),
    isNew = (v: Record<string, unknown>) => String(v['what'] ?? '').startsWith(NEW);
  return (
    <FormDialog
      title="Add an appliance"
      submit="Add"
      onClose={onClose}
      initial={{ roomId, purchasedOn: today }}
      fields={[
        {
          name: 'what',
          label: 'What it is',
          type: 'pick',
          required: true,
          max: 160,
          help: 'Choose it from your purchases, or type its name to add it there.',
          pick: { find: findPurchases, add: true },
        },
        { name: 'model', label: 'Model', max: 100, half: true, when: isNew },
        { name: 'store', label: 'Store', max: 120, half: true, when: isNew },
        { name: 'purchasedOn', label: 'Bought', type: 'date', required: true, half: true, when: isNew },
        ...(h.rooms.length
          ? [
              {
                name: 'roomId',
                label: 'Room',
                type: 'select',
                half: true,
                options: [['', 'No room'], ...h.rooms.map((r) => [r.id, r.name] as const)],
              } satisfies FieldSpec,
            ]
          : []),
      ]}
      onSubmit={({ what, roomId: room = null, ...v }) => {
        const id = String(what),
          at = { homeId: h.id, roomId: room as string | null };
        return id.startsWith(NEW)
          ? act('purchases.create', { ...v, ...at, item: id.slice(NEW.length) })
          : act('purchases.update', { id, ...at });
      }}
    />
  );
}
const COVER = { covered: '', ends_soon: 'warning', ended: 'muted', none: 'muted' } as const;
const coverText = (a: Appliance): string =>
  a.coverage === 'none'
    ? 'None'
    : a.coverage === 'ended'
      ? `Ended ${fullDate(a.coveredUntil)}`
      : `To ${fullDate(a.coveredUntil)}`;
const ApplianceRows = ({ h, list }: { h: House; list: Appliance[] }) => (
  <Rows of={['Appliance', 'Room', 'Bought', 'Warranty', 'Work done']}>
    {list.map((a) => {
      const n = h.projects.filter((p) => p.status === 'done' && p.applianceIds.includes(a.id)).length;
      return (
        <tr key={a.id} className="go">
          <td data-label="" className="lead">
            <Link className="title" to={`/purchases/${a.id}`}>
              {a.name}
            </Link>
            <span className="meta">{[a.model, a.store].filter(Boolean).join(' · ')}</span>
          </td>
          <td data-label="Room">
            {h.rooms.find((r) => r.id === a.roomId)?.name ?? <span className="muted">No room</span>}
          </td>
          <td data-label="Bought">{fullDate(a.purchasedOn)}</td>
          <td data-label="Warranty" className={COVER[a.coverage]}>
            {coverText(a)}
          </td>
          <td data-label="Work done">{n ? plural(n, 'project') : <span className="muted">None</span>}</td>
        </tr>
      );
    })}
  </Rows>
);
function Appliances({ h, can }: { h: House; can: boolean }) {
  const [adding, setAdding] = useState(false);
  return (
    <>
      <SectionHead title="Appliances" sub="Your purchases that are part of the house">
        {can && <Add onClick={() => setAdding(true)}>Add an appliance</Add>}
      </SectionHead>
      {h.appliances.length ? (
        <ApplianceRows h={h} list={h.appliances} />
      ) : (
        <div className="card">
          <Empty icon={Refrigerator} title="No appliances yet">
            Add the furnace, the dishwasher and the rest from your purchases, to keep their parts and repairs with them.
          </Empty>
        </div>
      )}
      {adding && <ApplianceForm h={h} onClose={() => setAdding(false)} />}
    </>
  );
}

// ── Rooms and paint ──────────────────────────────────────────────────────────────────
/** The color a person chose for a paint: what they keep, not part of how the app looks. */
const Swatch = ({ p }: { p: Paint }) => (
  <span className="swatch" aria-hidden>
    {p.swatch && <i style={{ background: p.swatch }} />}
  </span>
);
function PaintForm({ room, paint, onClose }: { room: Room; paint?: Paint | undefined; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    [was] = useState(paint),
    [swatch, setSwatch] = useState(paint?.swatch ?? null);
  return (
    <FormDialog
      title={was ? `${room.name}: ${was.place}` : `${room.name}: add a color`}
      submit={was ? 'Save' : 'Add color'}
      onClose={onClose}
      initial={was ?? { place: room.paints.length ? '' : room.isOutside ? 'Siding' : 'Walls' }}
      intro={
        was && (
          <button
            type="button"
            className="link danger"
            onClick={() => void go('house.delete_paint', { id: was.id }, 'Color deleted').then(onClose)}
          >
            <Trash2 aria-hidden />
            Delete this color
          </button>
        )
      }
      fields={[
        { name: 'place', label: 'Where', required: true, max: 80, half: true, placeholder: 'Walls, trim, ceiling' },
        { name: 'brand', label: 'Brand', max: 120, half: true },
        { name: 'color', label: 'Color', max: 120, half: true },
        { name: 'code', label: 'Code', max: 60, half: true },
        { name: 'finish', label: 'Finish', max: 60, half: true, placeholder: 'Eggshell' },
        { name: 'paintedOn', label: 'Painted on', type: 'date', half: true },
        { name: 'leftOver', label: 'Left over', max: 120, placeholder: 'A quart, on the garage shelf' },
        { name: 'notes', label: 'Notes', type: 'textarea', max: 1000 },
      ]}
      more={
        <div className="row wrap swatch-pick">
          <label className="row">
            <span>Swatch</span>
            {/* A color field always has a color, so one nobody chose says so beside it. */}
            <input type="color" value={swatch ?? '#ffffff'} onChange={(e) => setSwatch(e.target.value)} />
          </label>
          {swatch ? (
            <button type="button" className="link" onClick={() => setSwatch(null)}>
              Clear
            </button>
          ) : (
            <span className="meta">Not chosen. A close match, to know it by on the screen.</span>
          )}
        </div>
      }
      onSubmit={(v) => {
        const input = { ...v, swatch };
        return was
          ? act('house.update_paint', { id: was.id, ...changed(was, input) })
          : act('house.create_paint', { roomId: room.id, ...input } as unknown as ActionInput<'house.create_paint'>);
      }}
    />
  );
}
function RoomForm({ h, room, onClose }: { h: House; room?: Room; onClose: (id?: string) => void }) {
  const act = useAct(),
    [was] = useState(room);
  return (
    <FormDialog
      narrow
      title={was ? `Edit ${was.name}` : 'Add a room'}
      submit={was ? 'Save' : 'Add room'}
      onClose={() => onClose()}
      initial={was ?? {}}
      fields={[
        { name: 'name', label: 'Name', required: true, max: 60, placeholder: 'Kitchen' },
        { name: 'isOutside', label: 'It is outside, such as the siding or the yard', type: 'check' },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      onSubmit={async (v) => {
        if (was) await act('house.update_room', { id: was.id, ...changed(was, v) });
        else onClose((await act('house.create_room', { homeId: h.id, ...v } as ActionInput<'house.create_room'>)).id);
      }}
    />
  );
}
function Rooms({ h, can }: { h: House; can: boolean }) {
  const nav = useNavigate(),
    [adding, setAdding] = useState(false),
    [painting, setPainting] = useState<Room | null>(null);
  return (
    <>
      <SectionHead title="Rooms and paint" sub="Every color in the house, inside and out">
        {can && <Add onClick={() => setAdding(true)}>Add a room</Add>}
      </SectionHead>
      {h.rooms.length ? (
        <div className="cards rooms">
          {h.rooms.map((r) => {
            const next = h.routines.find((x) => x.roomIds.includes(r.id) && (x.state === 'late' || x.state === 'soon'));
            return (
              <section className="card pad stack sm" key={r.id}>
                <h3>
                  <Link to={housePath(h.id, 'rooms', r.id)}>{r.name}</Link>
                </h3>
                {next && (
                  <p className={`meta ${next.state === 'late' ? 'danger' : 'warning'}`}>
                    {next.name}, {leftText(next)}
                  </p>
                )}
                {r.paints.map((p) => (
                  <div className="fact" key={p.id}>
                    <Swatch p={p} />
                    <span className="grow">
                      {p.color || p.place}
                      <span className="meta">{[p.color && p.place, p.code, p.finish].filter(Boolean).join(' · ')}</span>
                    </span>
                  </div>
                ))}
                {!r.paints.length && (
                  <p className="meta">
                    No paint added yet.{' '}
                    {can && (
                      <button
                        type="button"
                        className="link small"
                        aria-label={`Add a color to ${r.name}`}
                        onClick={() => setPainting(r)}
                      >
                        Add a color
                      </button>
                    )}
                  </p>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="card">
          <Empty icon={DoorOpen} title="No rooms yet">
            Add the rooms and the outside, to keep their paint colors and what is done there.
          </Empty>
        </div>
      )}
      {adding && (
        <RoomForm
          h={h}
          onClose={(id) => {
            setAdding(false);
            if (id) void nav(housePath(h.id, 'rooms', id));
          }}
        />
      )}
      {painting && <PaintForm room={painting} onClose={() => setPainting(null)} />}
    </>
  );
}
function RoomPage({ h, r, can }: { h: House; r: Room; can: boolean }) {
  const me = useMe(),
    go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'edit' | 'delete' | 'project' | 'routine' | 'appliance' | 'paint' | Paint | null>(null),
    close = () => setOpen(null),
    routines = h.routines.filter((x) => x.roomIds.includes(r.id)),
    appliances = h.appliances.filter((a) => a.roomId === r.id),
    projects = h.projects.filter((p) => p.roomIds.includes(r.id));
  /** What is in the room, under its name, with a way to add to it. */
  const part = (
    title: string,
    rows: ReactNode,
    add?: { name: string; to: 'project' | 'routine' | 'appliance' } | false,
  ) =>
    (rows || add) && (
      <section className="stack sm">
        <div className="row between">
          <h3>{title}</h3>
          {add && (
            <button type="button" className="link" onClick={() => setOpen(add.to)}>
              <Plus aria-hidden />
              {add.name}
            </button>
          )}
        </div>
        {rows || <p className="muted">None in this room yet.</p>}
      </section>
    );
  return (
    <>
      <Link className="link to-all" to={housePath(h.id, 'rooms')}>
        All rooms
      </Link>
      <SectionHead title={r.name} sub={r.isOutside ? 'Outside' : undefined}>
        {can && (
          <span className="row">
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
          </span>
        )}
      </SectionHead>
      {r.notes && <p className="pre">{r.notes}</p>}
      <section className="card pad stack">
        <div className="row between">
          <h3>Paint</h3>
          {can && (
            <button type="button" className="link" onClick={() => setOpen('paint')}>
              <Plus aria-hidden />
              Add a color
            </button>
          )}
        </div>
        {r.paints.length ? (
          <div className="paints">
            {r.paints.map((p) => {
              const inside = (
                <>
                  <Swatch p={p} />
                  <span className="muted">{p.place}</span>
                  <b>{p.color || 'No name'}</b>
                  {(p.brand || p.code) && <span>{[p.brand, p.code].filter(Boolean).join(' · ')}</span>}
                  {p.finish && <span>{p.finish}</span>}
                  {p.paintedOn && <span className="muted">Painted {fullDate(p.paintedOn)}</span>}
                  {p.leftOver && <span className="muted">Left over: {p.leftOver}</span>}
                  {p.notes && <span className="muted">{p.notes}</span>}
                </>
              );
              return can ? (
                <button type="button" className="paint" key={p.id} onClick={() => setOpen(p)}>
                  {inside}
                </button>
              ) : (
                <div className="paint" key={p.id}>
                  {inside}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="muted">Write down each color with its code, to match it when it needs a touch-up.</p>
        )}
      </section>
      {part(
        'Routine maintenance',
        routines.length > 0 && <Routines h={h} list={routines} can={canMaintain(me)} />,
        canMaintain(me) && { name: 'Add', to: 'routine' },
      )}
      {part(
        'Appliances',
        appliances.length > 0 && <ApplianceRows h={h} list={appliances} />,
        can && { name: 'Add', to: 'appliance' },
      )}
      {me.access.projects !== 'none' &&
        part(
          'Projects',
          projects.length > 0 && <ProjectRows h={h} list={projects} />,
          me.access.projects === 'all' && { name: 'New project', to: 'project' },
        )}
      <ItemFiles
        kinds="item"
        of={{ type: 'room', id: r.id }}
        folder={h.folder}
        root="Purchases"
        hint="Drop photos of the room, or anything about it"
      />
      {can && (
        <button type="button" className="link danger to-start" onClick={() => setOpen('delete')}>
          <Trash2 aria-hidden />
          Delete this room
        </button>
      )}
      {open === 'edit' && <RoomForm h={h} room={r} onClose={close} />}
      {open === 'routine' && <RoutineForm h={h} roomId={r.id} onClose={close} />}
      {open === 'appliance' && <ApplianceForm h={h} roomId={r.id} onClose={close} />}
      {open === 'project' && <ProjectForm house={h} initial={{ roomId: r.id }} onClose={close} />}
      {open === 'paint' && <PaintForm room={r} onClose={close} />}
      {open && typeof open === 'object' && <PaintForm room={r} paint={open} onClose={close} />}
      {open === 'delete' && (
        <Confirm
          title={`Delete ${r.name}`}
          action="Delete"
          onClose={close}
          onConfirm={async () => {
            await nav(housePath(h.id, 'rooms'));
            await go('house.delete_room', { id: r.id }, `${r.name} deleted`);
          }}
        >
          Its paint colors go with it. Its appliances, tasks, projects and files stay with the house.
        </Confirm>
      )}
    </>
  );
}

// ── The page ─────────────────────────────────────────────────────────────────────────
function Side({ h }: { h: House }) {
  const { today } = useMe(),
    buy = linesOf(h).filter((l) => l.short),
    ending = h.appliances
      .filter((a) => a.coverage === 'ends_soon')
      .toSorted((a, b) => a.coveredUntil!.localeCompare(b.coveredUntil!));
  return (
    <>
      {buy.length > 0 && (
        <Related title="Buy soon">
          {buy.map((l) => (
            <div className="to-buy" key={l.id}>
              <Fact
                icon={ShoppingCart}
                meta={`${l.supply ? `${l.need - l.short} on hand` : 'None added yet'}, uses ${l.need} each time`}
              >
                <Link to={housePath(h.id, 'supplies')}>{l.kind}</Link>
              </Fact>
              {l.supply && <StoreLinks stores={l.supply.stores} />}
            </div>
          ))}
        </Related>
      )}
      {ending.length > 0 && (
        <Related title="Warranties ending">
          {ending.map((a) => (
            <Fact key={a.id} icon={Refrigerator} end={shortDate(a.coveredUntil!, today)}>
              <Link to={`/purchases/${a.id}`}>{a.name}</Link>
            </Fact>
          ))}
        </Related>
      )}
      <Related title="Goes with">
        <Fact icon={Package} meta="Purchase">
          <Link to={`/purchases/${h.id}`}>{h.name}</Link>
        </Fact>
        {h.folder && (
          <Fact icon={FileText} meta="Documents">
            <Link to={`/documents/${h.folder.id}`}>{h.folder.name}</Link>
          </Fact>
        )}
      </Related>
    </>
  );
}
function OneHouse({ h, back }: { h: House; back: boolean }) {
  const { tab: asked, part } = useParams(),
    { access } = useMe(),
    can = access.purchases === 'all',
    [editing, setEditing] = useState(false),
    [picked, setPicked] = useState<File | null>(null),
    tabs = TABS.filter(([t]) => (t !== 'documents' && t !== 'projects') || access[t] !== 'none'),
    tab: Tab = tabs.find(([t]) => t === asked)?.[0] ?? 'maintenance',
    room = tab === 'rooms' ? h.rooms.find((r) => r.id === part) : undefined,
    routine = tab === 'maintenance' && part ? h.routines.find((r) => r.id === part) : undefined,
    adds = can && (access.documents === 'all' || access.documents === 'own');
  // A piece of routine maintenance is its task, which has everything about it.
  if (routine) return <Navigate replace to={`/tasks/${routine.taskId}`} />;
  let body: ReactNode;
  if (part && (tab === 'rooms' || tab === 'maintenance') && !room)
    body = (
      <Empty icon={HouseIcon} title="That isn’t here any more">
        <Link to={housePath(h.id, tab)}>Back to {tab === 'rooms' ? 'the rooms' : 'maintenance'}</Link>
      </Empty>
    );
  else if (room) body = <RoomPage key={room.id} h={h} r={room} can={can} />;
  else if (tab === 'projects') body = <Projects h={h} />;
  else if (tab === 'supplies') body = <Supplies h={h} can={can} />;
  else if (tab === 'appliances') body = <Appliances h={h} can={can} />;
  else if (tab === 'rooms') body = <Rooms h={h} can={can} />;
  else if (tab === 'documents')
    body = (
      <ItemFiles
        kinds="property"
        title="Documents"
        of={{ type: 'purchase', id: h.id }}
        folder={h.folder}
        root="Purchases"
        hint="Drop surveys, permits, plans or anything about the house"
      />
    );
  else body = <Maintenance h={h} />;
  return (
    <>
      {back && <Back to="/house">Houses</Back>}
      <div className={`car-head house ${part ? 'inside' : ''}`}>
        <span className="car-photo">
          <Photo id={h.photoId} alt={h.name} />
          {adds && (
            <label className="icon-btn" title={h.photoId ? 'Change the photo' : 'Add a photo'}>
              <Camera aria-hidden />
              <span className="sr">{h.photoId ? 'Change the photo' : 'Add a photo'}</span>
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
          <PageHead
            big
            title={h.name}
            sub={[h.address, `bought ${fullDate(h.purchasedOn)}`].filter(Boolean).join(' · ')}
          >
            {can && (
              <button type="button" className="btn" onClick={() => setEditing(true)}>
                <Pencil aria-hidden />
                Edit
              </button>
            )}
          </PageHead>
        </div>
      </div>
      <Folder
        label={h.name}
        value={tab}
        tabs={tabs.map(([id, name]) => ({ id, name, to: housePath(h.id, id) }))}
        className="stack"
      >
        {body}
      </Folder>
      {editing && <HouseForm h={h} onClose={() => setEditing(false)} />}
      {picked && (
        <PhotoCrop
          file={picked}
          shape={LANDSCAPE}
          onClose={() => setPicked(null)}
          onSave={async (base64) => {
            const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
            await uploadFile(new File([bytes], `${h.name}.jpg`, { type: 'image/jpeg' }), {
              kind: 'photo',
              for: { type: 'purchase', id: h.id },
            });
            await refresh();
          }}
        />
      )}
    </>
  );
}
export default function HousePage() {
  const { id } = useParams(),
    { access } = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    can = access.purchases === 'all',
    { data: houses, error } = useAction('house.list', {}),
    one = useAction('house.get', { id: id ?? '' }, !!id),
    [adding, setAdding] = useState(false),
    h = id && one.data?.id === id ? one.data : undefined,
    first = houses?.[0];
  // A phone has a list to come back to only when there is more than one.
  if (!id && first && (wide || houses.length === 1)) return <Navigate replace to={housePath(first.id)} />;
  return (
    <>
      <Panes
        label="Houses"
        open={id}
        alone
        head={
          <div className="house-list">
            <PageHead title={id ? 'Houses' : 'House'} second={!!id}>
              {can && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Add a house"
                  title="Add a house"
                  onClick={() => setAdding(true)}
                >
                  <Plus aria-hidden />
                </button>
              )}
            </PageHead>
          </div>
        }
        list={
          houses ? (
            <div className={wide ? '' : 'card clip'}>
              {houses.map((x) => (
                <HouseRow key={x.id} h={x} on={x.id === id} />
              ))}
              {!first && (
                <Empty icon={HouseIcon} title="No house yet">
                  Add one to keep its maintenance, rooms, paint and appliances together.
                </Empty>
              )}
            </div>
          ) : error ? (
            <Problem error={error} />
          ) : (
            <Loading />
          )
        }
        side={h && <Side h={h} />}
      >
        {id &&
          (h ? (
            <OneHouse key={h.id} h={h} back={!wide && (houses?.length ?? 0) > 1} />
          ) : one.error ? (
            <>
              <Back to="/house">Houses</Back>
              <Problem error={one.error} />
            </>
          ) : (
            <Loading />
          ))}
      </Panes>
      {adding && (
        <HouseForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(housePath(made));
          }}
        />
      )}
    </>
  );
}

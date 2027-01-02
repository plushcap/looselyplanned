import type { ActionInput } from '@lp/server/api';
import {
  DoorOpen,
  FileText,
  House as HouseIcon,
  Layers,
  Minus,
  Pencil,
  Plus,
  Refrigerator,
  ShoppingCart,
  Trash2,
} from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router';
import { DocumentBrowser } from '../documents-browser.tsx';
import { ItemFiles } from '../files.tsx';
import { AddButton as Add, KindButtons, PartForm, Rows, Specs, StoreLinks } from '../kept.tsx';
import { useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { changed } from '../lib/changed.ts';
import { fullDate, money, shortDate } from '../lib/format.ts';
import {
  WHOLE,
  housePath,
  linesOf,
  placesOf,
  type Appliance,
  type House,
  type HouseLine,
  type Paint,
  type Room,
  type Supply,
} from '../lib/house.ts';
import { useWide } from '../lib/layout.ts';
import { leftText, mayMaintain, thingPath } from '../lib/things.ts';
import { SharedLinks } from '../shared-links.tsx';
import { Fact, Panes, Related } from '../panes.tsx';
import { Back, Badge, Confirm, Empty, Folder, FormDialog, Loading, PageHead, Problem, SectionHead } from '../ui.tsx';
import { AddMaintenance, ComingUp, Maintenance } from './maintenance.tsx';
import { ProjectForm, STATUS } from './projects.tsx';
import { StuffForm } from './stuff.tsx';
import { BoughtFor, EditIntro, ThingHead, ThingPhoto, Warranties } from './thing-tabs.tsx';

const TABS = [
  ['maintenance', 'Maintenance'],
  ['projects', 'Projects'],
  ['supplies', 'Supplies'],
  ['appliances', 'Appliances'],
  ['rooms', 'Rooms and paint'],
  ['purchases', 'Purchases'],
  ['warranty', 'Warranty'],
  ['documents', 'Documents'],
  ['links', 'Links'],
] as const;
type Tab = (typeof TABS)[number][0];

const HouseRow = ({ h, on }: { h: HouseLine; on: boolean }) => (
  <Link className="line tall auto-line" to={housePath(h.id)} aria-current={on ? 'true' : undefined}>
    <span className="car-thumb house">
      <ThingPhoto s={h} icon={HouseIcon} small />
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
    go = useDo(),
    nav = useNavigate(),
    { access } = useMe(),
    [was] = useState(h),
    [deleting, setDeleting] = useState(false);
  if (deleting && h)
    return (
      <Confirm
        title={`Delete ${h.name}`}
        action="Delete"
        files={access.documents !== 'none'}
        onClose={() => onClose()}
        onConfirm={async (files) => {
          await nav('/house');
          await go('house.delete', { id: h.id, files }, `${h.name} deleted`);
        }}
      >
        Its rooms, paint, upkeep and history go with it. Its appliances stay in Stuff, and its purchases in Purchases.
      </Confirm>
    );
  return (
    <FormDialog
      title={h ? `Edit ${h.name}` : 'Add a house'}
      submit={h ? 'Save' : 'Add house'}
      onClose={() => onClose()}
      initial={h ?? {}}
      intro={
        h ? (
          <EditIntro s={h} name="this house" onDelete={() => setDeleting(true)} />
        ) : (
          'What it cost goes under its Purchases next.'
        )
      }
      fields={[
        { name: 'name', label: 'What you call it', required: true, max: 160, placeholder: 'The lake house' },
        { name: 'place', label: 'Address', max: 120 },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      onSubmit={async (v) => {
        if (was) await act('house.update', { id: was.id, ...changed(was, v) });
        else onClose((await act('house.create', v as ActionInput<'house.create'>)).id);
      }}
    />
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

/** How many are on hand: used one, bought some, changed where it is read. */
function Count({ line, can }: { line: Supply; can: boolean }) {
  const go = useDo(),
    s = line.supply,
    [busy, setBusy] = useState(false);
  if (!s) return <span className="muted">None added yet</span>;
  const set = (onHand: number) => {
    setBusy(true);
    void go('parts.update', { id: s.id, onHand }).finally(() => setBusy(false));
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

// ── Supplies ─────────────────────────────────────────────────────────────────────────
function Supplies({ h, can }: { h: House; can: boolean }) {
  const [open, setOpen] = useState<{ line?: Supply } | null>(null),
    lines = linesOf(h),
    groups = [...new Set(lines.map((l) => l.group))],
    heads = ['Supply', 'Used for', 'On hand', 'Where to buy', ...(can ? ['~Change'] : [])];
  return (
    <>
      <SectionHead title="Supplies and parts" sub="How many are on hand, what each is for, and where to buy more">
        {can && <Add onClick={() => setOpen({})}>Add a supply</Add>}
      </SectionHead>
      {lines.length ? (
        <Rows of={heads}>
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
                            <Link to={housePath(h.id, 'maintenance', u.routine.taskId)}>{u.routine.name}</Link>
                            {u.places.length > 0 && <span className="meta">{u.places.join(', ')}</span>}
                          </span>
                        ))}
                        {l.appliance && (
                          <span className="use">
                            <Link to={thingPath('stuff', l.appliance.id)}>{l.appliance.name}</Link>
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
                          <KindButtons
                            of={h}
                            kind={{ id: l.kindId, name: l.kind }}
                            add="Add"
                            onAdd={() => setOpen({ line: l })}
                          />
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
      <Specs of={h} can={can} />
      {open && (
        <PartForm
          of={h}
          part={open.line?.supply ?? undefined}
          kindId={open.line?.kindId}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

// ── Appliances ───────────────────────────────────────────────────────────────────────
const COVER = { covered: '', ends_soon: 'warning', ended: 'muted', none: 'muted' } as const;
const coverText = (a: Appliance): string =>
  a.coverage === 'none'
    ? 'None'
    : a.coverage === 'ended'
      ? `Ended ${fullDate(a.coveredUntil)}`
      : `To ${fullDate(a.coveredUntil)}`;
/** When one last had something done, as the history of the house with what is in it says. */
const lastWork = (h: House, a: Appliance): string | undefined => h.history.find((x) => x.assetId === a.id)?.doneOn;
const ApplianceRows = ({ h, list }: { h: House; list: Appliance[] }) => (
  <Rows of={['Appliance', 'Room', 'Warranty', 'Last worked on']}>
    {list.map((a) => {
      const last = lastWork(h, a);
      return (
        <tr key={a.id} className="go">
          <td data-label="" className="lead">
            <Link className="title" to={thingPath('stuff', a.id)}>
              {a.name}
            </Link>
            <span className="meta">{[a.make, a.model].filter(Boolean).join(' · ')}</span>
          </td>
          <td data-label="Room">
            {h.rooms.find((r) => r.id === a.roomId)?.name ?? <span className="muted">No room</span>}
          </td>
          <td data-label="Warranty" className={COVER[a.coverage]}>
            {coverText(a)}
          </td>
          <td data-label="Last worked on">{last ? fullDate(last) : <span className="muted">Not yet</span>}</td>
        </tr>
      );
    })}
  </Rows>
);
function Appliances({ h, can }: { h: House; can: boolean }) {
  const nav = useNavigate(),
    [adding, setAdding] = useState(false);
  return (
    <>
      <SectionHead title="Appliances" sub="What is in the house. Each has its own page, in Stuff too">
        {can && <Add onClick={() => setAdding(true)}>Add an appliance</Add>}
      </SectionHead>
      {h.appliances.length ? (
        <ApplianceRows h={h} list={h.appliances} />
      ) : (
        <div className="card">
          <Empty icon={Refrigerator} title="No appliances yet">
            Add the furnace, the dishwasher and the rest, to keep their parts, warranties and repairs with them.
          </Empty>
        </div>
      )}
      {adding && (
        <StuffForm
          start={{ homeId: h.id }}
          onClose={(id) => {
            setAdding(false);
            if (id) void nav(thingPath('stuff', id));
          }}
        />
      )}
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
    busy =
      h.routines.some((x) => x.state !== 'done' && x.roomIds.includes(r.id)) ||
      h.tasks.some((t) => t.links.some((l) => l.id === r.id)),
    may = mayMaintain(me, 'house'),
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
      {part('Maintenance', busy && <ComingUp s={h} of={r.id} />, may && { name: 'Add', to: 'routine' })}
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
        of={{ type: 'room', id: r.id }}
        folder={h.folder}
        root="House"
        hint="Drop photos of the room, or anything about it"
      />
      {can && (
        <button type="button" className="link danger to-start" onClick={() => setOpen('delete')}>
          <Trash2 aria-hidden />
          Delete this room
        </button>
      )}
      {open === 'edit' && <RoomForm h={h} room={r} onClose={close} />}
      {open === 'routine' && <AddMaintenance s={h} roomId={r.id} onClose={close} />}
      {open === 'appliance' && <StuffForm start={{ homeId: h.id, roomId: r.id }} onClose={close} />}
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
              <Link to={thingPath('stuff', a.id)}>{a.name}</Link>
            </Fact>
          ))}
        </Related>
      )}
      {h.folder && (
        <Related title="Goes with">
          <Fact icon={FileText} meta="Documents">
            <Link to={`/documents/${h.folder.id}`}>{h.folder.name}</Link>
          </Fact>
        </Related>
      )}
    </>
  );
}
function OneHouse({ h, back }: { h: House; back: boolean }) {
  const { tab: asked, part } = useParams(),
    { access } = useMe(),
    can = access.stuff === 'all',
    [editing, setEditing] = useState(false),
    tabs = TABS.filter(([t]) => (t !== 'documents' && t !== 'projects' && t !== 'purchases') || access[t] !== 'none'),
    tab: Tab = tabs.find(([t]) => t === asked)?.[0] ?? 'maintenance',
    room = tab === 'rooms' ? h.rooms.find((r) => r.id === part) : undefined;
  let body: ReactNode;
  if (part && tab === 'rooms' && !room)
    body = (
      <Empty icon={HouseIcon} title="That isn’t here any more">
        <Link to={housePath(h.id, tab)}>Back to the rooms</Link>
      </Empty>
    );
  else if (room) body = <RoomPage key={room.id} h={h} r={room} can={can} />;
  else if (tab === 'projects') body = <Projects h={h} />;
  else if (tab === 'supplies') body = <Supplies h={h} can={can} />;
  else if (tab === 'appliances') body = <Appliances h={h} can={can} />;
  else if (tab === 'rooms') body = <Rooms h={h} can={can} />;
  else if (tab === 'documents')
    body = (
      <DocumentBrowser
        property
        of={{ type: 'house', id: h.id }}
        hint="Drop surveys, permits, plans or anything about the house"
      />
    );
  else if (tab === 'links') body = <SharedLinks of={{ type: 'house', id: h.id }} links={h.links} can={can} />;
  else if (tab === 'purchases') body = <BoughtFor s={h} can={can} />;
  else if (tab === 'warranty') body = <Warranties s={h} can={can} />;
  else body = <Maintenance thing={h} can={can} part={part} />;
  return (
    <>
      {back && <Back to="/house">Houses</Back>}
      <ThingHead s={h} icon={HouseIcon} can={can} inside={!!part} sub={h.place}>
        {can && (
          <button type="button" className="btn" onClick={() => setEditing(true)}>
            <Pencil aria-hidden />
            Edit
          </button>
        )}
      </ThingHead>
      <Folder
        label={h.name}
        value={tab}
        tabs={tabs.map(([id, name]) => ({ id, name, to: housePath(h.id, id) }))}
        className="stack"
      >
        {body}
      </Folder>
      {editing && <HouseForm h={h} onClose={() => setEditing(false)} />}
    </>
  );
}
export default function HousePage() {
  const { id } = useParams(),
    { access } = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    can = access.stuff === 'all',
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
              {/* Once the first house is known: going on to it would empty a form that is open. */}
              {can && houses && (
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

import type { ActionInput, ActionOutput } from '@lp/server/api';
import { daysBetween } from '@lp/shared';
import { BedDouble, Car, MapPin, Pencil, Plus, Ticket, Trash2, Utensils, Map as MapIcon, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ItemFiles } from '../files.tsx';
import { useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { clock, dateRange, longDay, plural } from '../lib/format.ts';
import {
  Avatars,
  Back,
  Badge,
  Chip,
  Confirm,
  Empty,
  FormDialog,
  Loading,
  PageHead,
  Problem,
  SectionHead,
  Tile,
  type FieldSpec,
} from '../ui.tsx';
import { Budget } from './projects.tsx';
import { useWide } from '../lib/layout.ts';
import { CloseLink, Panes } from '../panes.tsx';
import { LinkPicker, LinkedTasks } from './tasks.tsx';

const KIND = {
  drive: { icon: Car, name: 'Drive' },
  stay: { icon: BedDouble, name: 'Stay' },
  food: { icon: Utensils, name: 'Food' },
  activity: { icon: MapPin, name: 'Activity' },
  ticket: { icon: Ticket, name: 'Ticket' },
} as const;
type Trip = ActionOutput<'trips.get'>;
type Plan = Trip['itinerary'][number];
const when = (n: number | null): string =>
  n === null ? 'Being planned' : n > 0 ? `In ${plural(n, 'day')}` : 'Under way';
function TripForm({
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
    { name: 'name', label: 'Name', required: true, max: 100 },
    { name: 'destination', label: 'Where', max: 200 },
    { name: 'startDate', label: 'From', type: 'date', half: true, help: 'Leave the dates out while you are planning.' },
    { name: 'endDate', label: 'To', type: 'date', half: true },
    { name: 'budgetCents', label: 'Budget in dollars', type: 'money' },
    { name: 'travelerIds', label: 'Who is going', type: 'people' },
  ];
  return (
    <FormDialog
      title={id ? 'Edit trip' : 'New trip'}
      submit={id ? 'Save' : 'Add trip'}
      fields={fields}
      initial={initial ?? { travelerIds: [me.member.id] }}
      onClose={() => onClose()}
      onSubmit={async (v) => {
        if (id) await act('trips.update', { id, ...v });
        else {
          const r = await act('trips.create', v as ActionInput<'trips.create'>);
          onClose(r.id);
        }
      }}
    />
  );
}
function PlanForm({ trip, plan, onClose }: { trip: Trip; plan?: Plan; onClose: () => void }) {
  const act = useAct(),
    go = useDo();
  return (
    <FormDialog
      title={plan ? 'Edit plan' : 'Add to itinerary'}
      submit={plan ? 'Save' : 'Add'}
      onClose={onClose}
      initial={plan ?? { day: trip.startDate, kind: 'activity' }}
      fields={[
        { name: 'title', label: 'What', required: true, max: 160 },
        {
          name: 'kind',
          label: 'Type',
          type: 'select',
          half: true,
          options: Object.entries(KIND).map(([k, v]) => [k, v.name]),
        },
        { name: 'day', label: 'Day', type: 'date', required: true, half: true },
        { name: 'startsAt', label: 'Time', type: 'time', half: true },
        { name: 'confirmationCode', label: 'Confirmation code', max: 100, half: true },
        { name: 'details', label: 'Details', type: 'textarea', max: 2000 },
      ]}
      intro={
        plan && (
          <button
            type="button"
            className="link danger"
            onClick={() => void go('trips.remove_itinerary_item', { id: plan.id }, 'Removed').then(onClose)}
          >
            <Trash2 aria-hidden />
            Remove this plan
          </button>
        )
      }
      onSubmit={({ confirmationCode, ...v }) => {
        const input = { ...v, confirmationCode: confirmationCode || null };
        return plan
          ? act('trips.update_itinerary_item', { id: plan.id, ...input })
          : act('trips.add_itinerary_item', { tripId: trip.id, ...input } as ActionInput<'trips.add_itinerary_item'>);
      }}
    />
  );
}
function PlanRow({ p, edit, withDay }: { p: Plan; edit: (() => void) | undefined; withDay?: boolean }) {
  const k = KIND[p.kind as keyof typeof KIND];
  return (
    <div className="top">
      <Tile icon={k.icon} />
      <div className="grow">
        <span className="title">{p.title}</span>
        <p className="meta">
          {[withDay ? longDay(p.day) : k.name].join('')}
          {p.startsAt && (
            <>
              {' '}
              · <span className="strong">{clock(p.startsAt)}</span>
            </>
          )}
          {p.details && ` · ${p.details}`}
        </p>
        {p.confirmationCode && <p className="mono">{p.confirmationCode}</p>}
      </div>
      {edit && (
        <button type="button" className="icon-btn" aria-label={`Edit ${p.title}`} onClick={edit}>
          <Pencil aria-hidden />
        </button>
      )}
    </div>
  );
}
function Packing({ trip, can }: { trip: Trip; can: boolean }) {
  const go = useDo(),
    [name, setName] = useState(''),
    left = trip.packing.filter((p) => !p.packed).length;
  return (
    <section className="card">
      <div style={{ padding: '14px 20px' }}>
        <h2>Packing</h2>
        <p className="meta">
          {trip.packing.length ? (left ? `${left} left to pack` : 'All packed') : 'Nothing on the list yet'}
        </p>
      </div>
      <hr className="hr" />
      <div className="list flush">
        {trip.packing.map((p) => (
          <div key={p.id}>
            <label className="tick grow">
              <input
                type="checkbox"
                checked={p.packed}
                disabled={!can}
                onChange={(e) => void go('trips.set_packed', { id: p.id, packed: e.target.checked })}
              />
              <span style={p.packed ? { textDecoration: 'line-through', color: 'var(--muted)' } : {}}>
                {p.name}
                {p.memberName && <span className="muted"> · {p.memberName}</span>}
              </span>
            </label>
            {can && (
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove ${p.name}`}
                onClick={() => void go('trips.remove_packing_item', { id: p.id })}
              >
                <X aria-hidden />
              </button>
            )}
          </div>
        ))}
        {can && (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim())
                void go('trips.add_packing_item', { tripId: trip.id, name: name.trim() }).then((r) => {
                  if (r) setName('');
                });
            }}
          >
            <input
              className="input"
              aria-label="Something to pack"
              placeholder="Something to pack"
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button className="btn">
              <Plus aria-hidden />
              Add
            </button>
          </form>
        )}
      </div>
    </section>
  );
}
const TABS = ['Itinerary', 'Packing', 'Bookings', 'Budget', 'Tasks'] as const;
function TripPage({ id }: { id: string }) {
  const { data: t, error } = useAction('trips.get', { id }),
    me = useMe(),
    go = useDo(),
    nav = useNavigate(),
    can = me.access.trips === 'all',
    mayLink = can && (me.access.shared_contacts !== 'none' || me.access.private_contacts !== 'none');
  const [tab, setTab] = useState<(typeof TABS)[number]>('Itinerary'),
    [open, setOpen] = useState<'edit' | 'delete' | 'plan' | 'contact' | Plan | null>(null);
  if (!t)
    return error ? (
      <>
        <Back to="/trips">Trips</Back>
        <Problem error={error} />
      </>
    ) : (
      <Loading />
    );
  const days = [...new Set(t.itinerary.map((p) => p.day))],
    booked = t.itinerary.filter((p) => p.confirmationCode),
    edit = (p: Plan) => (can ? () => setOpen(p) : undefined);
  const budget = (
      <Budget kind="trips" id={id} planned={t.budgetCents} spent={t.spentCents} lines={t.budgetLines} canEdit={can} />
    ),
    tasks = <LinkedTasks tasks={t.tasks} link={{ type: 'trip', id }} name={t.name} />;
  return (
    <>
      <Back to="/trips">Trips</Back>
      <div className="band sunset" aria-hidden />
      <PageHead
        big
        title={t.name}
        sub={[
          t.destination,
          dateRange(t.startDate, t.endDate, me.today),
          t.endDate && t.endDate < me.today ? 'Past' : when(t.daysUntil),
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <Avatars people={t.travelers} />
        {can && (
          <>
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
            <button type="button" className="btn primary" onClick={() => setOpen('plan')}>
              <Plus aria-hidden />
              Add to itinerary
            </button>
          </>
        )}
        <CloseLink to="/trips" />
      </PageHead>
      <div
        className="tabset"
        role="tablist"
        aria-label="Trip sections"
        onKeyDown={(e) => {
          const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
          if (by) {
            const next = (TABS.indexOf(tab) + by + TABS.length) % TABS.length;
            setTab(TABS[next]!);
            (e.currentTarget.children[next] as HTMLElement).focus();
          }
        }}
      >
        {TABS.map((x) => (
          <button
            type="button"
            role="tab"
            key={x}
            id={`tab-${x}`}
            aria-controls="trip-panel"
            aria-selected={x === tab}
            tabIndex={x === tab ? 0 : -1}
            onClick={() => setTab(x)}
          >
            {x}
            {x === 'Tasks' && t.tasks.length ? ` · ${t.tasks.length}` : ''}
          </button>
        ))}
      </div>
      <div className="split">
        <div className="stack" role="tabpanel" id="trip-panel" aria-labelledby={`tab-${tab}`}>
          {tab === 'Itinerary' &&
            (days.length ? (
              days.map((d) => (
                <section key={d} className="stack sm">
                  <h2 className="overline">
                    {t.startDate && d >= t.startDate ? `Day ${daysBetween(t.startDate, d) + 1} · ` : ''}
                    {longDay(d)}
                  </h2>
                  <div className="card list">
                    {t.itinerary
                      .filter((p) => p.day === d)
                      .map((p) => (
                        <PlanRow key={p.id} p={p} edit={edit(p)} />
                      ))}
                  </div>
                </section>
              ))
            ) : (
              <div className="card">
                <Empty icon={MapIcon} title="No plans yet">
                  Add drives, stays, meals and tickets, day by day.
                </Empty>
              </div>
            ))}
          {tab === 'Packing' && <Packing trip={t} can={can} />}
          {tab === 'Bookings' &&
            (booked.length ? (
              <div className="card list">
                {booked.map((p) => (
                  <PlanRow key={p.id} p={p} withDay edit={edit(p)} />
                ))}
              </div>
            ) : (
              <div className="card">
                <Empty icon={Ticket} title="No bookings yet">
                  Plans with a confirmation code show here.
                </Empty>
              </div>
            ))}
          {tab === 'Budget' && budget}
          {tab === 'Tasks' && tasks}
        </div>
        <div className="stack">
          {tab !== 'Budget' && budget}
          {tab !== 'Tasks' && tasks}
          {(t.contacts.length > 0 || mayLink) && (
            <section className="card pad stack">
              <h2>Linked to</h2>
              {t.contacts.length > 0 && (
                <div className="chips">
                  {t.contacts.map((c) => (
                    <Chip
                      key={c.id}
                      link={{ type: 'contact', ...c }}
                      {...(can ? { onRemove: () => void go('trips.unlink_contact', { id, contactId: c.id }) } : {})}
                    />
                  ))}
                </div>
              )}
              {mayLink && (
                <button type="button" className="btn soft" onClick={() => setOpen('contact')}>
                  Link a contact
                </button>
              )}
            </section>
          )}
          <ItemFiles of={{ type: 'trip', id }} folder={t.folder} root="Trips" hint="Drop tickets, bookings or maps" />
          {can && me.member.role !== 'kid' && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete trip
            </button>
          )}
        </div>
      </div>
      {open === 'edit' && (
        <TripForm id={id} initial={{ ...t, travelerIds: t.travelers.map((x) => x.id) }} onClose={() => setOpen(null)} />
      )}
      {open === 'plan' && <PlanForm trip={t} onClose={() => setOpen(null)} />}
      {open && typeof open === 'object' && <PlanForm trip={t} plan={open} onClose={() => setOpen(null)} />}
      {open === 'contact' && (
        <LinkPicker
          types={['contact']}
          onClose={() => setOpen(null)}
          onPick={(c) => go('trips.link_contact', { id, contactId: c.id })}
        />
      )}
      {open === 'delete' && (
        <Confirm
          files={!!t.folder}
          title="Delete this trip"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async (files) => {
            await nav('/trips');
            await go('trips.delete', { id, files }, 'Trip deleted');
          }}
        >
          Its itinerary and packing list go with it. Its tasks stay on your lists.
        </Confirm>
      )}
    </>
  );
}
export default function Trips() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    { data, error } = useAction('trips.list', {}, !id || wide),
    [adding, setAdding] = useState(false);
  const of = (s: string) => (data ?? []).filter((t) => t.status === s),
    next = of('upcoming')[0],
    groups = [
      ['Upcoming', of('upcoming')],
      ['Being planned', of('planning')],
      ['Past', of('past').reverse()],
    ] as const,
    waiting = error ? <Problem error={error} /> : <Loading />;
  if (id && wide)
    return (
      <Panes
        label="Trips"
        open={id}
        head={<PageHead title="Trips" second />}
        list={
          data
            ? groups.map(
                ([title, list]) =>
                  list.length > 0 && (
                    <section key={title}>
                      <div className="line-head">
                        <h2>{title}</h2>
                        <span>{list.length}</span>
                      </div>
                      {list.map((t) => (
                        <Link
                          key={t.id}
                          className="line tall"
                          to={`/trips/${t.id}`}
                          aria-current={t.id === id ? 'true' : undefined}
                        >
                          <span className="grow">
                            <span className="title">{t.name}</span>
                            <span className="meta">{t.destination}</span>
                          </span>
                          <span className="meta">{dateRange(t.startDate, t.endDate, me.today)}</span>
                        </Link>
                      ))}
                    </section>
                  ),
              )
            : waiting
        }
      >
        <TripPage key={id} id={id} />
      </Panes>
    );
  if (id) return <TripPage key={id} id={id} />;
  if (!data) return waiting;
  const card = (t: NonNullable<typeof data>[number]) => (
    <Link key={t.id} className="card" to={`/trips/${t.id}`}>
      <div
        className={`hero ${t === next ? 'sunset' : 't-coral'}`}
        style={t === next ? {} : { background: 'var(--tint)' }}
      >
        <Badge>{t.status === 'past' ? 'Past' : when(t.daysUntil)}</Badge>
        <Avatars people={t.travelers} />
      </div>
      <div style={{ padding: 18 }}>
        <h2>{t.name}</h2>
        <p className="meta">
          {[
            t.destination,
            dateRange(t.startDate, t.endDate, me.today),
            t.bookings ? plural(t.bookings, 'booking') : '',
            t.progress.total ? `${t.progress.done} of ${plural(t.progress.total, 'task')}` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
    </Link>
  );
  return (
    <>
      <PageHead title="Trips" sub={`${of('upcoming').length} upcoming · ${of('planning').length} being planned`}>
        {me.access.trips === 'all' && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            New trip
          </button>
        )}
      </PageHead>
      {!data.length && (
        <div className="card">
          <Empty icon={MapIcon} title="No trips yet">
            Plan one with an itinerary, a packing list and a budget.
          </Empty>
        </div>
      )}
      {groups.map(
        ([title, list]) =>
          list.length > 0 && (
            <section key={title} className="stack">
              <SectionHead title={title} />
              <div className="cards">{list.map(card)}</div>
            </section>
          ),
      )}
      {adding && (
        <TripForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(`/trips/${made}`);
          }}
        />
      )}
    </>
  );
}

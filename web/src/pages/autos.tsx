import { byUrgency, daysBetween, mi } from '@lp/shared';
import { useQuery } from '@tanstack/react-query';
import {
  Car,
  CircleGauge,
  FileText,
  House,
  Pencil,
  Plus,
  RefreshCw,
  ShoppingCart,
  Trash2,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { ActionInput } from '@lp/server/api';
import { SharedLinks } from '../shared-links.tsx';
import { DocumentBrowser } from '../documents-browser.tsx';
import { Specs, StoreLinks } from '../kept.tsx';
import { errorText, refresh, send, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { carPath, milesOf, sourceText, type Car as OneCar, type CarLine } from '../lib/autos.ts';
import { leftText, partName, tone } from '../lib/things.ts';
import { changed } from '../lib/changed.ts';
import { ago, fullDate, money, plural, shortDate } from '../lib/format.ts';
import { useWide } from '../lib/layout.ts';
import { Block, CloseLink, Fact, Panes, Related } from '../panes.tsx';
import { Choose } from '../picker.tsx';
import {
  Back,
  Confirm,
  Empty,
  Folder,
  GearButton,
  Form,
  FormDialog,
  Loading,
  Modal,
  PageHead,
  Problem,
  Segmented,
  fileHref,
  toast,
} from '../ui.tsx';
import { Maintenance } from './maintenance.tsx';
import { Parts } from './thing-parts.tsx';
import { BoughtFor, EditIntro, ThingHead, ThingPhoto, Warranties } from './thing-tabs.tsx';

const TABS = [
  ['maintenance', 'Maintenance'],
  ['parts', 'Parts'],
  ['specs', 'Sizes and specs'],
  ['purchases', 'Purchases'],
  ['warranty', 'Warranty'],
  ['documents', 'Documents'],
  ['links', 'Links'],
] as const;
type Tab = (typeof TABS)[number][0];
/** A mileage typed in by hand is asked for again after this many days. */
const STALE = 21;
function Line({ c, on }: { c: CarLine; on: boolean }) {
  const next = c.routines.find((r) => r.state !== 'done');
  return (
    <Link className="line tall auto-line" to={carPath(c.id)} aria-current={on ? 'true' : undefined}>
      <span className="car-thumb">
        <ThingPhoto s={c} icon={Car} small />
      </span>
      <span className="grow">
        <span className="title">{c.name}</span>
        <span className="meta">{milesOf(c.mileage)}</span>
      </span>
      {next && (
        <span className={`meta end ${tone(next.state)}`}>
          <span>{next.name}</span>
          <span>{leftText(next)}</span>
        </span>
      )}
    </Link>
  );
}
function Overview({ cars }: { cars: CarLine[] }) {
  const { today } = useMe(),
    all = cars
      .flatMap((c) => c.routines.map((r) => ({ c, r })))
      .filter((x) => x.r.state !== 'done')
      .toSorted((a, b) => byUrgency(a.r, b.r)),
    near = all.filter((x) => x.r.state !== 'ok'),
    later = all.filter((x) => x.r.state === 'ok').slice(0, 6),
    // Two can want the same filter: it is bought once.
    buy = near
      .flatMap(({ c, r }) => r.toBuy.map((n) => ({ c, r, ...n })))
      .filter((n, i, list) => list.findIndex((x) => x.kindId === n.kindId) === i),
    papers = cars
      .flatMap((c) => c.papers.map((p) => ({ c, ...p })))
      .toSorted((a, b) => a.expiresOn!.localeCompare(b.expiresOn!))
      .slice(0, 6),
    spent = cars.filter((c) => c.timesThisYear);
  const row = ({ c, r }: (typeof all)[number]) => (
    <Fact
      key={r.id}
      icon={Wrench}
      meta={c.name}
      end={
        <>
          <span className={tone(r.state)}>{leftText(r)}</span>
          {r.aboutOn && r.state !== 'late' && <span className="meta">about {shortDate(r.aboutOn, today)}</span>}
        </>
      }
    >
      <Link to={carPath(c.id, 'maintenance', r.id)}>{r.name}</Link>
    </Fact>
  );
  return (
    <>
      <div>
        <h2>What the cars need</h2>
        <p className="meta">By miles or by date, whichever comes first.</p>
      </div>
      <div className="overview">
        <Block title="Due now or soon">
          {near.map(row)}
          {!near.length && <p className="muted">Nothing is due soon.</p>}
        </Block>
        {buy.length > 0 && (
          <Block title="Buy before you start">
            {buy.map((n) => (
              <div className="to-buy" key={n.kindId}>
                <Fact
                  icon={ShoppingCart}
                  meta={`${n.c.name}: ${n.r.name} · ${n.onHand ? `only ${n.onHand} of ${n.quantity}` : 'none'} on the shelf`}
                >
                  <Link to={carPath(n.c.id, 'parts')}>{n.part ? `${n.kind}: ${partName(n.part)}` : n.kind}</Link>
                </Fact>
                {n.part && <StoreLinks stores={n.part.stores} />}
              </div>
            ))}
          </Block>
        )}
        {later.length > 0 && <Block title="After that">{later.map(row)}</Block>}
        {papers.length > 0 && (
          <Block title="Documents that run out">
            {papers.map((p) => (
              <Paper key={p.id} p={p} car={p.c.name} />
            ))}
          </Block>
        )}
        {spent.length > 0 && (
          <Block title="Spent this year">
            {spent.map((c) => (
              <Fact key={c.id} meta={plural(c.timesThisYear, 'time')} end={money(c.spentCents)}>
                <Link to={carPath(c.id, 'maintenance')}>{c.name}</Link>
              </Fact>
            ))}
          </Block>
        )}
      </div>
    </>
  );
}
function Paper({ p, car }: { p: CarLine['papers'][number]; car?: string }) {
  const { today } = useMe(),
    left = daysBetween(today, p.expiresOn!);
  return (
    <Fact
      icon={FileText}
      meta={car}
      end={<span className={left < 0 ? 'danger' : left <= 60 ? 'warning' : ''}>{shortDate(p.expiresOn!, today)}</span>}
    >
      <a href={fileHref(p.id)} target="_blank" rel="noreferrer">
        {p.name}
      </a>
    </Fact>
  );
}
/** Miles driven each month. */
function Months({ months }: { months: OneCar['months'] }) {
  const most = Math.max(...months.map((m) => m.miles), 1),
    usual = Math.round(months.reduce((n, m) => n + m.miles, 0) / months.length);
  return (
    <div className="miles" role="img" aria-label={`Miles driven a month, about ${usual.toLocaleString('en-US')}`}>
      {months.map((m) => (
        <span key={m.month} title={mi(m.miles)}>
          <i style={{ height: `${Math.round((m.miles / most) * 56)}px` }} />
          {'JFMAMJJASOND'[Number(m.month.slice(5)) - 1]}
        </span>
      ))}
    </div>
  );
}
function Side({ c, papers }: { c: OneCar; papers: CarLine['papers'] }) {
  const { today } = useMe(),
    m = c.mileage,
    last = c.readings[0];
  return (
    <>
      <Related title="Mileage">
        {m ? (
          <>
            <p className="figure">
              {m.estimated ? 'About ' : ''}
              {m.miles.toLocaleString('en-US')}
            </p>
            <p className="meta">
              {m.estimated
                ? `Worked out from ${mi(m.read)} on ${shortDate(m.readOn, today)}`
                : `${last ? `${sourceText(last)} · ` : ''}${shortDate(m.readOn, today)}`}
            </p>
            {c.months.length > 1 && <Months months={c.months} />}
            {m.perDay !== null && m.perDay > 0 && (
              <p className="meta">About {Math.round(m.perDay * 30.4).toLocaleString('en-US')} miles a month</p>
            )}
          </>
        ) : (
          <p className="meta">None yet.</p>
        )}
      </Related>
      {papers.length > 0 && (
        <Related title="Documents that run out">
          {papers.map((p) => (
            <Paper key={p.id} p={p} />
          ))}
        </Related>
      )}
    </>
  );
}
function CarForm({ c, onClose }: { c?: OneCar; onClose: (id?: string) => void }) {
  const act = useAct(),
    go = useDo(),
    nav = useNavigate(),
    { access } = useMe(),
    // As it was opened, whatever is loaded meanwhile.
    [was] = useState(c),
    [deleting, setDeleting] = useState(false);
  if (deleting && c)
    return (
      <Confirm
        title={`Delete the ${c.name}`}
        action="Delete"
        files={access.documents !== 'none'}
        onClose={() => onClose()}
        onConfirm={async (files) => {
          await nav('/autos');
          await go('autos.delete', { id: c.id, files }, `${c.name} deleted`);
        }}
      >
        Its routine maintenance and the tasks for it, parts, sizes and history go with it.
      </Confirm>
    );
  return (
    <FormDialog
      title={c ? `Edit the ${c.name}` : 'Add a car'}
      submit={c ? 'Save' : 'Add car'}
      onClose={() => onClose()}
      initial={c ?? {}}
      intro={c && <EditIntro s={c} name="this car" onDelete={() => setDeleting(true)} />}
      fields={[
        { name: 'name', label: 'What you call it', required: true, max: 60, placeholder: 'CR-V' },
        { name: 'description', label: 'Year, make and model', max: 200, placeholder: '2022 Honda CR-V Hybrid' },
        ...(c
          ? []
          : [
              {
                name: 'miles',
                label: 'What the odometer says today',
                type: 'number',
                half: true,
              } as const,
            ]),
        { name: 'serial', label: 'VIN', max: 100, half: true },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      onSubmit={async ({ miles, ...v }) => {
        if (was) await act('autos.update', { id: was.id, ...changed(was, v) });
        else
          onClose(
            (
              await act('autos.create', {
                ...v,
                ...(typeof miles === 'number' ? { miles } : {}),
              } as ActionInput<'autos.create'>)
            ).id,
          );
      }}
    />
  );
}
const MileageForm = ({ c, onClose }: { c: OneCar; onClose: () => void }) => {
  const act = useAct(),
    { today } = useMe();
  return (
    <FormDialog
      narrow
      title="Update mileage"
      submit="Save"
      onClose={onClose}
      initial={{ on: today }}
      intro={c.mileage && `Last: ${mi(c.mileage.read)} on ${fullDate(c.mileage.readOn)}.`}
      fields={[
        { name: 'miles', label: 'What the odometer says', type: 'number', required: true },
        { name: 'on', label: 'Read on', type: 'date', required: true },
      ]}
      onSubmit={(v) => act('autos.set_mileage', { id: c.id, miles: Number(v['miles']), on: String(v['on']) })}
    />
  );
};
/** Asks for the odometer, once what is known of it is old. */
function ByHand({ c }: { c: OneCar }) {
  const go = useDo(),
    { today } = useMe(),
    [miles, setMiles] = useState(''),
    m = c.mileage;
  return (
    <form
      className="card pad by-hand"
      onSubmit={(e) => {
        e.preventDefault();
        void go('autos.set_mileage', { id: c.id, miles: Number(miles) }, 'Mileage saved');
      }}
    >
      <div className="grow">
        <label className="strong" htmlFor="odometer">
          What does the odometer say?
        </label>
        <p className="meta">
          {m
            ? `Last typed in ${shortDate(m.readOn, today)}: ${mi(m.read)}.${m.estimated ? ` Due dates use a guess of ${mi(m.miles)} until you update it.` : ''}`
            : 'Maintenance by miles comes due once this is known.'}
        </p>
      </div>
      <input
        id="odometer"
        className="input"
        type="number"
        min={0}
        max={2_000_000}
        required
        placeholder={m ? String(m.miles) : ''}
        value={miles}
        onChange={(e) => setMiles(e.target.value)}
      />
      <button className="btn primary">Save</button>
    </form>
  );
}
interface Entity {
  entity: string;
  name: string;
  miles: number | null;
}
function Gear({ c, onClose }: { c: OneCar; onClose: () => void }) {
  const act = useAct(),
    go = useDo(),
    { member, today } = useMe(),
    [was] = useState(c),
    [from, setFrom] = useState<'hand' | 'home_assistant'>(c.haEntity ? 'home_assistant' : 'hand'),
    [chosen, setEntity] = useState(c.haEntity ?? ''),
    [asking, setAsking] = useState(false),
    ha = from === 'home_assistant' && c.homeAssistant;
  const found = useQuery({
      queryKey: ['odometers'],
      queryFn: () => send<Entity[]>('GET', '/home-assistant/odometers', { read: true }),
      enabled: ha,
      staleTime: 60_000,
    }),
    all = found.data ?? [],
    // One that Home Assistant no longer has stays chosen, to be seen and changed.
    list =
      c.haEntity && !all.some((e) => e.entity === c.haEntity)
        ? [{ entity: c.haEntity, name: c.haEntity, miles: null }, ...all]
        : all,
    entity = chosen || (list.length === 1 ? list[0]!.entity : '');
  const readNow = async () => {
    setAsking(true);
    try {
      const { problem } = await send<{ problem: string | null }>('POST', `/home-assistant/cars/${c.id}/read`);
      await refresh();
      if (problem) toast(problem, { bad: true });
      else toast('Mileage read');
    } catch (e) {
      toast(errorText(e), { bad: true });
    } finally {
      setAsking(false);
    }
  };
  return (
    <Modal title={`${c.name}: mileage and reminders`} onClose={onClose}>
      <div className="stack">
        <div className="stack sm">
          <h3>Where the mileage comes from</h3>
          <Segmented
            label="Where the mileage comes from"
            value={from}
            onChange={setFrom}
            options={[
              [
                'hand',
                <>
                  <Pencil aria-hidden />
                  By hand
                </>,
              ],
              [
                'home_assistant',
                <>
                  <House aria-hidden />
                  Home Assistant
                </>,
              ],
            ]}
          />
          {from === 'home_assistant' && !c.homeAssistant && (
            <p className="note">
              Home Assistant isn’t set up yet.{' '}
              {member.role === 'owner' ? (
                <Link to="/settings/home-assistant">Set it up in Settings</Link>
              ) : (
                'The Owner sets it up in Settings.'
              )}
            </p>
          )}
          {ha && found.error && <Problem error={found.error} />}
          {ha && (found.data || c.haEntity) && (
            <div className="field">
              <label htmlFor="entity">Its odometer</label>
              <Choose
                id="entity"
                label="Its odometer"
                value={entity}
                onChange={setEntity}
                options={[
                  ...(entity ? [] : [['', 'Choose one'] as const]),
                  ...list.map((e) => [e.entity, e.miles === null ? e.name : `${e.name} (${mi(e.miles)})`] as const),
                ]}
              />
              {found.data && !all.length && <p className="help">Home Assistant has nothing that measures miles yet.</p>}
            </div>
          )}
          {ha && c.haEntity === entity && c.haEntity && (
            <div className="row between wrap">
              <p className={`meta ${c.haProblem ? 'warning' : ''}`}>
                {c.haProblem ?? (c.haCheckedAt ? `Read ${ago(c.haCheckedAt).toLowerCase()}` : 'Not read yet')}
              </p>
              <button type="button" className="link" disabled={asking} onClick={() => void readNow()}>
                <RefreshCw aria-hidden />
                {asking ? 'Reading…' : 'Read now'}
              </button>
            </div>
          )}
        </div>
        <hr className="hr" />
        <Form
          submit="Save"
          initial={c}
          fields={[
            {
              name: 'remindMiles',
              section: 'When routine maintenance shows in Tasks',
              label: 'Miles before it is due',
              type: 'number',
              required: true,
              half: true,
            },
            {
              name: 'remindDays',
              label: 'Or days before',
              type: 'number',
              required: true,
              half: true,
              help: 'It shows as due soon from then.',
            },
          ]}
          onSubmit={async (v) => {
            const odometer = ha ? entity || null : from === 'hand' ? null : c.haEntity,
              moved = odometer !== c.haEntity;
            if (from === 'home_assistant' && !odometer) throw new Error('Choose its odometer in Home Assistant.');
            await act('autos.update', {
              id: c.id,
              ...changed(was, v),
              ...(moved ? { haEntity: odometer } : {}),
            });
            onClose();
            if (moved && odometer) await readNow();
          }}
        >
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </Form>
        {c.readings.length > 0 && (
          <details>
            <summary>Mileage so far</summary>
            <div className="readings">
              {c.readings.map((r) => (
                <Fact
                  key={r.id}
                  meta={sourceText(r)}
                  end={
                    <span className="row">
                      {shortDate(r.readOn, today)}
                      {r.source !== 'work' && (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Delete ${mi(r.miles)} on ${fullDate(r.readOn)}`}
                          onClick={() => void go('autos.delete_reading', { id: r.id }, 'Mileage deleted')}
                        >
                          <Trash2 aria-hidden />
                        </button>
                      )}
                    </span>
                  }
                >
                  {mi(r.miles)}
                </Fact>
              ))}
            </div>
          </details>
        )}
      </div>
    </Modal>
  );
}
function CarPage({ c, can }: { c: OneCar; can: boolean }) {
  const { tab: asked, part } = useParams(),
    { access, today } = useMe(),
    wide = useWide(),
    [open, setOpen] = useState<'gear' | 'edit' | 'miles' | null>(null),
    tab: Tab = TABS.find(([t]) => t === asked)?.[0] ?? 'maintenance',
    close = () => setOpen(null),
    old = !c.mileage || daysBetween(c.mileage.readOn, today) >= STALE,
    ask = can && !c.haEntity && old && tab === 'maintenance' && !part;
  let body: ReactNode;
  if (tab === 'parts') body = <Parts c={c} can={can} />;
  else if (tab === 'specs') body = <Specs of={c} can={can} />;
  else if (tab === 'purchases') body = <BoughtFor s={c} can={can} />;
  else if (tab === 'warranty') body = <Warranties s={c} can={can} />;
  else if (tab === 'documents')
    body = (
      <DocumentBrowser
        of={{ type: 'auto', id: c.id }}
        hint="Drop receipts, inspection reports, the registration or the manual"
      />
    );
  else if (tab === 'links') body = <SharedLinks of={{ type: 'auto', id: c.id }} links={c.links} can={can} />;
  else
    body = (
      <>
        <Maintenance
          thing={c}
          can={can}
          part={part}
          gear={can && <GearButton label="Mileage and reminders" onClick={() => setOpen('gear')} />}
        />
        {!part && c.notes && (
          <section className="card pad stack sm">
            <h2>Notes</h2>
            <p className="pre">{c.notes}</p>
          </section>
        )}
      </>
    );
  return (
    <>
      {!wide && <Back to="/autos">Autos</Back>}
      <ThingHead
        s={c}
        icon={Car}
        can={can}
        inside={!!part}
        sub={[c.description, milesOf(c.mileage)].filter(Boolean).join(' · ')}
      >
        {can && (
          <>
            {!ask && (
              <button type="button" className="btn" onClick={() => setOpen('miles')}>
                <CircleGauge aria-hidden />
                Update mileage
              </button>
            )}
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
          </>
        )}
        <CloseLink to="/autos" />
      </ThingHead>
      {ask && <ByHand c={c} />}
      {can && c.haEntity && c.haProblem && old && (
        <p className="note t-amber">
          <TriangleAlert aria-hidden />
          <span>
            No new mileage since {c.mileage ? shortDate(c.mileage.readOn, today) : 'it was set up'}. {c.haProblem}
          </span>
        </p>
      )}
      <Folder
        label={`The ${c.name}`}
        value={tab}
        tabs={TABS.filter(
          ([t]) =>
            (t !== 'documents' || access.documents !== 'none') && (t !== 'purchases' || access.purchases !== 'none'),
        ).map(([id, name]) => ({
          id,
          name,
          to: carPath(c.id, id),
        }))}
        className="stack"
      >
        {body}
      </Folder>
      {open === 'gear' && <Gear c={c} onClose={close} />}
      {open === 'edit' && <CarForm c={c} onClose={close} />}
      {open === 'miles' && <MileageForm c={c} onClose={close} />}
    </>
  );
}
export default function Autos() {
  const { id } = useParams(),
    { access } = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    can = access.autos === 'all',
    { data, error } = useAction('autos.list', {}, wide || !id),
    one = useAction('autos.get', { id: id ?? '' }, !!id),
    [adding, setAdding] = useState(false),
    cars = data?.cars ?? [],
    c = id && one.data?.id === id ? one.data : undefined;
  const waiting = error ? <Problem error={error} /> : <Loading />;
  return (
    <>
      <Panes
        label="Autos"
        open={id}
        alone
        head={
          <PageHead title="Autos" second={!!id} sub="Maintenance, parts and mileage">
            {can && (
              <button type="button" className="btn primary" onClick={() => setAdding(true)}>
                <Plus aria-hidden />
                Add a car
              </button>
            )}
          </PageHead>
        }
        list={
          data ? (
            <>
              <div className={wide ? '' : 'card clip'}>
                {cars.map((x) => (
                  <Line key={x.id} c={x} on={x.id === id} />
                ))}
                {!cars.length && (
                  <Empty icon={Car} title="No cars yet">
                    Add one to keep its maintenance, parts, sizes and receipts together.
                  </Empty>
                )}
              </div>
              {!wide && cars.length > 0 && <Overview cars={cars} />}
            </>
          ) : (
            waiting
          )
        }
        side={c && <Side c={c} papers={cars.find((x) => x.id === c.id)?.papers ?? []} />}
      >
        {id ? (
          c ? (
            <CarPage key={c.id} c={c} can={can} />
          ) : one.error ? (
            <>
              <Back to="/autos">Autos</Back>
              <Problem error={one.error} />
            </>
          ) : (
            <Loading />
          )
        ) : (
          data && cars.length > 0 && <Overview cars={cars} />
        )}
      </Panes>
      {adding && (
        <CarForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(carPath(made));
          }}
        />
      )}
    </>
  );
}

import { daysBetween } from '@lp/shared';
import { useQuery } from '@tanstack/react-query';
import {
  Camera,
  Car,
  CircleGauge,
  FileText,
  House,
  Package,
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
import { ItemFiles } from '../files.tsx';
import { errorText, refresh, send, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { carPath, leftText, mi, milesOf, type Car as OneCar, type CarLine } from '../lib/autos.ts';
import { findPurchases } from '../lib/choices.ts';
import { ago, fullDate, money, plural, shortDate } from '../lib/format.ts';
import { useWide } from '../lib/layout.ts';
import { Block, CloseLink, Fact, Panes, Related } from '../panes.tsx';
import { LANDSCAPE, PhotoCrop } from '../photo-crop.tsx';
import { Choose } from '../picker.tsx';
import {
  Back,
  Confirm,
  Empty,
  Folder,
  Form,
  FormDialog,
  Loading,
  Modal,
  PageHead,
  Problem,
  Segmented,
  fileHref,
  toast,
  usePeople,
} from '../ui.tsx';
import { History, JobPage, Maintenance, WorkPage } from './auto-jobs.tsx';
import { Parts, Specs, StoreLinks } from './auto-parts.tsx';

const TABS = [
  ['maintenance', 'Maintenance'],
  ['parts', 'Parts'],
  ['specs', 'Sizes and specs'],
  ['history', 'History'],
  ['documents', 'Documents'],
] as const;
type Tab = (typeof TABS)[number][0];
/** A mileage typed in by hand is asked for again after this many days. */
const STALE = 21;
const tone = (state: string): string => (state === 'late' ? 'danger' : state === 'soon' ? 'warning' : '');

/** The car's photo, or a drawing of a car until there is one. Its version is in the address, so a new one shows at once. */
const Photo = ({ c, small, alt = '' }: { c: { id: string; photo: string | null }; small?: boolean; alt?: string }) =>
  c.photo ? (
    <img src={`/api/autos/${c.id}/photo?${small ? 'size=small&' : ''}v=${c.photo}`} alt={alt} />
  ) : (
    <Car aria-hidden />
  );
function Line({ c, on }: { c: CarLine; on: boolean }) {
  const next = c.jobs.find((j) => j.state !== 'done');
  return (
    <Link className="line tall auto-line" to={carPath(c.id)} aria-current={on ? 'true' : undefined}>
      <span className="car-thumb">
        <Photo c={c} small />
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
    order = { late: 0, soon: 1, ok: 2, done: 3 },
    all = cars
      .flatMap((c) => c.jobs.map((j) => ({ c, j })))
      .filter((x) => x.j.state !== 'done')
      .toSorted(
        (a, b) =>
          order[a.j.state] - order[b.j.state] ||
          (a.j.aboutOn ?? '9999-12-31').localeCompare(b.j.aboutOn ?? '9999-12-31'),
      ),
    near = all.filter((x) => x.j.state !== 'ok'),
    later = all.filter((x) => x.j.state === 'ok').slice(0, 6),
    // Two jobs can want the same filter: it is bought once.
    buy = near
      .flatMap(({ c, j }) => j.toBuy.map((n) => ({ c, j, ...n })))
      .filter((n, i, list) => list.findIndex((x) => x.kindId === n.kindId) === i),
    papers = cars
      .flatMap((c) => c.papers.map((p) => ({ c, ...p })))
      .toSorted((a, b) => a.expiresOn!.localeCompare(b.expiresOn!))
      .slice(0, 6),
    spent = cars.filter((c) => c.timesThisYear);
  const row = ({ c, j }: (typeof all)[number]) => (
    <Fact
      key={j.id}
      icon={Wrench}
      meta={c.name}
      end={
        <>
          <span className={tone(j.state)}>{leftText(j)}</span>
          {j.aboutOn && j.state !== 'late' && <span className="meta">about {shortDate(j.aboutOn, today)}</span>}
        </>
      }
    >
      <Link to={carPath(c.id, 'maintenance', j.id)}>{j.name}</Link>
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
                  meta={`${n.c.name}: ${n.j.name} · ${n.onHand ? `only ${n.onHand} of ${n.quantity}` : 'none'} on the shelf`}
                >
                  <Link to={carPath(n.c.id, 'parts')}>
                    {n.part ? `${n.kind}: ${`${n.part.name} ${n.part.partNo}`.trim()}` : n.kind}
                  </Link>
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
                <Link to={carPath(c.id, 'history')}>{c.name}</Link>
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
                : `${last?.source === 'home_assistant' ? 'From Home Assistant' : 'Typed in'} · ${shortDate(m.readOn, today)}`}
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
      {c.purchase && (
        <Related title="Goes with">
          <Fact icon={Package} meta="Purchase">
            <Link to={`/purchases/${c.purchase.id}`}>{c.purchase.name}</Link>
          </Fact>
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
        Its jobs, parts, sizes and history go with it.
      </Confirm>
    );
  return (
    <FormDialog
      title={c ? `Edit the ${c.name}` : 'Add a car'}
      submit={c ? 'Save' : 'Add car'}
      onClose={() => onClose()}
      initial={c ?? {}}
      intro={
        c && (
          <span className="row wrap">
            {c.photo && (
              <button
                type="button"
                className="link"
                onClick={() => void go('autos.set_photo', { id: c.id, imageBase64: null }, 'Photo removed')}
              >
                Remove photo
              </button>
            )}
            <button type="button" className="link danger" onClick={() => setDeleting(true)}>
              <Trash2 aria-hidden />
              Delete this car
            </button>
          </span>
        )
      }
      fields={[
        { name: 'name', label: 'What you call it', required: true, max: 60, placeholder: 'RAV4' },
        { name: 'description', label: 'Year, make and model', max: 200, placeholder: '2021 Toyota RAV4 Hybrid' },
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
        ...(access.purchases === 'none'
          ? []
          : [
              {
                name: 'purchaseId',
                label: 'The purchase it goes with',
                type: 'pick',
                pick: { find: findPurchases, none: 'None', current: c?.purchase?.name },
              } as const,
            ]),
      ]}
      onSubmit={async ({ miles, ...v }) => {
        if (c) await act('autos.update', { id: c.id, ...v });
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
            : 'Jobs by miles come due once this is known.'}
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
    people = usePeople(),
    [from, setFrom] = useState<'hand' | 'home_assistant'>(
      c.mileageSource === 'home_assistant' ? 'home_assistant' : 'hand',
    ),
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
            { name: 'remind', label: 'Add a task when a job comes due', type: 'check', section: 'Reminders' },
            {
              name: 'remindMemberId',
              label: 'For',
              type: 'select',
              when: (v) => !!v['remind'],
              options: [
                ...(c.remindMemberId ? [] : [['', 'Nobody in particular'] as const]),
                ...people.map((p) => [p.id, p.name] as const),
              ],
            },
            {
              name: 'remindMiles',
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
              help: 'A job shows as due soon from then.',
            },
          ]}
          onSubmit={async (v) => {
            const moved = from !== c.mileageSource || (from === 'home_assistant' && entity !== (c.haEntity ?? ''));
            await act('autos.update', {
              id: c.id,
              ...v,
              ...(moved ? { mileageSource: from, haEntity: from === 'home_assistant' ? entity || null : null } : {}),
            });
            onClose();
            if (moved && from === 'home_assistant') await readNow();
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
                  meta={
                    { hand: 'Typed in', home_assistant: 'Home Assistant', work: 'From work logged' }[r.source] ??
                    r.source
                  }
                  end={
                    <span className="row">
                      {shortDate(r.readOn, today)}
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Delete ${mi(r.miles)} on ${fullDate(r.readOn)}`}
                        onClick={() => void go('autos.delete_reading', { id: r.id }, 'Mileage deleted')}
                      >
                        <Trash2 aria-hidden />
                      </button>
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
    act = useAct(),
    wide = useWide(),
    [open, setOpen] = useState<'gear' | 'edit' | 'miles' | null>(null),
    [picked, setPicked] = useState<File | null>(null),
    tab: Tab = TABS.find(([t]) => t === asked)?.[0] ?? 'maintenance',
    close = () => setOpen(null),
    job = tab === 'maintenance' ? c.jobs.find((j) => j.id === part) : undefined,
    work = tab === 'history' ? c.history.find((h) => h.id === part) : undefined,
    old = !c.mileage || daysBetween(c.mileage.readOn, today) >= STALE,
    ask = can && c.mileageSource === 'hand' && old && tab === 'maintenance' && !part;
  let body: ReactNode;
  if (part && (tab === 'maintenance' || tab === 'history') && !job && !work)
    body = (
      <Empty icon={Wrench} title="That isn’t here any more">
        <Link to={carPath(c.id, tab)}>Back to {tab === 'history' ? 'the history' : 'maintenance'}</Link>
      </Empty>
    );
  else if (job) body = <JobPage key={job.id} c={c} j={job} can={can} />;
  else if (work) body = <WorkPage key={work.id} c={c} h={work} can={can} />;
  else if (tab === 'parts') body = <Parts c={c} can={can} />;
  else if (tab === 'specs') body = <Specs c={c} can={can} />;
  else if (tab === 'history') body = <History c={c} can={can} />;
  else if (tab === 'documents')
    body = (
      <ItemFiles
        kinds="item"
        title="Documents"
        of={{ type: 'auto', id: c.id }}
        folder={c.folder}
        root="Autos"
        hint="Drop receipts, inspection reports, the registration or the manual"
      />
    );
  else body = <Maintenance c={c} can={can} onGear={() => setOpen('gear')} />;
  return (
    <>
      {!wide && <Back to="/autos">Autos</Back>}
      <div className={`car-head ${part ? 'inside' : ''}`}>
        <span className="car-photo">
          <Photo c={c} alt={c.description || c.name} />
          {can && (
            <label className="icon-btn" title={c.photo ? 'Change the photo' : 'Add a photo'}>
              <Camera aria-hidden />
              <span className="sr">{c.photo ? 'Change the photo' : 'Add a photo'}</span>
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
          <PageHead big title={c.name} sub={[c.description, milesOf(c.mileage)].filter(Boolean).join(' · ')}>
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
          </PageHead>
        </div>
      </div>
      {ask && <ByHand c={c} />}
      {can && c.mileageSource === 'home_assistant' && c.haProblem && old && (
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
        tabs={TABS.filter(([t]) => t !== 'documents' || access.documents !== 'none').map(([id, name]) => ({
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
      {picked && (
        <PhotoCrop
          file={picked}
          shape={LANDSCAPE}
          onClose={() => setPicked(null)}
          onSave={(imageBase64) =>
            act('autos.set_photo', { id: c.id, imageBase64 }).then(
              () => {
                toast('Photo saved');
                return true;
              },
              (e: unknown) => {
                toast(errorText(e), { bad: true });
                return false;
              },
            )
          }
        />
      )}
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

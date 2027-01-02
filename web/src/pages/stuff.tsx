import type { ActionInput, ActionOutput } from '@lp/server/api';
import { ASSET_STATUSES } from '@lp/shared';
import { Boxes, FileText, House, Pencil, Plus, ShoppingCart, Wrench } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { DocumentBrowser } from '../documents-browser.tsx';
import { StoreLinks } from '../kept.tsx';
import { useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { changed } from '../lib/changed.ts';
import { fullDate, money, plural, shortDate } from '../lib/format.ts';
import { useWide } from '../lib/layout.ts';
import { leftText, partName, thingPath, tone, whatOf } from '../lib/things.ts';
import { Block, CloseLink, Fact, Panes, Related } from '../panes.tsx';
import { Choose } from '../picker.tsx';
import { SharedLinks } from '../shared-links.tsx';
import { Back, Confirm, Empty, Folder, FormDialog, Loading, PageHead, Problem, SearchBox, useSettled } from '../ui.tsx';
import { Maintenance } from './maintenance.tsx';
import { categoryIcon } from './purchase-categories.tsx';
import { Parts } from './thing-parts.tsx';
import { BoughtFor, CoverageBadge, EditIntro, ThingHead, ThingPhoto, Warranties } from './thing-tabs.tsx';

type Listed = ActionOutput<'stuff.list'>[number];
type One = ActionOutput<'stuff.get'>;
type Tab = 'overview' | 'maintenance' | 'parts' | 'purchases' | 'warranty' | 'documents' | 'links';
const stuffPath = (id: string, tab = '', part = ''): string => thingPath('stuff', id, tab, part);
const STATUS_NAME: Record<string, string> = ASSET_STATUSES;
/** Where one is: its house and room, then whatever was typed. */
const whereText = (x: Pick<One, 'home' | 'room' | 'place'>): string =>
  [x.home?.name, x.room?.name, x.place].filter(Boolean).join(' · ');

export function StuffForm({
  s,
  start,
  onClose,
}: {
  s?: One;
  /** The house and the room a new one is in. */
  start?: { homeId: string; roomId?: string };
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    go = useDo(),
    nav = useNavigate(),
    { access } = useMe(),
    // As it was opened, whatever is loaded meanwhile.
    [was] = useState(s),
    [deleting, setDeleting] = useState(false),
    sorts = access.purchases !== 'none',
    categories = useAction('purchases.list_categories', {}, sorts).data ?? [],
    houses = useAction('house.list', {}).data;
  // The form keeps what it opened with, so where things can be has to be here first.
  if (!houses) return null;
  if (deleting && s)
    return (
      <Confirm
        title={`Delete ${s.name}`}
        action="Delete"
        files={access.documents !== 'none'}
        onClose={() => onClose()}
        onConfirm={async (files) => {
          await nav('/stuff');
          await go('stuff.delete', { id: s.id, files }, `${s.name} deleted`);
        }}
      >
        Its upkeep, warranties and history go with it. What was bought for it stays in Purchases. To keep the history of
        something you gave away, set it to Gone instead.
      </Confirm>
    );
  const at = (x?: { homeId: string | null; roomId?: string | null }) =>
    x?.homeId ? [x.homeId, x.roomId].filter(Boolean).join(':') : '';
  return (
    <FormDialog
      title={s ? `Edit ${s.name}` : 'Add stuff'}
      submit={s ? 'Save' : 'Add'}
      onClose={() => onClose()}
      initial={{ status: 'in_use', ...s, at: at(s ?? start) }}
      intro={
        s ? (
          <EditIntro s={s} name="this" onDelete={() => setDeleting(true)} />
        ) : (
          'Anything worth looking after. It doesn’t need a purchase: that can come next, or never.'
        )
      }
      fields={[
        { name: 'name', label: 'What it is', required: true, max: 160, placeholder: 'Washing machine' },
        ...(sorts
          ? [
              {
                name: 'categoryId',
                label: 'Category',
                type: 'select',
                half: true,
                options: [['', 'No category'], ...categories.map((c) => [c.id, c.name] as const)],
              } as const,
            ]
          : []),
        {
          name: 'status',
          label: 'Status',
          type: 'select',
          half: true,
          options: Object.entries(ASSET_STATUSES),
        },
        ...(houses.length
          ? [
              {
                name: 'at',
                label: 'House and room',
                type: 'select',
                half: true,
                options: [
                  ['', 'Not in a house'],
                  ...houses.flatMap((h) => [
                    [h.id, h.name] as const,
                    ...h.rooms.map((r) => [`${h.id}:${r.id}`, `${h.name}: ${r.name}`] as const),
                  ]),
                ],
              } as const,
            ]
          : []),
        { name: 'place', label: 'Where exactly', max: 120, half: true, placeholder: 'Under the sink' },
        { name: 'make', label: 'Make', max: 100, half: true },
        { name: 'model', label: 'Model', max: 100, half: true },
        { name: 'serial', label: 'Serial number', max: 100, half: true },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      onSubmit={async ({ at: where, ...v }) => {
        const [homeId = null, roomId = null] = where ? String(where).split(':') : [],
          input = { ...v, homeId, roomId };
        if (was) await act('stuff.update', { id: was.id, ...changed(was, input) });
        else onClose((await act('stuff.create', input as unknown as ActionInput<'stuff.create'>)).id);
      }}
    />
  );
}

function Line({ s, on, within }: { s: Listed; on: boolean; within: string }) {
  const next = s.routines.find((r) => r.state === 'late' || r.state === 'soon');
  return (
    <Link
      className="line tall auto-line stuff"
      to={{ pathname: stuffPath(s.id), search: within }}
      aria-current={on ? 'true' : undefined}
    >
      <span className="car-thumb">
        <ThingPhoto s={s} icon={categoryIcon(s.icon ?? 'package')} small />
      </span>
      <span className="grow">
        <span className="title">{s.name}</span>
        <span className="meta">
          {[
            s.status !== 'in_use' && STATUS_NAME[s.status], // The room first: it tells them apart, and the line is short.
            [s.room?.name, s.place, s.home?.name].filter(Boolean).join(' · ') ||
              [s.make, s.model].filter(Boolean).join(' '),
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      {next ? (
        <span className={`meta end ${tone(next.state)}`}>
          <span>{next.name}</span>
          <span>{leftText(next)}</span>
        </span>
      ) : (
        s.coverage === 'ends_soon' && <span className="meta end warning">Warranty ends soon</span>
      )}
    </Link>
  );
}
function Start({ all }: { all: Listed[] }) {
  const { today } = useMe(),
    due = all
      .flatMap((s) => s.routines.map((r) => ({ s, r })))
      .filter((x) => x.r.state !== 'done')
      .toSorted((a, b) => (a.r.dueOn ?? '9999').localeCompare(b.r.dueOn ?? '9999')),
    // Two can want the same filter: it is bought once.
    buy = due
      .filter((x) => x.r.state !== 'ok')
      .flatMap(({ s, r }) => r.toBuy.map((n) => ({ s, r, ...n })))
      .filter((n, i, list) => list.findIndex((x) => x.kindId === n.kindId) === i),
    covered = all
      .filter((s) => s.coveredUntil && (s.coverage === 'covered' || s.coverage === 'ends_soon'))
      .toSorted((a, b) => a.coveredUntil!.localeCompare(b.coveredUntil!));
  return (
    <>
      <div>
        <h2>What your stuff needs</h2>
        <p className="meta">Pick something in the list to open it.</p>
      </div>
      <div className="overview">
        <Block title="Coming up">
          {due.slice(0, 8).map(({ s, r }) => (
            <Fact
              key={r.id}
              icon={Wrench}
              meta={s.name}
              end={<span className={tone(r.state)}>{r.dueOn ? shortDate(r.dueOn, today) : leftText(r)}</span>}
            >
              <Link to={stuffPath(s.id, 'maintenance', r.id)}>{r.name}</Link>
            </Fact>
          ))}
          {!due.length && <p className="muted">Nothing comes round yet.</p>}
        </Block>
        {buy.length > 0 && (
          <Block title="Buy before you start">
            {buy.map((n) => (
              <div className="to-buy" key={n.kindId}>
                <Fact
                  icon={ShoppingCart}
                  meta={`${n.s.name}: ${n.r.name} · ${n.onHand ? `only ${n.onHand} of ${n.quantity}` : 'none'} on the shelf`}
                >
                  <Link to={stuffPath(n.s.id, 'parts')}>{n.part ? `${n.kind}: ${partName(n.part)}` : n.kind}</Link>
                </Fact>
                {n.part && <StoreLinks stores={n.part.stores} />}
              </div>
            ))}
          </Block>
        )}
        {covered.length > 0 && (
          <Block title="Warranties, the next to end first">
            {covered.slice(0, 8).map((s) => (
              <Fact
                key={s.id}
                end={
                  <span className={s.coverage === 'ends_soon' ? 'warning' : ''}>
                    {shortDate(s.coveredUntil!, today)}
                  </span>
                }
              >
                <Link to={stuffPath(s.id, 'warranty')}>{s.name}</Link>
              </Fact>
            ))}
          </Block>
        )}
      </div>
    </>
  );
}
function Overview({ s }: { s: One }) {
  const cover = s.warranties.find((w) => w.coverage !== 'ended'),
    bought = s.purchases.toSorted((a, b) => a.purchasedOn.localeCompare(b.purchasedOn))[0],
    facts: [string, ReactNode, boolean?][] = [
      ['Category', s.category?.name],
      ['Status', STATUS_NAME[s.status]],
      [
        'Where',
        s.home ? (
          <>
            <Link className="inline-link" to={thingPath('house', s.home.id)}>
              {s.home.name}
            </Link>
            {[s.room?.name, s.place].filter(Boolean).map((x) => ` · ${x}`)}
          </>
        ) : (
          s.place
        ),
      ],
      ['Make', s.make],
      ['Model', s.model, true],
      ['Serial number', s.serial, true],
      ['First bought', bought && fullDate(bought.purchasedOn)],
      ['Spent in all', s.spentCents > 0 && money(s.spentCents)],
      [
        'Warranty',
        cover ? <CoverageBadge c={cover.coverage} days={cover.daysLeft} /> : s.warranties.length ? 'Ended' : null,
      ],
    ];
  return (
    <>
      <section className="card pad stack">
        <h2>Details</h2>
        <dl className="facts-grid">
          {facts.map(([k, v, mono]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className={mono && v ? 'mono' : ''}>{v || 'None'}</dd>
            </div>
          ))}
        </dl>
      </section>
      {s.notes && (
        <section className="card pad stack sm">
          <h2>Notes</h2>
          <p className="pre">{s.notes}</p>
        </section>
      )}
    </>
  );
}
function Side({ s }: { s: One }) {
  const { today } = useMe(),
    due = s.routines.filter((r) => r.state !== 'done').slice(0, 4),
    buy = due.flatMap((r) => r.needs.filter((n) => n.onHand < n.quantity)),
    last = s.history.slice(0, 4);
  return (
    <>
      {(due.length > 0 || s.tasks.length > 0) && (
        <Related title="Coming up">
          {s.tasks.slice(0, 4).map((t) => (
            <Fact key={t.id} icon={Wrench} end={t.dueOn && shortDate(t.dueOn, today)}>
              <Link to={stuffPath(s.id, 'maintenance', t.id)}>{t.title}</Link>
            </Fact>
          ))}
          {due.map((r) => (
            <Fact key={r.id} icon={Wrench} end={<span className={tone(r.state)}>{leftText(r)}</span>}>
              <Link to={stuffPath(s.id, 'maintenance', r.id)}>{r.name}</Link>
            </Fact>
          ))}
        </Related>
      )}
      {buy.length > 0 && (
        <Related title="Buy soon">
          {buy.map((n) => (
            <Fact key={n.kindId + n.place} icon={ShoppingCart} meta={`${n.onHand} on hand, uses ${n.quantity}`}>
              <Link to={stuffPath(s.id, 'parts')}>{n.kind}</Link>
            </Fact>
          ))}
        </Related>
      )}
      {last.length > 0 && (
        <Related title="Done last">
          {last.map((h) => (
            <Fact key={h.id} end={shortDate(h.doneOn, today)}>
              <Link to={stuffPath(s.id, 'maintenance', h.id)}>{whatOf(h)}</Link>
            </Fact>
          ))}
        </Related>
      )}
      {(s.home || s.folder) && (
        <Related title="Goes with">
          {s.home && (
            <Fact icon={House} meta={s.room?.name ?? 'House'}>
              <Link to={thingPath('house', s.home.id, 'appliances')}>{s.home.name}</Link>
            </Fact>
          )}
          {s.folder && (
            <Fact icon={FileText} meta="Documents">
              <Link to={`/documents/${s.folder.id}`}>{s.folder.name}</Link>
            </Fact>
          )}
        </Related>
      )}
    </>
  );
}
function OnePage({ s, can, within }: { s: One; can: boolean; within: string }) {
  const { tab: asked, part } = useParams(),
    { access } = useMe(),
    wide = useWide(),
    [editing, setEditing] = useState(false),
    sees = access.documents !== 'none',
    files = useAction('documents.tree', { for: { type: 'stuff', id: s.id } }, sees).data?.all ?? 0,
    parts = s.kinds.reduce((n, k) => n + k.parts.length, 0),
    todo = s.tasks.length + s.routines.filter((r) => r.state !== 'done').length,
    tabs = (
      [
        ['overview', 'Overview', 0],
        ['maintenance', 'Maintenance', todo],
        ['parts', 'Parts', parts],
        ...(access.purchases === 'none' ? [] : [['purchases', 'Purchases', s.purchases.length] as const]),
        ['warranty', 'Warranty', s.warranties.length],
        ...(sees ? [['documents', 'Documents', files] as const] : []),
        ['links', 'Links', s.links.length],
      ] as const
    ).map(([id, name, n]) => ({
      id: id as Tab,
      name: n ? `${name} (${n})` : name,
      to: stuffPath(s.id, id === 'overview' ? '' : id) + within,
    })),
    tab: Tab = tabs.find((t) => t.id === asked)?.id ?? 'overview';
  let body: ReactNode;
  if (tab === 'maintenance') body = <Maintenance thing={s} can={can} part={part} />;
  else if (tab === 'parts') body = <Parts c={s} can={can} />;
  else if (tab === 'purchases') body = <BoughtFor s={s} can={can} />;
  else if (tab === 'warranty') body = <Warranties s={s} can={can} />;
  else if (tab === 'documents')
    body = <DocumentBrowser of={{ type: 'stuff', id: s.id }} hint="Drop the manual, receipts or photos" />;
  else if (tab === 'links') body = <SharedLinks of={{ type: 'stuff', id: s.id }} links={s.links} can={can} />;
  else body = <Overview s={s} />;
  return (
    <>
      {!wide && <Back to={`/stuff${within}`}>Stuff</Back>}
      <ThingHead
        s={s}
        icon={categoryIcon(s.category?.icon ?? 'package')}
        can={can}
        inside={!!part}
        sub={[s.status !== 'in_use' && STATUS_NAME[s.status], [s.make, s.model].filter(Boolean).join(' '), whereText(s)]
          .filter(Boolean)
          .join(' · ')}
      >
        {can && (
          <button type="button" className="btn" onClick={() => setEditing(true)}>
            <Pencil aria-hidden />
            Edit
          </button>
        )}
        <CloseLink to={`/stuff${within}`} />
      </ThingHead>
      <Folder label={s.name} value={tab} tabs={tabs} className="stack">
        {body}
      </Folder>
      {editing && <StuffForm s={s} onClose={() => setEditing(false)} />}
    </>
  );
}
const SHOWN = [
  ['here', 'In use and stored'],
  ['in_use', 'In use'],
  ['stored', 'Stored'],
  ['gone', 'Gone'],
  ['all', 'Everything'],
] as const;
export default function Stuff() {
  const { id } = useParams(),
    { access } = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    can = access.stuff === 'all',
    [params, setParams] = useSearchParams(),
    place = params.get('place') ?? '',
    status = SHOWN.find(([x]) => x === params.get('status'))?.[0] ?? 'here',
    within = params.size ? `?${params}` : '',
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    { data, error } = useAction('stuff.list', { status, ...(search && { search }) }, wide || !id),
    one = useAction('stuff.get', { id: id ?? '' }, !!id),
    houses = useAction('house.list', {}, wide || !id).data ?? [],
    [adding, setAdding] = useState(false),
    // A place is a house, or what is in none.
    list = (data ?? []).filter((s) => !place || (place === 'none' ? !s.homeId : s.homeId === place)),
    groups = [...new Set(list.map((s) => s.category ?? ''))].toSorted(
      (a, b) => Number(!a) - Number(!b) || a.localeCompare(b),
    ),
    s = id && one.data?.id === id ? one.data : undefined,
    choose = (name: string, v: string) => {
      const next = new URLSearchParams(params);
      if (v) next.set(name, v);
      else next.delete(name);
      setParams(next, { replace: true });
    };
  return (
    <>
      <Panes
        label="Stuff"
        open={id}
        alone
        head={
          <>
            <PageHead title="Stuff" second={!!id} sub="What you own and look after">
              {can && (
                <button type="button" className="btn primary" onClick={() => setAdding(true)}>
                  <Plus aria-hidden />
                  Add stuff
                </button>
              )}
            </PageHead>
            <div className="row pair">
              {houses.length > 0 && (
                <Choose
                  className="slim"
                  label="Where"
                  value={place}
                  onChange={(v) => choose('place', v)}
                  options={[
                    ['', 'Everywhere'],
                    ...houses.map((h) => [h.id, h.name] as const),
                    ['none', 'Not in a house'],
                  ]}
                />
              )}
              <select
                className="input slim"
                aria-label="Status"
                value={status}
                onChange={(e) => choose('status', e.target.value === 'here' ? '' : e.target.value)}
              >
                {SHOWN.map(([v, t]) => (
                  <option key={v} value={v}>
                    {t}
                  </option>
                ))}
              </select>
            </div>
            <SearchBox label="Search, serial numbers included" value={q} onChange={setQ} />
          </>
        }
        list={
          data ? (
            <>
              <div className={wide ? '' : 'card clip'}>
                {groups.map((g) => (
                  <section key={g}>
                    <div className="line-head">
                      <h2>{g || 'No category'}</h2>
                      <span>{plural(list.filter((x) => (x.category ?? '') === g).length, 'thing')}</span>
                    </div>
                    {list
                      .filter((x) => (x.category ?? '') === g)
                      .map((x) => (
                        <Line key={x.id} s={x} on={x.id === id} within={within} />
                      ))}
                  </section>
                ))}
                {!list.length && (
                  <Empty icon={Boxes} title={search || place || status !== 'here' ? 'Nothing matches' : 'No stuff yet'}>
                    Add appliances, tools and anything else that needs looking after, to keep its repairs, parts,
                    warranty and manual together.
                  </Empty>
                )}
              </div>
              {!wide && list.length > 0 && <Start all={list} />}
            </>
          ) : error ? (
            <Problem error={error} />
          ) : (
            <Loading />
          )
        }
        side={s && <Side s={s} />}
      >
        {id ? (
          s ? (
            <OnePage key={s.id} s={s} can={can} within={within} />
          ) : one.error ? (
            <>
              <Back to="/stuff">Stuff</Back>
              <Problem error={one.error} />
            </>
          ) : (
            <Loading />
          )
        ) : (
          list.length > 0 && <Start all={list} />
        )}
      </Panes>
      {adding && (
        <StuffForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(stuffPath(made));
          }}
        />
      )}
    </>
  );
}

import type { ActionInput } from '@lp/server/api';
import { mi, withScheme } from '@lp/shared';
import {
  Check,
  CirclePlay,
  Clock,
  FileText,
  Layers,
  Link2,
  Paperclip,
  Pencil,
  Plus,
  SquareCheck,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ItemFiles, kindOptions, uploadAll } from '../files.tsx';
import { call, refresh, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import {
  about,
  byDate,
  carPath,
  isVideo,
  leftText,
  milesOf,
  partName,
  rhythm,
  siteOf,
  type Car,
  type Routine,
  type Work,
} from '../lib/autos.ts';
import { changed } from '../lib/changed.ts';
import { NEW, findContacts } from '../lib/choices.ts';
import { fileSize, fullDate, money, plural, shortDate } from '../lib/format.ts';
import { Bar, Fact } from '../panes.tsx';
import { Choose } from '../picker.tsx';
import {
  Badge,
  Confirm,
  Empty,
  FormDialog,
  GearButton,
  SectionHead,
  toast,
  usePeople,
  type FieldSpec,
  type Values,
} from '../ui.tsx';
import { Shelf, StoreLinks } from './auto-parts.tsx';
import { STATUS } from './projects.tsx';
import { LinkPicker, LinkedTasks } from './tasks.tsx';

const State = ({ r }: { r: Pick<Routine, 'state'> }) =>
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

/** What it is, when it comes due and whose it is. The rest of it is on its page. */
function RoutineForm({ c, routine: given, onClose }: { c: Car; routine?: Routine; onClose: (id?: string) => void }) {
  const act = useAct(),
    { today, member, access } = useMe(),
    // As it was opened, whatever is loaded meanwhile.
    people = usePeople(),
    [was] = useState(given),
    again = (v: Values) => v['how'] === 'again';
  const fields: FieldSpec[] = [
    { name: 'name', label: 'What to do', required: true, max: 120, placeholder: 'Change the oil and filter' },
    {
      name: 'how',
      label: 'When it is due',
      type: 'select',
      options: [
        ['again', 'Again and again'],
        ['once', 'Once, at a mileage'],
      ],
    },
    { name: 'everyMiles', label: 'Every how many miles', type: 'number', half: true, when: again, placeholder: '5000' },
    { name: 'every', label: 'Or every how long', type: 'number', half: true, when: again, placeholder: '6' },
    {
      name: 'unit',
      label: 'Counted in',
      type: 'select',
      half: true,
      when: again,
      options: [
        ['day', 'Days'],
        ['week', 'Weeks'],
        ['month', 'Months'],
        ['year', 'Years'],
      ],
      help: 'Fill in miles, a time, or both. Whichever comes first counts.',
    },
    { name: 'onceMiles', label: 'At this mileage', type: 'number', required: true, when: (v) => !again(v) },
    // What was logged counts once there is any.
    ...(was?.last
      ? []
      : ([
          {
            name: 'sinceMiles',
            label: 'Last done at, in miles',
            type: 'number',
            half: true,
            when: again,
            help: 'Before you started logging it here.',
          },
          { name: 'sinceOn', label: 'Last done on', type: 'date', half: true, when: again },
        ] satisfies FieldSpec[])),
    ...(access.tasks === 'own'
      ? []
      : [
          {
            name: 'assigneeId',
            label: 'Whose task it is',
            type: 'select',
            options: [['', 'Nobody yet'], ...people.map((p) => [p.id, p.name] as const)],
          } satisfies FieldSpec,
        ]),
    { name: 'steps', label: 'How to do it, a step on each line', type: 'textarea' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  return (
    <FormDialog
      title={was ? 'Edit routine maintenance' : 'Add routine maintenance'}
      submit={was ? 'Save' : 'Add'}
      onClose={() => onClose()}
      fields={fields}
      initial={{
        sinceMiles: c.mileage?.miles,
        sinceOn: today,
        assigneeId: member.id,
        ...was,
        every: was?.repeat?.every,
        unit: was?.repeat?.unit ?? 'month',
        // One that didn't count by miles until now starts from here.
        ...(was && !was.everyMiles && !was.sinceMiles ? { sinceMiles: c.mileage?.miles } : {}),
        how: was?.onceMiles ? 'once' : 'again',
      }}
      onSubmit={async ({ how, sinceMiles, sinceOn, every, unit, ...v }) => {
        const same = was?.repeat && was.repeat.every === every && was.repeat.unit === unit,
          input = {
            ...v,
            ...(how === 'once'
              ? { everyMiles: null, repeat: null }
              : { onceMiles: null, repeat: same ? was.repeat : every ? { every, unit } : null }),
            ...(typeof sinceMiles === 'number' ? { sinceMiles } : {}),
            ...(sinceOn ? { sinceOn } : {}),
          };
        if (was) await act('autos.update_routine', { id: was.id, ...changed(was, input) });
        else
          onClose(
            (await act('autos.create_routine', { autoId: c.id, ...input } as ActionInput<'autos.create_routine'>)).id,
          );
      }}
    />
  );
}
export function Maintenance({ c, can, onGear }: { c: Car; can: boolean; onGear: () => void }) {
  const { today, access } = useMe(),
    nav = useNavigate(),
    [open, setOpen] = useState<'add' | Routine | null>(null);
  return (
    <>
      <SectionHead
        title="Routine maintenance"
        sub="Repeating tasks, by miles or by date. Each shows in Tasks once it is nearly due"
        {...(can ? { gear: <GearButton label="Mileage and reminders" onClick={onGear} /> } : {})}
      >
        <span className="grow" />
        {can && access.tasks !== 'none' && access.tasks !== 'view' && (
          <button type="button" className="btn" onClick={() => setOpen('add')}>
            <Plus aria-hidden />
            Add routine maintenance
          </button>
        )}
      </SectionHead>
      {c.routines.length === 0 ? (
        <div className="card">
          <Empty icon={Wrench} title="No routine maintenance yet">
            Add what comes round, such as changing the oil every 5,000 miles, or once, such as the coolant at 100,000.
          </Empty>
        </div>
      ) : (
        <div className="card clip">
          <div className="table-wrap">
            <table className="adapt autos routines">
              <thead>
                <tr>
                  <th>What to do</th>
                  <th>Last done</th>
                  <th>Next due</th>
                  <th>Used up</th>
                  <th>Status</th>
                  {can && (
                    <th>
                      <span className="sr">Log</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {c.routines.map((r) => (
                  <tr key={r.id} className="go">
                    <td data-label="" className="lead">
                      <Link className="title" to={carPath(c.id, 'maintenance', r.id)}>
                        {r.name}
                      </Link>
                      <span className="meta">{rhythm(r)}</span>
                      {r.links.length + r.files > 0 && (
                        <span className="meta has">
                          <Paperclip aria-hidden />
                          {[r.links.length && plural(r.links.length, 'link'), r.files && plural(r.files, 'document')]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </td>
                    <td data-label="Last done">
                      {r.last ? (
                        <span>
                          {about(r.last)}
                          <span className="meta">{fullDate(r.last.doneOn)}</span>
                        </span>
                      ) : (
                        <span className="muted">Not logged yet</span>
                      )}
                    </td>
                    <td data-label="Next due">
                      {r.state === 'done' ? (
                        <span className="muted">Not again</span>
                      ) : (
                        <span>
                          {r.dueMiles === null || byDate(r) ? fullDate(r.dueOn) : mi(r.dueMiles)}
                          {r.dueMiles !== null && !byDate(r) && r.aboutOn && r.state !== 'late' && (
                            <span className="meta">about {shortDate(r.aboutOn, today)}</span>
                          )}
                        </span>
                      )}
                    </td>
                    <td data-label="Left">
                      <span className="used">
                        <Bar value={r.used} of={1} tone={r.state === 'late' || r.state === 'soon' ? 'warn' : ''} />
                        <span className="meta">{leftText(r)}</span>
                      </span>
                    </td>
                    <td data-label="Status" className={r.state === 'ok' ? 'calm' : ''}>
                      <State r={r} />
                    </td>
                    {can && (
                      <td data-label="">
                        <button
                          type="button"
                          className="link"
                          aria-label={`Log ${r.name} done`}
                          onClick={() => setOpen(r)}
                        >
                          Log it done
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <LinkedTasks tasks={c.tasks} link={{ type: 'auto', id: c.id }} name={c.name} title="Other tasks" />
      <Projects c={c} />
      {open === 'add' && (
        <RoutineForm
          c={c}
          onClose={(id) => {
            setOpen(null);
            if (id) void nav(carPath(c.id, 'maintenance', id));
          }}
        />
      )}
      {open && open !== 'add' && <LogForm c={c} routineIds={[open.id]} onClose={() => setOpen(null)} />}
    </>
  );
}

/** The sizes and specs to have ready for a routine. */
function SpecsForm({
  lines,
  r,
  onClose,
}: {
  lines: { id: string; name: string; value: string; card: string }[];
  r: Routine;
  onClose: () => void;
}) {
  const act = useAct(),
    [on, setOn] = useState(r.specs);
  return (
    <FormDialog
      title="Have ready"
      intro={
        lines.length
          ? 'Lines from Sizes and specs. Change one there, and it changes here.'
          : 'Write down sizes and specs first, on their own tab. Then choose the ones this needs.'
      }
      submit="Save"
      onClose={onClose}
      fields={[]}
      more={
        <div className="picks">
          {lines.map((l) => (
            <label key={l.id} className="tick">
              <input
                type="checkbox"
                checked={on.includes(l.id)}
                onChange={(e) => setOn((was) => (e.target.checked ? [...was, l.id] : was.filter((x) => x !== l.id)))}
              />
              <span>
                {l.name}
                <span className="meta">{[l.card, l.value].filter(Boolean).join(' · ')}</span>
              </span>
            </label>
          ))}
        </div>
      }
      onSubmit={() => act('autos.update_routine', { id: r.id, specs: on })}
    />
  );
}
/** The kinds of part a routine takes, and how many of each. */
function NeedsForm({ c, r, onClose }: { c: Car; r: Routine; onClose: () => void }) {
  const act = useAct(),
    [rows, setRows] = useState(() => [
      ...r.needs.map((n) => ({ kind: n.kind, quantity: String(n.quantity), on: true })),
      ...c.kinds
        .filter((k) => !r.needs.some((n) => n.kindId === k.id))
        .map((k) => ({ kind: k.name, quantity: '1', on: false })),
    ]),
    [added, setAdded] = useState('');
  const set = (kind: string, to: Partial<(typeof rows)[number]>) =>
    setRows((all) => all.map((r) => (r.kind === kind ? { ...r, ...to } : r)));
  return (
    <FormDialog
      narrow
      title="Parts it takes"
      intro="The kinds of part it takes, and how many. What fits is under Parts."
      submit="Save"
      onClose={onClose}
      fields={[]}
      more={
        <div className="rows">
          {rows.map((r) => (
            <div className="row between" key={r.kind}>
              <label className="tick">
                <input type="checkbox" checked={r.on} onChange={(e) => set(r.kind, { on: e.target.checked })} />
                {r.kind}
              </label>
              {r.on && (
                <input
                  className="input n"
                  type="number"
                  min={1}
                  max={1000}
                  required
                  aria-label={`How many: ${r.kind}`}
                  value={r.quantity}
                  onChange={(e) => set(r.kind, { quantity: e.target.value })}
                />
              )}
            </div>
          ))}
          <label className="field">
            <span className="label">Another kind</span>
            <input
              className="input"
              placeholder="Drain plug washer"
              maxLength={120}
              value={added}
              onChange={(e) => setAdded(e.target.value)}
            />
          </label>
        </div>
      }
      onSubmit={() =>
        act('autos.update_routine', {
          id: r.id,
          parts: [
            ...rows.filter((r) => r.on).map((r) => ({ kind: r.kind, quantity: Number(r.quantity) })),
            ...(added.trim() ? [{ kind: added.trim(), quantity: 1 }] : []),
          ],
        })
      }
    />
  );
}
/** Videos and pages about a routine. They open where they are: nothing of theirs is loaded here. */
const LinkFact = ({ l, end }: { l: Routine['links'][number]; end?: ReactNode }) => (
  <Fact icon={isVideo(l.url) ? CirclePlay : Link2} meta={l.title && siteOf(l.url)} end={end}>
    <a href={l.url} target="_blank" rel="noreferrer">
      {l.title || (isVideo(l.url) ? 'Video' : siteOf(l.url))}
    </a>
  </Fact>
);
function RoutineLinks({ r, can }: { r: Routine; can: boolean }) {
  const act = useAct(),
    go = useDo(),
    [open, setOpen] = useState<number | 'new' | null>(null),
    all = r.links.map(({ title, url }) => ({ title, url })),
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
      {r.links.length ? (
        <div>
          {r.links.map((l, n) => (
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
                        void go(
                          'autos.update_routine',
                          { id: r.id, links: all.filter((_, x) => x !== n) },
                          'Link removed',
                        )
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
            { name: 'title', label: 'What it is', max: 200, placeholder: 'Oil change, start to finish' },
          ]}
          onSubmit={(v) => {
            const link = { title: String(v['title']).trim(), url: withScheme(String(v['url'])) };
            return act('autos.update_routine', {
              id: r.id,
              links: at ? all.map((l, n) => (n === open ? link : l)) : [...all, link],
            });
          }}
        />
      )}
    </section>
  );
}
export function RoutinePage({ c, r, can }: { c: Car; r: Routine; can: boolean }) {
  const { today } = useMe(),
    go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'edit' | 'log' | 'delete' | 'specs' | 'parts' | null>(null),
    lines = c.specs.flatMap((s) => s.lines.map((l) => ({ ...l, card: s.name }))),
    ready = lines.filter((l) => r.specs.includes(l.id)),
    steps = stepsOf(r),
    times = c.history.filter((h) => h.routines.some((x) => x.id === r.id)),
    due = [r.dueMiles !== null && mi(r.dueMiles), r.dueOn && shortDate(r.dueOn, today)].filter(Boolean).join(' or ');
  return (
    <>
      <Link className="link to-all" to={carPath(c.id)}>
        All routine maintenance
      </Link>
      <SectionHead
        title={r.name}
        sub={[rhythm(r), due && `due at ${due}`, leftText(r), r.assigneeName].filter(Boolean).join(' · ')}
      >
        {can && (
          <span className="row wrap">
            {r.state !== 'done' && (
              <Link className="btn" to={`/tasks/${r.taskId}`}>
                <SquareCheck aria-hidden />
                Its task
              </Link>
            )}
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
            <button type="button" className="btn primary" onClick={() => setOpen('log')}>
              <Check aria-hidden />
              Log it done
            </button>
          </span>
        )}
      </SectionHead>
      <section className="card pad stack sm">
        <div className="row between wrap">
          <h2>Have ready</h2>
          {can && (
            <button type="button" className="link" onClick={() => setOpen('specs')}>
              Choose
            </button>
          )}
        </div>
        {ready.length ? (
          <Ready lines={ready} />
        ) : (
          <p className="muted">Choose the sizes and specs this needs, to see them here.</p>
        )}
      </section>
      <div className="split even-ish">
        <div className="stack">
          <section className="card pad stack sm">
            <h2>How to do it</h2>
            {steps.length ? <Steps steps={steps} /> : <p className="muted">No steps written down yet.</p>}
            {r.notes && <p className="pre">{r.notes}</p>}
          </section>
          <RoutineLinks r={r} can={can} />
        </div>
        <div className="stack">
          <section className="card pad stack sm">
            <div className="row between wrap">
              <h2>Parts it takes</h2>
              {can && (
                <button type="button" className="link" onClick={() => setOpen('parts')}>
                  Choose
                </button>
              )}
            </div>
            {r.needs.map((n) => {
              const fits = c.kinds.find((k) => k.id === n.kindId)?.parts ?? [],
                // The usual one comes first, unless only another is on the shelf.
                p = fits.find((x) => x.onHand) ?? fits[0];
              return (
                <div className="need-part" key={n.kindId}>
                  <div className="row between">
                    <span>
                      <span className="strong">{n.quantity > 1 ? `${n.kind}, ${n.quantity}` : n.kind}</span>
                      <span className="meta">{p ? partName(p) : 'None added yet'}</span>
                    </span>
                    <Shelf n={n.onHand} need={n.quantity} />
                  </div>
                  {p && n.onHand < n.quantity && <StoreLinks stores={p.stores} />}
                  {(fits.length !== 1 || can) && (
                    <Link className="link small" to={carPath(c.id, 'parts')}>
                      {fits.length > 1 ? `${plural(fits.length - 1, 'other fits', 'others fit')}` : 'Open Parts'}
                    </Link>
                  )}
                </div>
              );
            })}
            {!r.needs.length && <p className="muted">Choose what it takes, to see what is on the shelf.</p>}
          </section>
          <section className="card pad stack sm">
            <h2>Last times</h2>
            {times.length ? (
              <div>
                {times.slice(0, 6).map((h) => (
                  <Fact key={h.id} meta={h.parts.map((p) => p.name).join(', ') || byWhom(h)} end={fullDate(h.doneOn)}>
                    <Link to={carPath(c.id, 'history', h.id)}>{about(h)}</Link>
                  </Fact>
                ))}
              </div>
            ) : (
              <p className="muted">
                {r.onceMiles === null
                  ? `Not logged yet. It counts from ${mi(r.sinceMiles)} on ${fullDate(r.sinceOn)}.`
                  : 'Not done yet.'}
              </p>
            )}
          </section>
          <ItemFiles
            kinds="item"
            title="Documents"
            of={{ type: 'routine', id: r.id }}
            folder={c.folder}
            root="Autos"
            hint="Drop the manual’s pages, diagrams or photos for this"
          />
          {can && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete routine maintenance
            </button>
          )}
        </div>
      </div>
      {open === 'edit' && <RoutineForm c={c} routine={r} onClose={() => setOpen(null)} />}
      {open === 'log' && <LogForm c={c} routineIds={[r.id]} onClose={() => setOpen(null)} />}
      {open === 'parts' && <NeedsForm c={c} r={r} onClose={() => setOpen(null)} />}
      {open === 'specs' && <SpecsForm lines={lines} r={r} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          title="Delete this routine maintenance"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await nav(carPath(c.id));
            await go('autos.delete_routine', { id: r.id }, 'Routine maintenance deleted');
          }}
        >
          Its steps and links go with it, and its task. What was done stays in the history, and its documents in the
          car’s folder.
        </Confirm>
      )}
    </>
  );
}

// ── Work that was done ───────────────────────────────────────────────────────────────
const byWhom = (h: Work): string => (h.atShop ? h.shop || 'A shop' : (h.memberName ?? 'Us'));
const whatOf = (h: Work): string => [...h.routines.map((x) => x.name), h.other].filter(Boolean).join(', ');
const SHOP = 'shop',
  NOBODY = 'nobody';
/**
 * Log what was done, by someone here or by a shop, with its receipts. With `work`, correct what was logged, or, when a
 * task was just `ticked`, fill it in.
 */
function LogForm({
  c,
  routineIds = [],
  work: given,
  ticked = false,
  onClose,
}: {
  c: Car;
  routineIds?: string[];
  work?: Work;
  ticked?: boolean;
  onClose: () => void;
}) {
  const act = useAct(),
    me = useMe(),
    people = usePeople(),
    // As it was opened, whatever is loaded meanwhile. One since deleted is in the history by its name alone.
    [work] = useState(
      () =>
        given && {
          ...given,
          routineIds: given.routines.flatMap((x) => (x.id ? [x.id] : [])),
          parts: given.parts.flatMap((p) => (p.id ? [{ partId: p.id, quantity: p.quantity }] : [])),
        },
    ),
    [routines, setRoutines] = useState<string[]>(work?.routineIds ?? routineIds),
    [files, setFiles] = useState<File[]>([]),
    [kind, setKind] = useState('receipt'),
    all = c.kinds.flatMap((k) => k.parts.map((p) => ({ ...p, kind: k.name, kindId: k.id })));
  /** What is usually used for these, and is on the shelf. */
  const usual = (of: string[]) =>
    c.routines
      .filter((r) => of.includes(r.id))
      .flatMap((r) =>
        r.needs.flatMap((n) => {
          // The usual one is first of its kind.
          const p = all.find((x) => x.kindId === n.kindId && x.onHand > 0);
          return p ? [{ partId: p.id, quantity: String(n.quantity), ofRoutine: true }] : [];
        }),
      );
  const [used, setUsed] = useState<{ partId: string; quantity: string; ofRoutine?: boolean }[]>(() =>
    ticked || !work
      ? usual(work?.routineIds ?? routineIds)
      : work.parts.map((p) => ({ ...p, quantity: String(p.quantity) })),
  );
  const tick = (id: string, on: boolean) => {
    const now = on ? [...routines, id] : routines.filter((x) => x !== id),
      its = usual(now);
    setRoutines(now);
    // What a routine takes comes and goes with it, unless another takes it too. What was chosen by hand stays.
    setUsed((was) =>
      on
        ? [...was, ...usual([id]).filter((p) => !was.some((x) => x.partId === p.partId))]
        : was.filter((p) => !p.ofRoutine || its.some((x) => x.partId === p.partId)),
    );
  };
  const who = work ? (work.atShop ? SHOP : (work.memberId ?? NOBODY)) : me.member.id,
    shop = (v: Values) => v['by'] === SHOP,
    canFile = me.access.documents === 'all' || me.access.documents === 'own';
  return (
    <FormDialog
      title={ticked ? 'What was done' : work ? 'Correct what was done' : `Log work on the ${c.name}`}
      intro={ticked && 'It is in the car’s history. Fill in what you know, or close this.'}
      submit={work ? 'Save' : 'Log it'}
      onClose={onClose}
      initial={{
        // A guess is only shown: saved, it would be a reading that the real one may be refused by.
        miles: c.mileage?.estimated ? undefined : c.mileage?.miles,
        doneOn: me.today,
        ...work,
        ...(work?.milesGuessed ? { miles: undefined } : {}),
        by: who,
        shop: work?.contactId ?? (work?.shop ? NEW + work.shop : ''),
      }}
      fields={[
        {
          name: 'miles',
          label: 'Mileage',
          type: 'number',
          required: !work?.milesGuessed,
          half: true,
          placeholder: work?.milesGuessed ? about(work) : c.mileage ? milesOf(c.mileage) : '',
        },
        { name: 'doneOn', label: 'Date', type: 'date', required: true, half: true },
        {
          name: 'by',
          label: 'Who did it',
          type: 'select',
          half: true,
          options: [
            ...people.map((p) => [p.id, p.name] as const),
            // They may have left the household since.
            ...(work?.memberId && !people.some((p) => p.id === work.memberId)
              ? [[work.memberId, work.memberName ?? 'Someone who left'] as const]
              : []),
            ...(who === NOBODY ? [[NOBODY, 'Not said'] as const] : []),
            [SHOP, 'A shop'],
          ],
        },
        { name: 'costCents', label: 'Cost in dollars', type: 'money', half: true },
        {
          name: 'shop',
          label: 'Shop',
          type: 'pick',
          max: 120,
          when: shop,
          help: 'From Contacts, or type a new name.',
          pick: {
            find: me.access.shared_contacts === 'none' ? undefined : findContacts({ view: 'shared' }),
            add: true,
            none: 'Not said',
            current: work?.shop,
          },
        },
        { name: 'other', label: 'Anything else that was done', max: 500 },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      more={
        <>
          {c.routines.length > 0 && (
            <fieldset className="rows">
              <legend>What was done</legend>
              <div className="picks">
                {c.routines.map((r) => (
                  <label key={r.id} className="tick">
                    <input
                      type="checkbox"
                      checked={routines.includes(r.id)}
                      onChange={(e) => tick(r.id, e.target.checked)}
                    />
                    {r.name}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {all.length > 0 && (
            <fieldset className="rows">
              <legend>Parts used, taken off the shelf</legend>
              {used.map((u, n) => {
                const p = all.find((x) => x.id === u.partId);
                return (
                  <div className="row" key={u.partId}>
                    <span className="grow">
                      {p ? partName(p) : 'A part'}
                      <span className="meta">{p && `${p.kind} · ${p.onHand} on the shelf`}</span>
                    </span>
                    <input
                      className="input n"
                      type="number"
                      min={1}
                      max={1000}
                      required
                      aria-label={`How many: ${p ? partName(p) : 'part'}`}
                      value={u.quantity}
                      onChange={(e) =>
                        setUsed((was) => was.map((x, i) => (i === n ? { ...x, quantity: e.target.value } : x)))
                      }
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Not used: ${p ? partName(p) : 'part'}`}
                      onClick={() => setUsed((was) => was.filter((_, i) => i !== n))}
                    >
                      <X aria-hidden />
                    </button>
                  </div>
                );
              })}
              {used.length < all.length && (
                <Choose
                  label="Add a part that was used"
                  value=""
                  options={[
                    ['', 'Add a part…'],
                    ...all
                      .filter((p) => !used.some((u) => u.partId === p.id))
                      .map((p) => [p.id, `${p.kind}: ${partName(p)} (${p.onHand})`] as const),
                  ]}
                  onChange={(partId) => {
                    if (partId) setUsed((was) => [...was, { partId, quantity: '1' }]);
                  }}
                />
              )}
            </fieldset>
          )}
          {(!work || ticked) && canFile && (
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
              <p className="help">Kept in Documents, in the car’s own folder.</p>
            </fieldset>
          )}
        </>
      }
      onSubmit={async ({ by, shop: at, ...v }) => {
        const typed = String(at ?? ''),
          input = {
            ...v,
            routineIds: routines,
            parts: used.map((u) => ({ partId: u.partId, quantity: Number(u.quantity) })),
            atShop: by === SHOP,
            shop: by === SHOP && typed.startsWith(NEW) ? typed.slice(NEW.length) : '',
            contactId: by === SHOP && typed && !typed.startsWith(NEW) ? typed : null,
            memberId: by === SHOP || by === NOBODY ? null : by,
          };
        /** It is written down: a file that can't be added is said so, and can be added on its page. */
        const attach = async (id: string) => {
          if (!files.length) return;
          await uploadAll(files, { kind, for: { type: 'auto_service', id } });
          await refresh();
        };
        if (work) {
          const { miles, ...rest } = changed(work, input) as Record<string, unknown>;
          await (files.length ? call : act)('autos.update_work', {
            id: work.id,
            ...rest,
            ...(typeof miles === 'number' ? { miles } : {}),
          });
          await attach(work.id);
          return;
        }
        const log = { autoId: c.id, ...input } as unknown as ActionInput<'autos.log_work'>,
          { id, next } = await (files.length ? call('autos.log_work', log) : act('autos.log_work', log));
        const again = next.find((n) => n.dueMiles !== null || n.dueOn);
        await attach(id);
        toast(
          again
            ? `Logged. ${again.name} is next due ${[again.dueMiles !== null && `at ${mi(again.dueMiles)}`, again.dueOn && `on ${fullDate(again.dueOn)}`].filter(Boolean).join(' or ')}`
            : 'Logged',
        );
      }}
    />
  );
}
/** Over another page, once a car's routine maintenance is ticked there: what was done, to fill in. */
export function LogAfter({ autoId, serviceId, onClose }: { autoId: string; serviceId: string; onClose: () => void }) {
  const { data: c } = useAction('autos.get', { id: autoId }),
    work = c?.history.find((h) => h.id === serviceId);
  return c && work ? <LogForm c={c} work={work} ticked onClose={onClose} /> : null;
}
/** On a routine's task: how to do it and what it takes, from the car's page. */
export function TaskRoutine({ autoId, id }: { autoId: string; id: string }) {
  const { data: c } = useAction('autos.get', { id: autoId }),
    r = c?.routines.find((x) => x.id === id);
  if (!c || !r) return null;
  const ready = c.specs.flatMap((s) => s.lines.filter((l) => r.specs.includes(l.id))),
    steps = stepsOf(r);
  return (
    <>
      {ready.length > 0 && <Ready lines={ready} />}
      {(steps.length > 0 || r.links.length > 0) && (
        <div className="stack sm">
          <h4>How to do it</h4>
          {steps.length > 0 && <Steps steps={steps} />}
          {r.links.map((l) => (
            <LinkFact key={l.id} l={l} />
          ))}
        </div>
      )}
      {r.needs.length > 0 && (
        <div className="stack sm">
          <h4>Parts it takes</h4>
          {r.needs.map((n) => (
            <div className="row between" key={n.kindId}>
              <span>{n.quantity > 1 ? `${n.kind}, ${n.quantity}` : n.kind}</span>
              <Shelf n={n.onHand} need={n.quantity} />
            </div>
          ))}
        </div>
      )}
    </>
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
const stepsOf = (r: Routine): string[] =>
  r.steps
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
const Steps = ({ steps }: { steps: string[] }) => (
  <ol className="steps roomy">
    {steps.map((s, n) => (
      // oxlint-disable-next-line react/no-array-index-key -- two steps can say the same
      <li key={n}>{s}</li>
    ))}
  </ol>
);
/** Big repairs, each a project of its own. */
function Projects({ c }: { c: Car }) {
  const { access } = useMe(),
    act = useAct(),
    go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'link' | 'start' | null>(null),
    to = { type: 'auto' as const, id: c.id };
  if (access.projects === 'none') return null;
  return (
    <section className="card pad stack sm">
      <div className="row between wrap">
        <div>
          <h2>Projects</h2>
          <p className="meta">For big repairs, with their own tasks and budget.</p>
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
      {c.projects.length > 0 && (
        <div>
          {c.projects.map((p) => (
            <Fact
              key={p.id}
              icon={Layers}
              meta={STATUS[p.status as keyof typeof STATUS]}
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
          title={`Start a project for the ${c.name}`}
          submit="Add project"
          onClose={() => setOpen(null)}
          fields={[{ name: 'name', label: 'Name', required: true, max: 100, placeholder: 'Replace the head gasket' }]}
          onSubmit={async (v) => {
            const { id } = await act('projects.create', { name: String(v['name']), links: [to] });
            await nav(`/projects/${id}`);
          }}
        />
      )}
    </section>
  );
}
export function History({ c, can }: { c: Car; can: boolean }) {
  const { today } = useMe(),
    [adding, setAdding] = useState(false),
    sum = (of: Work[]) => of.reduce((n, h) => n + (h.costCents ?? 0), 0),
    year = c.history.filter((h) => h.doneOn.slice(0, 4) === today.slice(0, 4));
  return (
    <>
      <SectionHead
        title="History"
        sub={
          c.history.length
            ? `${plural(c.history.length, 'time')} · ${money(sum(year))} this year · ${money(sum(c.history))} in all`
            : 'What was done, when, and by whom'
        }
      >
        {can && (
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Log work
          </button>
        )}
      </SectionHead>
      {c.history.length === 0 ? (
        <div className="card">
          <Empty icon={Wrench} title="Nothing logged yet">
            Log what you or a shop did, with its receipts. Work from before counts too.
          </Empty>
        </div>
      ) : (
        <div className="card clip">
          <div className="table-wrap">
            <table className="adapt autos">
              <thead>
                <tr>
                  <th>What was done</th>
                  <th>Mileage</th>
                  <th>Date</th>
                  <th>By</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {c.history.map((h) => (
                  <tr key={h.id} className="go">
                    <td data-label="" className="lead">
                      <Link className="title" to={carPath(c.id, 'history', h.id)}>
                        {whatOf(h)}
                      </Link>
                      <span className="meta">
                        {[h.parts.map((p) => p.name).join(', '), h.files && plural(h.files, 'document')]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </td>
                    <td data-label="Mileage">{about(h)}</td>
                    <td data-label="Date">{fullDate(h.doneOn)}</td>
                    <td data-label="By">{byWhom(h)}</td>
                    <td data-label="Cost" className="num">
                      {h.costCents === null ? <span className="muted">None</span> : money(h.costCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {adding && <LogForm c={c} onClose={() => setAdding(false)} />}
    </>
  );
}
export function WorkPage({ c, h, can }: { c: Car; h: Work; can: boolean }) {
  const go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'edit' | 'delete' | null>(null);
  return (
    <>
      <Link className="link to-all" to={carPath(c.id, 'history')}>
        All history
      </Link>
      <SectionHead title={whatOf(h)} sub={`${fullDate(h.doneOn)} · ${about(h)}`}>
        {can && (
          <button type="button" className="btn" onClick={() => setOpen('edit')}>
            <Pencil aria-hidden />
            Edit
          </button>
        )}
      </SectionHead>
      <div className="split even-ish">
        <section className="card pad stack">
          <dl className="facts-grid">
            <div>
              <dt>Done by</dt>
              <dd>
                {h.contactId ? (
                  <Link className="inline-link" to={`/contacts/${h.contactId}`}>
                    {h.shop}
                  </Link>
                ) : (
                  byWhom(h)
                )}
              </dd>
            </div>
            <div>
              <dt>Cost</dt>
              <dd>{money(h.costCents)}</dd>
            </div>
          </dl>
          {h.routines.length > 0 && (
            <div>
              <h3>Routine maintenance</h3>
              {h.routines.map((x, n) => (
                <Fact key={x.id ?? n} icon={Wrench}>
                  {c.routines.some((r) => r.id === x.id) ? (
                    <Link to={carPath(c.id, 'maintenance', x.id!)}>{x.name}</Link>
                  ) : (
                    x.name
                  )}
                </Fact>
              ))}
            </div>
          )}
          {h.parts.length > 0 && (
            <div>
              <h3>Parts used</h3>
              {h.parts.map((p) => (
                <Fact key={p.id ?? p.name} end={p.quantity > 1 ? `${p.quantity} of them` : ''}>
                  {p.name}
                </Fact>
              ))}
            </div>
          )}
          {h.notes && <p className="pre">{h.notes}</p>}
        </section>
        <div className="stack">
          <ItemFiles
            kinds="item"
            title="Receipts and documents"
            of={{ type: 'auto_service', id: h.id }}
            folder={c.folder}
            root="Autos"
            hint="Drop the receipt, invoice or inspection report"
          />
          {can && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete from the history
            </button>
          )}
        </div>
      </div>
      {open === 'edit' && <LogForm c={c} work={h} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          title="Delete this from the history"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await nav(carPath(c.id, 'history'));
            await go('autos.delete_work', { id: h.id }, 'Deleted');
          }}
        >
          Its routine maintenance counts from the time before, and is on your list again. Its parts go back on the
          shelf. Its documents stay in the car’s folder.
        </Confirm>
      )}
    </>
  );
}

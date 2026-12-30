import type { ActionInput } from '@lp/server/api';
import { mi } from '@lp/shared';
import {
  Check,
  CirclePlay,
  Clock,
  FileText,
  Link2,
  Paperclip,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ItemFiles, kindOptions, uploadAll } from '../files.tsx';
import { call, refresh, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import {
  byDate,
  carPath,
  isVideo,
  leftText,
  milesOf,
  partName,
  rhythm,
  siteOf,
  toUrl,
  type Car,
  type Job,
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
import { LinkedTasks } from './tasks.tsx';

export const State = ({ j }: { j: Pick<Job, 'state'> }) =>
  j.state === 'late' ? (
    <Badge tint="rose" icon={TriangleAlert}>
      Overdue
    </Badge>
  ) : j.state === 'soon' ? (
    <Badge tint="amber" icon={Clock}>
      Due soon
    </Badge>
  ) : (
    <Badge tint="green" icon={Check}>
      {j.state === 'done' ? 'Done' : 'On track'}
    </Badge>
  );

/** A job's name and when it comes due. The rest of it is on its page. */
export function JobForm({ c, job: given, onClose }: { c: Car; job?: Job; onClose: (id?: string) => void }) {
  const act = useAct(),
    { today } = useMe(),
    // As it was opened, whatever is loaded meanwhile.
    [job] = useState(given),
    again = (v: Values) => v['how'] === 'again';
  const fields: FieldSpec[] = [
    { name: 'name', label: 'Job', required: true, max: 120, placeholder: 'Change the oil and filter' },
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
    {
      name: 'everyMonths',
      label: 'Or every how many months',
      type: 'number',
      half: true,
      when: again,
      help: 'Fill in one or both. Whichever comes first counts.',
    },
    { name: 'onceMiles', label: 'At this mileage', type: 'number', required: true, when: (v) => !again(v) },
    // What was logged counts once there is any.
    ...(job?.last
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
    { name: 'steps', label: 'How to do it, a step on each line', type: 'textarea' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  return (
    <FormDialog
      title={job ? 'Edit job' : 'Add a job'}
      submit={job ? 'Save' : 'Add job'}
      onClose={() => onClose()}
      fields={fields}
      initial={{
        sinceMiles: c.mileage?.miles,
        sinceOn: today,
        ...job,
        // One that didn't count by miles until now starts from here.
        ...(job && !job.everyMiles && !job.sinceMiles ? { sinceMiles: c.mileage?.miles } : {}),
        how: job?.onceMiles ? 'once' : 'again',
      }}
      onSubmit={async ({ how, sinceMiles, sinceOn, ...v }) => {
        const input = {
          ...v,
          ...(how === 'once' ? { everyMiles: null, everyMonths: null } : { onceMiles: null }),
          ...(typeof sinceMiles === 'number' ? { sinceMiles } : {}),
          ...(sinceOn ? { sinceOn } : {}),
        };
        if (job) await act('autos.update_job', { id: job.id, ...changed(job, input) });
        else onClose((await act('autos.create_job', { autoId: c.id, ...input } as ActionInput<'autos.create_job'>)).id);
      }}
    />
  );
}
export function Maintenance({ c, can, onGear }: { c: Car; can: boolean; onGear: () => void }) {
  const { today } = useMe(),
    nav = useNavigate(),
    [open, setOpen] = useState<'add' | Job | null>(null);
  return (
    <>
      <SectionHead
        title="Maintenance"
        sub="By miles or by date, whichever comes first"
        {...(can ? { gear: <GearButton label="Mileage and reminders" onClick={onGear} /> } : {})}
      >
        <span className="grow" />
        {can && (
          <button type="button" className="btn" onClick={() => setOpen('add')}>
            <Plus aria-hidden />
            Add a job
          </button>
        )}
      </SectionHead>
      {c.jobs.length === 0 ? (
        <div className="card">
          <Empty icon={Wrench} title="No maintenance yet">
            Add a job, such as changing the oil every 5,000 miles or the coolant once at 100,000.
          </Empty>
        </div>
      ) : (
        <div className="card clip">
          <div className="table-wrap">
            <table className="adapt autos jobs">
              <thead>
                <tr>
                  <th>Job</th>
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
                {c.jobs.map((j) => (
                  <tr key={j.id} className="go">
                    <td data-label="" className="lead">
                      <Link className="title" to={carPath(c.id, 'maintenance', j.id)}>
                        {j.name}
                      </Link>
                      <span className="meta">{rhythm(j)}</span>
                      {j.links.length + j.files > 0 && (
                        <span className="meta has">
                          <Paperclip aria-hidden />
                          {[j.links.length && plural(j.links.length, 'link'), j.files && plural(j.files, 'document')]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </td>
                    <td data-label="Last done">
                      {j.last ? (
                        <span>
                          {mi(j.last.miles)}
                          <span className="meta">{fullDate(j.last.doneOn)}</span>
                        </span>
                      ) : (
                        <span className="muted">Not logged yet</span>
                      )}
                    </td>
                    <td data-label="Next due">
                      {j.state === 'done' ? (
                        <span className="muted">Not again</span>
                      ) : (
                        <span>
                          {j.dueMiles === null || byDate(j) ? fullDate(j.dueOn) : mi(j.dueMiles)}
                          {j.dueMiles !== null && !byDate(j) && j.aboutOn && j.state !== 'late' && (
                            <span className="meta">about {shortDate(j.aboutOn, today)}</span>
                          )}
                        </span>
                      )}
                    </td>
                    <td data-label="Left">
                      <span className="used">
                        <Bar value={j.used} of={1} tone={j.state === 'late' || j.state === 'soon' ? 'warn' : ''} />
                        <span className="meta">{leftText(j)}</span>
                      </span>
                    </td>
                    <td data-label="Status" className={j.state === 'ok' ? 'calm' : ''}>
                      <State j={j} />
                    </td>
                    {can && (
                      <td data-label="">
                        <button
                          type="button"
                          className="link"
                          aria-label={`Log ${j.name} done`}
                          onClick={() => setOpen(j)}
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
      <LinkedTasks
        tasks={c.tasks}
        link={{ type: 'auto', id: c.id }}
        name={c.name}
        sub="One is added when a job comes due. Ticking it asks what was done, and logs it."
      />
      {open === 'add' && (
        <JobForm
          c={c}
          onClose={(id) => {
            setOpen(null);
            if (id) void nav(carPath(c.id, 'maintenance', id));
          }}
        />
      )}
      {open && open !== 'add' && <LogForm c={c} jobIds={[open.id]} onClose={() => setOpen(null)} />}
    </>
  );
}

/** The sizes and specs to have ready for a job. */
function SpecsForm({
  lines,
  j,
  onClose,
}: {
  lines: { id: string; name: string; value: string; card: string }[];
  j: Job;
  onClose: () => void;
}) {
  const act = useAct(),
    [on, setOn] = useState(j.specs);
  return (
    <FormDialog
      title="Have ready"
      intro={
        lines.length
          ? 'Lines from Sizes and specs. Change one there, and it changes here.'
          : 'Write down sizes and specs first, on their own tab. Then choose the ones this job needs.'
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
      onSubmit={() => act('autos.update_job', { id: j.id, specs: on })}
    />
  );
}
/** The kinds of part a job takes, and how many of each. */
function NeedsForm({ c, j, onClose }: { c: Car; j: Job; onClose: () => void }) {
  const act = useAct(),
    [rows, setRows] = useState(() => [
      ...j.needs.map((n) => ({ kind: n.kind, quantity: String(n.quantity), on: true })),
      ...c.kinds
        .filter((k) => !j.needs.some((n) => n.kindId === k.id))
        .map((k) => ({ kind: k.name, quantity: '1', on: false })),
    ]),
    [added, setAdded] = useState('');
  const set = (kind: string, to: Partial<(typeof rows)[number]>) =>
    setRows((all) => all.map((r) => (r.kind === kind ? { ...r, ...to } : r)));
  return (
    <FormDialog
      narrow
      title="Parts for this job"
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
        act('autos.update_job', {
          id: j.id,
          parts: [
            ...rows.filter((r) => r.on).map((r) => ({ kind: r.kind, quantity: Number(r.quantity) })),
            ...(added.trim() ? [{ kind: added.trim(), quantity: 1 }] : []),
          ],
        })
      }
    />
  );
}
/** Videos and pages about a job. They open where they are: nothing of theirs is loaded here. */
function JobLinks({ j, can }: { j: Job; can: boolean }) {
  const act = useAct(),
    go = useDo(),
    [open, setOpen] = useState<number | 'new' | null>(null),
    all = j.links.map(({ title, url }) => ({ title, url })),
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
      {j.links.length ? (
        <div>
          {j.links.map((l, n) => (
            <Fact
              key={l.id}
              icon={isVideo(l.url) ? CirclePlay : Link2}
              meta={l.title && siteOf(l.url)}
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
                        void go('autos.update_job', { id: j.id, links: all.filter((_, x) => x !== n) }, 'Link removed')
                      }
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                )
              }
            >
              <a href={l.url} target="_blank" rel="noreferrer">
                {l.title || (isVideo(l.url) ? 'Video' : siteOf(l.url))}
              </a>
            </Fact>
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
            const link = { title: String(v['title']).trim(), url: toUrl(String(v['url'])) };
            return act('autos.update_job', {
              id: j.id,
              links: at ? all.map((l, n) => (n === open ? link : l)) : [...all, link],
            });
          }}
        />
      )}
    </section>
  );
}
export function JobPage({ c, j, can }: { c: Car; j: Job; can: boolean }) {
  const { today } = useMe(),
    go = useDo(),
    nav = useNavigate(),
    [open, setOpen] = useState<'edit' | 'log' | 'delete' | 'specs' | 'parts' | null>(null),
    lines = c.specs.flatMap((s) => s.lines.map((l) => ({ ...l, card: s.name }))),
    ready = lines.filter((l) => j.specs.includes(l.id)),
    steps = j.steps
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean),
    times = c.history.filter((h) => h.jobs.some((x) => x.id === j.id)),
    due = [j.dueMiles !== null && mi(j.dueMiles), j.dueOn && shortDate(j.dueOn, today)].filter(Boolean).join(' or ');
  return (
    <>
      <Link className="link to-all" to={carPath(c.id)}>
        All maintenance
      </Link>
      <SectionHead title={j.name} sub={[rhythm(j), due && `due at ${due}`, leftText(j)].filter(Boolean).join(' · ')}>
        {can && (
          <span className="row wrap">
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
          <dl className="facts-grid tight need">
            {ready.map((l) => (
              <div key={l.id}>
                <dt>{l.name}</dt>
                <dd>{l.value || 'Not added'}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="muted">Choose the sizes and specs this job needs, to see them here.</p>
        )}
      </section>
      <div className="split even-ish">
        <div className="stack">
          <section className="card pad stack sm">
            <h2>How to do it</h2>
            {steps.length ? (
              <ol className="steps roomy">
                {steps.map((s, n) => (
                  // oxlint-disable-next-line react/no-array-index-key -- two steps can say the same
                  <li key={n}>{s}</li>
                ))}
              </ol>
            ) : (
              <p className="muted">No steps written down yet.</p>
            )}
            {j.notes && <p className="pre">{j.notes}</p>}
          </section>
          <JobLinks j={j} can={can} />
        </div>
        <div className="stack">
          <section className="card pad stack sm">
            <div className="row between wrap">
              <h2>Parts for this job</h2>
              {can && (
                <button type="button" className="link" onClick={() => setOpen('parts')}>
                  Choose
                </button>
              )}
            </div>
            {j.needs.map((n) => {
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
            {!j.needs.length && <p className="muted">Choose what it takes, to see what is on the shelf.</p>}
          </section>
          <section className="card pad stack sm">
            <h2>Last times</h2>
            {times.length ? (
              <div>
                {times.slice(0, 6).map((h) => (
                  <Fact key={h.id} meta={h.parts.map((p) => p.name).join(', ') || byWhom(h)} end={fullDate(h.doneOn)}>
                    <Link to={carPath(c.id, 'history', h.id)}>{mi(h.miles)}</Link>
                  </Fact>
                ))}
              </div>
            ) : (
              <p className="muted">
                {j.onceMiles === null
                  ? `Not logged yet. It counts from ${mi(j.sinceMiles)} on ${fullDate(j.sinceOn)}.`
                  : 'Not done yet.'}
              </p>
            )}
          </section>
          <ItemFiles
            kinds="item"
            title="Documents"
            of={{ type: 'auto_job', id: j.id }}
            folder={c.folder}
            root="Autos"
            hint="Drop the manual’s pages, diagrams or photos for this job"
          />
          {can && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete job
            </button>
          )}
        </div>
      </div>
      {open === 'edit' && <JobForm c={c} job={j} onClose={() => setOpen(null)} />}
      {open === 'log' && <LogForm c={c} jobIds={[j.id]} onClose={() => setOpen(null)} />}
      {open === 'parts' && <NeedsForm c={c} j={j} onClose={() => setOpen(null)} />}
      {open === 'specs' && <SpecsForm lines={lines} j={j} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          title="Delete this job"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await nav(carPath(c.id));
            await go('autos.delete_job', { id: j.id }, 'Job deleted');
          }}
        >
          Its steps and links go with it, and the open task for it. What was done stays in the history, and its
          documents in the car’s folder.
        </Confirm>
      )}
    </>
  );
}

// ── Work that was done ───────────────────────────────────────────────────────────────
export const byWhom = (h: Work): string => (h.atShop ? h.shop || 'A shop' : (h.memberName ?? 'Us'));
const whatOf = (h: Work): string => [...h.jobs.map((x) => x.name), h.other].filter(Boolean).join(', ');
const SHOP = 'shop',
  NOBODY = 'nobody';
/** Log what was done, by someone here or by a shop, with its receipts. With `work`, correct what was logged. */
export function LogForm({
  c,
  jobIds = [],
  work: given,
  onClose,
}: {
  c: Car;
  jobIds?: string[];
  work?: Work;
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
          jobIds: given.jobs.flatMap((x) => (x.id ? [x.id] : [])),
          parts: given.parts.flatMap((p) => (p.id ? [{ partId: p.id, quantity: p.quantity }] : [])),
        },
    ),
    [jobs, setJobs] = useState<string[]>(work?.jobIds ?? jobIds),
    [files, setFiles] = useState<File[]>([]),
    [kind, setKind] = useState('receipt'),
    all = c.kinds.flatMap((k) => k.parts.map((p) => ({ ...p, kind: k.name, kindId: k.id })));
  /** What is usually used for these jobs, and is on the shelf. */
  const usual = (of: string[]) =>
    c.jobs
      .filter((j) => of.includes(j.id))
      .flatMap((j) =>
        j.needs.flatMap((n) => {
          // The usual one is first of its kind.
          const p = all.find((x) => x.kindId === n.kindId && x.onHand > 0);
          return p ? [{ partId: p.id, quantity: String(n.quantity), ofJob: true }] : [];
        }),
      );
  const [used, setUsed] = useState<{ partId: string; quantity: string; ofJob?: boolean }[]>(
    () => work?.parts.map((p) => ({ ...p, quantity: String(p.quantity) })) ?? usual(jobIds),
  );
  const tick = (id: string, on: boolean) => {
    const now = on ? [...jobs, id] : jobs.filter((x) => x !== id),
      its = usual(now);
    setJobs(now);
    // What a job takes comes and goes with it, unless another takes it too. What was chosen by hand stays.
    setUsed((was) =>
      on
        ? [...was, ...usual([id]).filter((p) => !was.some((x) => x.partId === p.partId))]
        : was.filter((p) => !p.ofJob || its.some((x) => x.partId === p.partId)),
    );
  };
  const who = work ? (work.atShop ? SHOP : (work.memberId ?? NOBODY)) : me.member.id,
    shop = (v: Values) => v['by'] === SHOP,
    canFile = me.access.documents === 'all' || me.access.documents === 'own';
  return (
    <FormDialog
      title={work ? 'Correct what was done' : `Log work on the ${c.name}`}
      submit={work ? 'Save' : 'Log it'}
      onClose={onClose}
      initial={{
        // A guess is only shown: saved, it would be a reading that the real one may be refused by.
        miles: c.mileage?.estimated ? undefined : c.mileage?.miles,
        doneOn: me.today,
        ...work,
        by: who,
        shop: work?.contactId ?? (work?.shop ? NEW + work.shop : ''),
      }}
      fields={[
        {
          name: 'miles',
          label: 'Mileage',
          type: 'number',
          required: true,
          half: true,
          placeholder: c.mileage ? milesOf(c.mileage) : '',
        },
        { name: 'doneOn', label: 'Date', type: 'date', required: true, half: true },
        {
          name: 'by',
          label: 'Who did it',
          type: 'select',
          half: true,
          options: [
            ...people.map((p) => [p.id, p.name] as const),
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
          {c.jobs.length > 0 && (
            <fieldset className="rows">
              <legend>What was done</legend>
              <div className="picks">
                {c.jobs.map((j) => (
                  <label key={j.id} className="tick">
                    <input
                      type="checkbox"
                      checked={jobs.includes(j.id)}
                      onChange={(e) => tick(j.id, e.target.checked)}
                    />
                    {j.name}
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
          {!work && canFile && (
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
            jobIds: jobs,
            parts: used.map((u) => ({ partId: u.partId, quantity: Number(u.quantity) })),
            atShop: by === SHOP,
            shop: by === SHOP && typed.startsWith(NEW) ? typed.slice(NEW.length) : '',
            contactId: by === SHOP && typed && !typed.startsWith(NEW) ? typed : null,
            memberId: by === SHOP || by === NOBODY ? null : by,
          };
        if (work) {
          await act('autos.update_work', { id: work.id, ...changed(work, input) });
          return;
        }
        const log = { autoId: c.id, ...input } as unknown as ActionInput<'autos.log_work'>,
          { id, next } = await (files.length ? call('autos.log_work', log) : act('autos.log_work', log));
        const again = next.find((n) => n.dueMiles !== null || n.dueOn);
        // It is logged: a file that can't be added is said so, and can be added on its page.
        if (files.length) {
          await uploadAll(files, { kind, for: { type: 'auto_service', id } });
          await refresh();
        }
        toast(
          again
            ? `Logged. ${again.name} is next due ${[again.dueMiles !== null && `at ${mi(again.dueMiles)}`, again.dueOn && `on ${fullDate(again.dueOn)}`].filter(Boolean).join(' or ')}`
            : 'Logged',
        );
      }}
    />
  );
}
/** The log form over another page, once a task for a job is ticked there. */
export function LogAfter({ autoId, jobId, onClose }: { autoId: string; jobId: string; onClose: () => void }) {
  const { data: c } = useAction('autos.get', { id: autoId });
  return c ? <LogForm c={c} jobIds={[jobId]} onClose={onClose} /> : null;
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
                    <td data-label="Mileage">{mi(h.miles)}</td>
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
      <SectionHead title={whatOf(h)} sub={`${fullDate(h.doneOn)} · ${mi(h.miles)}`}>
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
          {h.jobs.length > 0 && (
            <div>
              <h3>Jobs</h3>
              {h.jobs.map((x) => (
                <Fact key={x.id ?? x.name} icon={Wrench}>
                  {x.id ? <Link to={carPath(c.id, 'maintenance', x.id)}>{x.name}</Link> : x.name}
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
          Its jobs count from the time before, and its parts go back on the shelf. Its documents stay in the car’s
          folder.
        </Confirm>
      )}
    </>
  );
}

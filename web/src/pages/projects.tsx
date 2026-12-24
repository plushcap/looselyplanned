import type { ActionInput } from '@lp/server/api';
import { Layers, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useState, useEffect } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ItemFiles } from '../files.tsx';
import { useAct, useAction, useDo, useMe, useActionPages } from '../lib/api.ts';
import { fullDate, money, plural, shortDate } from '../lib/format.ts';
import {
  Avatars,
  Back,
  Chip,
  Confirm,
  Empty,
  FormDialog,
  Loading,
  PageHead,
  Problem,
  Progress,
  Segmented,
  type FieldSpec,
} from '../ui.tsx';
import { useWide } from '../lib/layout.ts';
import { Bar, CloseLink, Panes } from '../panes.tsx';
import { LinkPicker, LinkedTasks } from './tasks.tsx';

/** Planned against spent, with its lines. Trips use it too. */
export function Budget({
  kind,
  id,
  planned,
  spent,
  lines,
  canEdit,
}: {
  kind: 'projects' | 'trips';
  id: string;
  planned: number | null;
  spent: number;
  lines: { id: string; name: string; amountCents: number }[];
  canEdit: boolean;
}) {
  const go = useDo(),
    act = useAct(),
    [adding, setAdding] = useState(false);
  return (
    <section className="card pad stack">
      <div className="row between">
        <h2>Budget</h2>
        {canEdit && (
          <button type="button" className="link" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            Add spending
          </button>
        )}
      </div>
      <div>
        <span className="figure">{money(spent)}</span>{' '}
        <span className="meta">{planned === null ? 'spent, no budget set' : `of ${money(planned)} planned`}</span>
      </div>
      {planned !== null && planned > 0 && (
        <Progress
          value={spent}
          of={planned}
          label={spent > planned ? `${money(spent - planned)} over` : `${Math.round((spent / planned) * 100)}% spent`}
        />
      )}
      {lines.length > 0 && (
        <dl className="kv">
          {lines.map((l) => (
            <div key={l.id}>
              <dt>{l.name}</dt>
              <dd className="row">
                {money(l.amountCents)}
                {canEdit && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove ${l.name}`}
                    onClick={() => void go(`${kind}.remove_budget_line`, { id: l.id }, 'Removed')}
                  >
                    <X aria-hidden />
                  </button>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {adding && (
        <FormDialog
          narrow
          title="Add spending"
          submit="Add"
          onClose={() => setAdding(false)}
          fields={[
            { name: 'name', label: 'What for', required: true, max: 100 },
            { name: 'amountCents', label: 'Amount in dollars', type: 'money', required: true, placeholder: '49.95' },
          ]}
          onSubmit={(v) => act(`${kind}.add_budget_line`, { id, ...v } as ActionInput<'trips.add_budget_line'>)}
        />
      )}
    </section>
  );
}
export function Notes({ value, save, canEdit }: { value: string; save: (notes: string) => void; canEdit: boolean }) {
  return (
    <section className="card pad stack">
      <h2>Notes</h2>
      {canEdit ? (
        <textarea
          key={value}
          className="input"
          aria-label="Notes"
          defaultValue={value}
          onBlur={(e) => e.target.value !== value && save(e.target.value)}
        />
      ) : (
        <p style={{ whiteSpace: 'pre-wrap' }}>{value || 'None'}</p>
      )}
    </section>
  );
}
function ProjectForm({
  initial,
  onClose,
  id,
}: {
  initial?: Record<string, unknown>;
  id?: string;
  onClose: (id?: string) => void;
}) {
  const act = useAct(),
    me = useMe(),
    categories = useAction('categories.list', {}).data ?? [];
  const fields: FieldSpec[] = [
    { name: 'name', label: 'Name', required: true, max: 100 },
    {
      name: 'categoryId',
      label: 'Category',
      type: 'select',
      options: [['', 'None'], ...categories.map((c) => [c.id, c.name] as const)],
      half: true,
    },
    { name: 'budgetPlannedCents', label: 'Budget in dollars', type: 'money', half: true },
    { name: 'startedOn', label: 'Started', type: 'date', half: true, required: true },
    { name: 'targetDate', label: 'Target date', type: 'date', half: true },
    { name: 'ownerIds', label: 'Who is on it', type: 'people' },
  ];
  return (
    <FormDialog
      title={id ? 'Edit project' : 'New project'}
      submit={id ? 'Save' : 'Add project'}
      onClose={() => onClose()}
      fields={fields}
      initial={initial ?? { startedOn: me.today, ownerIds: [me.member.id] }}
      onSubmit={async (v) => {
        if (id) await act('projects.update', { id, ...v });
        else {
          const r = await act('projects.create', v as ActionInput<'projects.create'>);
          onClose(r.id);
        }
      }}
    />
  );
}
function Project({ id }: { id: string }) {
  const { data: p, error } = useAction('projects.get', { id }),
    me = useMe(),
    go = useDo(),
    nav = useNavigate(),
    can = me.access.projects === 'all',
    [open, setOpen] = useState<'edit' | 'delete' | 'link' | null>(null);
  if (!p)
    return error ? (
      <>
        <Back to="/projects">Projects</Back>
        <Problem error={error} />
      </>
    ) : (
      <Loading />
    );
  const done = p.tasks.filter((t) => t.completedAt).length,
    links = [
      ...p.contacts.map((c) => ({ type: 'contact' as const, ...c })),
      ...p.trips.map((c) => ({ type: 'trip' as const, ...c })),
      ...p.purchases.map((c) => ({ type: 'purchase' as const, ...c })),
    ];
  return (
    <>
      <Back to="/projects">Projects</Back>
      <PageHead
        big
        title={p.name}
        sub={`Started ${fullDate(p.startedOn)} · ${p.targetDate ? `Target ${fullDate(p.targetDate)}` : 'No target date'}${p.status === 'done' ? ' · Done' : ''}`}
      >
        <Avatars people={p.owners} />
        {can && (
          <>
            <button type="button" className="btn" onClick={() => setOpen('edit')}>
              <Pencil aria-hidden />
              Edit
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() =>
                void go(
                  'projects.update',
                  { id, status: p.status === 'done' ? 'active' : 'done' },
                  p.status === 'done' ? 'Project is active again' : 'Project done',
                )
              }
            >
              {p.status === 'done' ? 'Make active' : 'Mark done'}
            </button>
          </>
        )}
        <CloseLink to="/projects" />
      </PageHead>
      <Progress value={done} of={p.tasks.length} label={`${done} of ${plural(p.tasks.length, 'task')}`} />
      <div className="split">
        <div className="stack lg">
          <LinkedTasks tasks={p.tasks} link={{ type: 'project', id }} name={p.name} />
          <Notes value={p.notes} canEdit={can} save={(notes) => void go('projects.update', { id, notes })} />
        </div>
        <div className="stack">
          <Budget
            kind="projects"
            id={id}
            planned={p.budgetPlannedCents}
            spent={p.spentCents}
            lines={p.budgetLines}
            canEdit={can}
          />
          <section className="card pad stack">
            <h2>Linked to</h2>
            {links.length ? (
              <div className="chips">
                {links.map((l) => (
                  <Chip
                    key={l.id}
                    link={l}
                    {...(can
                      ? { onRemove: () => void go('projects.unlink', { id, to: { type: l.type, id: l.id } }) }
                      : {})}
                  />
                ))}
              </div>
            ) : (
              <p className="muted">Nothing yet.</p>
            )}
            {can && (
              <button type="button" className="btn soft" onClick={() => setOpen('link')}>
                Link something
              </button>
            )}
          </section>
          <ItemFiles
            of={{ type: 'project', id }}
            folder={p.folder}
            root="Projects"
            hint="Drop quotes, plans or photos"
          />
          {can && (
            <button type="button" className="link danger" onClick={() => setOpen('delete')}>
              <Trash2 aria-hidden />
              Delete project
            </button>
          )}
        </div>
      </div>
      {open === 'edit' && (
        <ProjectForm id={id} initial={{ ...p, ownerIds: p.owners.map((o) => o.id) }} onClose={() => setOpen(null)} />
      )}
      {open === 'link' && (
        <LinkPicker
          types={['contact', 'trip', 'purchase']}
          onClose={() => setOpen(null)}
          onPick={(to) => go('projects.link', { id, to: to as { type: 'contact'; id: string } })}
        />
      )}
      {open === 'delete' && (
        <Confirm
          files={!!p.folder}
          title="Delete this project"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async (files) => {
            await nav('/projects');
            await go('projects.delete', { id, files }, 'Project deleted');
          }}
        >
          Its tasks stay on your lists.
        </Confirm>
      )}
    </>
  );
}
export default function Projects() {
  const { id } = useParams(),
    me = useMe(),
    nav = useNavigate(),
    wide = useWide(),
    { pages, error, more } = useActionPages('projects.list', { status: 'all' }, (p) => p.length, !id || wide),
    data = pages?.flat(),
    [status, setStatus] = useState<'active' | 'done'>('active'),
    [category, setCategory] = useState(''),
    [adding, setAdding] = useState(false);
  // The counts and categories here are of all of them.
  useEffect(() => {
    more?.();
  }, [more]);
  if (id && wide)
    return (
      <Panes
        label="Projects"
        open={id}
        head={<PageHead title="Projects" second />}
        list={
          data ? (
            (['active', 'done'] as const).map((s) => {
              const of = data.filter((p) => p.status === s);
              return (
                of.length > 0 && (
                  <section key={s}>
                    <div className="line-head">
                      <h2>{s === 'active' ? 'Active' : 'Done'}</h2>
                      <span>{of.length}</span>
                    </div>
                    {of.map((p) => (
                      <Link
                        key={p.id}
                        className="line tall"
                        to={`/projects/${p.id}`}
                        aria-current={p.id === id ? 'true' : undefined}
                      >
                        <span className="grow">
                          <span className="title">{p.name}</span>
                          <Bar value={p.progress.done} of={p.progress.total} />
                        </span>
                        <span className="meta">
                          {p.targetDate && shortDate(p.targetDate, me.today)}
                          <span className="meta">
                            {p.progress.done} of {p.progress.total}
                          </span>
                        </span>
                      </Link>
                    ))}
                  </section>
                )
              );
            })
          ) : error ? (
            <Problem error={error} />
          ) : (
            <Loading />
          )
        }
      >
        <Project key={id} id={id} />
      </Panes>
    );
  if (id) return <Project key={id} id={id} />;
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const count = (s: string) => data.filter((p) => p.status === s).length,
    categories = [...new Map(data.filter((p) => p.categoryId).map((p) => [p.categoryId!, p.categoryName!]))],
    shown = data.filter((p) => p.status === status && (!category || p.categoryId === category));
  return (
    <>
      <PageHead title="Projects" sub={`${count('active')} active · ${count('done')} done`}>
        {me.access.projects === 'all' && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            New project
          </button>
        )}
      </PageHead>
      <div className="row wrap">
        <Segmented
          label="Status"
          value={status}
          onChange={setStatus}
          options={[
            ['active', `Active · ${count('active')}`],
            ['done', `Done · ${count('done')}`],
          ]}
        />
        {categories.length > 0 && (
          <div className="scroll-x" role="group" aria-label="Category">
            <button type="button" className="filter" aria-pressed={!category} onClick={() => setCategory('')}>
              All
            </button>
            {categories.map(([cid, name]) => (
              <button
                type="button"
                key={cid}
                className="filter"
                aria-pressed={category === cid}
                onClick={() => setCategory(cid)}
              >
                {name}
              </button>
            ))}
          </div>
        )}
      </div>
      {shown.length ? (
        <div className="cards">
          {shown.map((p) => (
            <div key={p.id} className="card pad stack">
              <div className="row between top">
                <div>
                  <h2>
                    <Link to={`/projects/${p.id}`}>{p.name}</Link>
                  </h2>
                  <p className="meta">
                    {[p.categoryName, p.targetDate ? `Target ${shortDate(p.targetDate, me.today)}` : 'No target date']
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                <Avatars people={p.owners} />
              </div>
              <Progress
                value={p.progress.done}
                of={p.progress.total}
                label={`${p.progress.done} of ${plural(p.progress.total, 'task')}`}
              />
              {p.links.length > 0 && (
                <div className="chips">
                  {p.links.map((l) => (
                    <Chip key={l.id} link={l} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="card">
          <Empty icon={Layers} title={status === 'done' ? 'No finished projects yet' : 'No projects yet'}>
            A project groups tasks, a budget, people and files.
          </Empty>
        </div>
      )}
      {adding && (
        <ProjectForm
          onClose={(made) => {
            setAdding(false);
            if (made) void nav(`/projects/${made}`);
          }}
        />
      )}
    </>
  );
}

import { Folder, FolderPlus, HeartPulse, Pencil, Trash2, User } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { Dropzone, FileRow, KIND_NAME, kindOptions, type FileKind } from '../files.tsx';
import { useAct, useAction, useMe } from '../lib/api.ts';
import { fileSize, plural } from '../lib/format.ts';
import {
  Confirm,
  Empty,
  FormDialog,
  ItemRow,
  Loading,
  PageHead,
  Problem,
  SearchBox,
  TYPE_ICON,
  usePeople,
  useSettled,
} from '../ui.tsx';

const ROOT_ICON: Record<string, string> = {
  projects: 'project',
  trips: 'trip',
  contacts: 'contact',
  purchases: 'purchase',
  autos: 'auto',
};
export default function Documents() {
  const { id } = useParams(),
    me = useMe(),
    act = useAct(),
    nav = useNavigate(),
    people = usePeople(),
    can = me.access.documents === 'all' || me.access.documents === 'own';
  const [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    [kind, setKind] = useState('other'),
    [open, setOpen] = useState<'new' | 'rename' | 'delete' | null>(null);
  const { data, error } = useAction('documents.folder', id ? { id } : {}),
    found = useAction('documents.search', { search: search || '-' }, search.length > 0).data;
  if (!data)
    return error ? (
      <>
        <Link className="back" to="/documents">
          Documents
        </Link>
        <Problem error={error} />
      </>
    ) : (
      <Loading />
    );
  const f = data.folder,
    built = f?.root && f.root !== 'family',
    item =
      f &&
      (f.projectId
        ? ['project', f.projectId]
        : f.tripId
          ? ['trip', f.tripId]
          : f.contactId
            ? ['contact', f.contactId]
            : f.purchaseId
              ? ['purchase', f.purchaseId]
              : f.autoId
                ? ['auto', f.autoId]
                : f.memberId
                  ? ['person', f.memberId]
                  : f.healthMemberId
                    ? ['health', f.healthMemberId]
                    : null);
  return (
    <>
      <PageHead
        title={f?.name ?? 'Documents'}
        sub={
          f
            ? plural(data.files.length, 'file')
            : 'Each project, purchase, car, trip and contact gets a folder with its first file, and each person one in Health'
        }
      >
        {f?.healthOf && (
          <Link className="btn" to={`/healthcare/documents?p=${f.healthOf}`}>
            Open in Healthcare
          </Link>
        )}
        {item &&
          item[0] !== 'health' &&
          (item[0] !== 'person' || item[1] === me.member.id || me.access.family === 'all') && (
            <Link
              className="btn"
              to={`/${{ project: 'projects', trip: 'trips', contact: 'contacts', purchase: 'purchases', auto: 'autos', person: 'family' }[item[0]!]}/${item[1]}`}
            >
              Open the {item[0] === 'auto' ? 'car' : item[0]}
            </Link>
          )}
        {can && !built && (!item || item[0] === 'health') && (
          <button type="button" className="btn" onClick={() => setOpen('new')}>
            <FolderPlus aria-hidden />
            New folder
          </button>
        )}
        {can && f && !f.automatic && (
          <>
            <button type="button" className="btn" onClick={() => setOpen('rename')}>
              <Pencil aria-hidden />
              Rename
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Delete this folder"
              onClick={() => setOpen('delete')}
            >
              <Trash2 aria-hidden />
            </button>
          </>
        )}
      </PageHead>
      {f && (
        <nav aria-label="Folders above" className="row wrap meta">
          <Link className="link" to="/documents">
            Documents
          </Link>
          {data.path.map((p) => (
            <span key={p.id} className="row">
              ›{' '}
              <Link className="link" to={`/documents/${p.id}`}>
                {p.name}
              </Link>
            </span>
          ))}
          <span>› {f.name}</span>
        </nav>
      )}
      <SearchBox label="Search all documents and folders" value={q} onChange={setQ} />
      {search ? (
        <div className="card">
          {found && found.files.length + found.folders.length ? (
            <div className="list many">
              {found.folders.map((x) => (
                <ItemRow key={x.id} type="folder" id={x.id} title={x.name} meta="Folder" />
              ))}
              {found.files.map((x) => (
                <ItemRow
                  key={x.id}
                  type="document"
                  id={x.id}
                  title={x.name}
                  meta={`${KIND_NAME[x.kind as FileKind] ?? 'File'} · ${fileSize(x.sizeBytes)}`}
                />
              ))}
            </div>
          ) : (
            <Empty icon={Folder} title={found ? 'Nothing by that name' : 'Searching…'} />
          )}
        </div>
      ) : (
        <div className={can && !built ? 'split' : 'stack'}>
          <div className="stack">
            {data.folders.length > 0 && (
              <div className="card list many">
                {data.folders.map((x) => (
                  <ItemRow
                    key={x.id}
                    type="folder"
                    id={x.id}
                    title={x.name}
                    icon={
                      x.memberId || x.healthMemberId
                        ? User
                        : x.root === 'health'
                          ? HeartPulse
                          : x.root && ROOT_ICON[x.root]
                            ? TYPE_ICON[ROOT_ICON[x.root]!]!
                            : Folder
                    }
                    tint={x.root ? 'rose' : 'quiet'}
                    meta={[
                      x.folders ? plural(x.folders, 'folder') : '',
                      x.files || !x.folders ? plural(x.files, 'file') : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                ))}
              </div>
            )}
            {data.files.length > 0 && (
              <div className="card list many">
                {data.files.map((x) => (
                  <FileRow key={x.id} f={x} canEdit={can} />
                ))}
              </div>
            )}
            {!data.folders.length && !data.files.length && (
              <div className="card">
                <Empty icon={Folder} title="Nothing here yet">
                  {built ? 'A folder appears when you add the first file to an item.' : 'Add a file to get started.'}
                </Empty>
              </div>
            )}
          </div>
          {can && !built && (
            <div className="card pad stack">
              <h2>Add files</h2>
              {f?.healthOf ? (
                <p className="muted">
                  Files added here are health records, shown to the person and adults unless you change that on the
                  Healthcare page.
                </p>
              ) : (
                <label className="field">
                  <span className="label">What you are adding</span>
                  <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
                    {kindOptions().map(([v, t]) => (
                      <option key={v} value={v}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {f?.root === 'family' ? (
                <div className="stack sm">
                  <p className="muted">Add a person’s papers to their own folder.</p>
                  {people
                    .filter((p) => p.id === me.member.id || me.access.family === 'all')
                    .map((p) => (
                      <Link key={p.id} className="btn" to={`/family/${p.id}`}>
                        {p.name}
                      </Link>
                    ))}
                </div>
              ) : (
                <Dropzone text="Drop files here" kind={f?.healthOf ? 'other' : kind} to={f ? { folderId: f.id } : {}} />
              )}
            </div>
          )}
        </div>
      )}
      {open === 'new' && (
        <FormDialog
          narrow
          title="New folder"
          submit="Add folder"
          onClose={() => setOpen(null)}
          fields={[{ name: 'name', label: 'Name', required: true, max: 200 }]}
          onSubmit={(v) => act('documents.create_folder', { name: v['name'], ...(f ? { parentId: f.id } : {}) })}
        />
      )}
      {open === 'rename' && f && (
        <FormDialog
          narrow
          title="Rename folder"
          submit="Save"
          onClose={() => setOpen(null)}
          initial={f}
          fields={[{ name: 'name', label: 'Name', required: true, max: 200 }]}
          onSubmit={(v) => act('documents.rename_folder', { id: f.id, name: v['name'] })}
        />
      )}
      {open === 'delete' && f && (
        <Confirm
          title="Delete this folder"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await act('documents.delete_folder', { id: f.id });
            await nav(data.path.at(-1) ? `/documents/${data.path.at(-1)!.id}` : '/documents');
          }}
        >
          It has to be empty first.
        </Confirm>
      )}
    </>
  );
}

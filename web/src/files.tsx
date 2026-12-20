import {
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  HeartPulse,
  Image,
  ReceiptText,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { errorText, isAdult, uploadFile, useAct, useAction, useDo, useMe, type OwnerRef } from './lib/api.ts';
import { fileSize, fileType, fullDate, moment } from './lib/format.ts';
import { Confirm, FormDialog, Modal, SearchBox, Tile, fileHref, toast, useSettled } from './ui.tsx';

export const FILE_KINDS = [
  ['other', 'Something else'],
  ['receipt', 'Receipt'],
  ['warranty', 'Warranty'],
  ['manual', 'Manual'],
  ['photo', 'Photo'],
] as const;
const ICON = {
  receipt: ReceiptText,
  warranty: Shield,
  manual: FileText,
  photo: Image,
  health: HeartPulse,
  other: FileText,
} as Record<string, typeof FileText>;
export function Dropzone({
  text,
  kind,
  to,
  onDone,
}: {
  text: string;
  kind?: string;
  to: { for?: OwnerRef; folderId?: string; identityDocumentId?: string };
  onDone?: () => void;
}) {
  const id = useId(),
    client = useQueryClient(),
    [over, setOver] = useState(false),
    [busy, setBusy] = useState('');
  const add = async (files: FileList | null) => {
    let added = 0;
    for (const f of files ?? []) {
      setBusy(`Adding ${f.name}…`);
      try {
        await uploadFile(f, { ...to, ...(kind ? { kind } : {}) });
        added++;
      } catch (e) {
        toast(`${f.name}: ${errorText(e)}`, { bad: true });
      }
    }
    setBusy('');
    if (added) {
      toast(added === 1 ? 'File added' : `${added} files added`);
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
      onDone?.();
    }
  };
  return (
    <div
      className={`drop ${over ? 'over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void add(e.dataTransfer.files);
      }}
    >
      <Upload aria-hidden />
      <p className="muted" role="status">
        {busy || text}
      </p>
      <input
        id={id}
        className="sr"
        type="file"
        multiple
        disabled={!!busy}
        onChange={(e) => {
          void add(e.target.files);
          e.target.value = '';
        }}
      />
      <label htmlFor={id} className="btn quiet" style={{ background: 'var(--sunken)', cursor: 'pointer' }}>
        Choose files
      </label>
    </div>
  );
}
interface FileLine {
  id: string;
  name: string;
  kind: string;
  mime: string;
  sizeBytes: number;
  expiresOn: string | null;
  visibility: string;
  createdAt: string;
  addedBy: string | null;
}
function MoveFile({ f, onClose }: { f: FileLine; onClose: () => void }) {
  const go = useDo(),
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    { data } = useAction('documents.search', { search: search || '-' }, search.length > 0);
  const to = (folderId: string | null) =>
    void go('documents.update', { id: f.id, folderId }, 'File moved').then((ok) => {
      if (ok) onClose();
    });
  const folders = [
    ...(search ? (data?.folders ?? []).map((x) => ({ id: x.id as string | null, name: x.name })) : []),
    { id: null, name: 'Documents, in no folder' },
  ];
  return (
    <Modal narrow title={`Move ${f.name}`} onClose={onClose}>
      <SearchBox label="Search folders by name" value={q} onChange={setQ} />
      <div className="card list">
        {folders.map((x) => (
          <button
            type="button"
            className="item"
            style={{ width: '100%', textAlign: 'left' }}
            key={x.id ?? 'none'}
            onClick={() => to(x.id)}
          >
            <Folder aria-hidden />
            <span className="title grow">{x.name}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
export function FileRow({ f, canEdit }: { f: FileLine; canEdit: boolean }) {
  const go = useDo(),
    act = useAct(),
    adult = isAdult(useMe()),
    [open, setOpen] = useState<'edit' | 'move' | 'delete' | null>(null);
  return (
    <div>
      <Tile icon={ICON[f.kind] ?? FileText} />
      <a className="grow" href={fileHref(f.id)} target="_blank" rel="noreferrer">
        <span className="title">{f.name}</span>
        <span className="meta">
          {[
            fileType(f.mime),
            fileSize(f.sizeBytes),
            f.addedBy && `Added by ${f.addedBy}`,
            moment(f.createdAt).split(',').slice(0, 2).join(','),
            f.expiresOn && `Expires ${fullDate(f.expiresOn)}`,
            f.kind === 'health' && 'Health record',
            f.visibility === 'adults' ? 'Adults only' : f.visibility === 'only_me' ? 'Only you' : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </a>
      {canEdit && (
        <>
          <button type="button" className="link" aria-label={`Edit ${f.name}`} onClick={() => setOpen('edit')}>
            Edit
          </button>
          <button type="button" className="icon-btn" aria-label={`Delete ${f.name}`} onClick={() => setOpen('delete')}>
            <Trash2 aria-hidden />
          </button>
        </>
      )}
      {open === 'edit' && (
        <FormDialog
          title="Edit file"
          submit="Save"
          onClose={() => setOpen(null)}
          initial={f}
          fields={[
            { name: 'name', label: 'Name', required: true, max: 200 },
            // What a health file is, and who sees it, is changed in Health.
            ...(f.kind === 'health'
              ? []
              : ([
                  { name: 'kind', label: 'What it is', type: 'select', options: FILE_KINDS, half: true },
                  { name: 'expiresOn', label: 'Expires', type: 'date', half: true },
                  {
                    name: 'visibility',
                    label: 'Who can see it',
                    type: 'select',
                    options: [
                      ['everyone', 'Everyone with Documents'],
                      ...(adult ? [['adults', 'Adults only'] as const] : []),
                      ['only_me', 'Only me'],
                    ],
                  },
                ] as const)),
          ]}
          intro={
            <button type="button" className="link" onClick={() => setOpen('move')}>
              <FolderInput aria-hidden />
              Move to another folder
            </button>
          }
          onSubmit={(v) =>
            act('documents.update', f.kind === 'health' ? { id: f.id, name: v['name'] } : { id: f.id, ...v })
          }
        />
      )}
      {open === 'move' && <MoveFile f={f} onClose={() => setOpen(null)} />}
      {open === 'delete' && (
        <Confirm
          title="Delete this file"
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await go('documents.delete', { id: f.id }, 'File deleted');
          }}
        >
          “{f.name}” is removed for everyone.
        </Confirm>
      )}
    </div>
  );
}
/** The files of one item, with the folder they live in. */
export function ItemFiles({
  of,
  folder,
  root,
  hint,
  kinds,
}: {
  of: OwnerRef;
  folder: { id: string; name: string } | null;
  root: string;
  hint: string;
  kinds?: boolean;
}) {
  const { access } = useMe(),
    can = access.documents === 'all' || access.documents === 'own',
    { data } = useAction('documents.folder', folder ? { id: folder.id } : {}, !!folder && access.documents !== 'none'),
    [kind, setKind] = useState('other');
  if (access.documents === 'none') return null;
  return (
    <section className="card pad stack">
      <h2>Files</h2>
      {folder && (
        <Link className="link" to={`/documents/${folder.id}`} style={{ fontSize: 14 }}>
          <FolderOpen aria-hidden />
          Documents › {root} › {folder.name}
        </Link>
      )}
      {data && folder && data.files.length > 0 && (
        <div className="list flush" style={{ margin: '0 -16px' }}>
          {data.files.map((f) => (
            <FileRow key={f.id} f={f} canEdit={can} />
          ))}
        </div>
      )}
      {can && (
        <>
          {kinds && (
            <label className="field">
              <span className="label">What you are adding</span>
              <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
                {FILE_KINDS.map(([v, t]) => (
                  <option key={v} value={v}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Dropzone text={hint} kind={kind} to={{ for: of }} />
        </>
      )}
    </section>
  );
}

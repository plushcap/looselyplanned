import type { Chip as ChipData } from '@lp/server/api';
import type { FILE_KINDS } from '@lp/shared';
import {
  FileSignature,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  HeartPulse,
  Image,
  Link2,
  Link2Off,
  ReceiptText,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { errorText, isAdult, uploadFile, useAct, useAction, useDo, useMe, type OwnerRef } from './lib/api.ts';
import { fileSize, fileType, fullDate, moment } from './lib/format.ts';
import { LinkPicker } from './pages/tasks.tsx';
import { Chip, Confirm, FormDialog, Modal, SearchBox, Tile, fileHref, toast, useSettled } from './ui.tsx';

export const KIND_NAME: Record<(typeof FILE_KINDS)[number], string> = {
  other: 'Something else',
  receipt: 'Receipt',
  warranty: 'Warranty',
  manual: 'Manual',
  photo: 'Photo',
  closing: 'Closing papers',
  deed: 'Deed or title',
  contract: 'Contract',
  inspection: 'Inspection or appraisal',
  loan: 'Loan or mortgage',
  insurance: 'Insurance',
};
export type FileKind = keyof typeof KIND_NAME;
const PROPERTY_KINDS: FileKind[] = ['closing', 'deed', 'contract', 'inspection', 'loan', 'insurance'];
/** The kinds to choose from: 'Something else' first, then those a property has before the rest, or after them. */
export const kindOptions = (property = false): (readonly [FileKind, string])[] => {
  const kinds = Object.keys(KIND_NAME) as FileKind[];
  return (property ? ['other' as const, ...PROPERTY_KINDS, ...kinds.slice(1, 5)] : kinds).map((k) => [k, KIND_NAME[k]]);
};
export const KIND_ICON = {
  receipt: ReceiptText,
  warranty: Shield,
  manual: FileText,
  photo: Image,
  closing: FileSignature,
  deed: FileSignature,
  contract: FileSignature,
  insurance: Shield,
  health: HeartPulse,
  other: FileText,
} as Record<string, typeof FileText>;
/** Add files one after another. Each that can't be added is said so; the answer is how many were. */
export async function uploadAll(
  files: Iterable<File>,
  to: Parameters<typeof uploadFile>[1],
  each?: (f: File) => void,
): Promise<number> {
  let added = 0;
  for (const f of files) {
    each?.(f);
    try {
      await uploadFile(f, to);
      added++;
    } catch (e) {
      toast(`${f.name}: ${errorText(e)}`, { bad: true });
    }
  }
  return added;
}
/** Where files are dropped, or chosen. What it is on takes the drop, which may be more than this. */
export function DropArea({
  over,
  text,
  busy,
  onFiles,
}: {
  over: boolean;
  text: string;
  busy: boolean;
  onFiles: (files: File[]) => void;
}) {
  const id = useId();
  return (
    <div className={`drop ${over ? 'over' : ''}`}>
      <Upload aria-hidden />
      <p className="muted" role="status">
        {text}
      </p>
      <input
        id={id}
        className="sr"
        type="file"
        multiple
        disabled={busy}
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <label htmlFor={id} className="btn quiet">
        Choose files
      </label>
    </div>
  );
}
export function Dropzone({
  text,
  kind,
  to,
  onDone,
}: {
  text: string;
  kind?: string;
  to: { for: OwnerRef } | { identityDocumentId: string };
  onDone?: () => void;
}) {
  const client = useQueryClient(),
    [over, setOver] = useState(false),
    [busy, setBusy] = useState('');
  const add = async (files: File[]) => {
    const added = await uploadAll(files, { ...to, ...(kind ? { kind } : {}) }, (f) => setBusy(`Adding ${f.name}…`));
    setBusy('');
    if (added) {
      toast(added === 1 ? 'File added' : `${added} files added`);
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
      onDone?.();
    }
  };
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void add([...e.dataTransfer.files]);
      }}
    >
      <DropArea over={over} text={busy || text} busy={!!busy} onFiles={(files) => void add(files)} />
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
  /** The other items it shows on. */
  links: ChipData[];
  /** On an item's page: shown there by a link, from the folder it lives in. */
  linked?: boolean;
  home?: { id: string; name: string } | null;
}
/** Who else sees a file, where not everyone does. */
export const WHO: Record<string, string | undefined> = { adults: 'Adults only', only_me: 'Only you' };
export const added = (f: { createdAt: string }): string => moment(f.createdAt).split(',').slice(0, 2).join(',');
export function EditFile({
  f,
  property = false,
  intro,
  onClose,
}: {
  f: FileLine;
  property?: boolean;
  intro: ReactNode;
  onClose: () => void;
}) {
  const act = useAct(),
    adult = isAdult(useMe());
  return (
    <FormDialog
      title="Edit file"
      submit="Save"
      onClose={onClose}
      initial={f}
      fields={[
        { name: 'name', label: 'Name', required: true, max: 200 },
        // What a health file is, and who sees it, is changed in Healthcare.
        ...(f.kind === 'health'
          ? []
          : ([
              { name: 'kind', label: 'What it is', type: 'select', options: kindOptions(property), half: true },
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
      intro={intro}
      onSubmit={(v) =>
        act('documents.update', f.kind === 'health' ? { id: f.id, name: v['name'] } : { id: f.id, ...v })
      }
    />
  );
}
export function LinkFile({ f, onClose }: { f: FileLine; onClose: () => void }) {
  const go = useDo();
  return (
    <LinkPicker
      types={['project', 'trip', 'purchase', 'auto', 'room', 'contact', 'person']}
      onClose={onClose}
      onPick={(to) => go('documents.link', { id: f.id, to }, `${f.name} shows there too`)}
    />
  );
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
function FileRow({ f, canEdit, here }: { f: FileLine; canEdit: boolean; here: OwnerRef }) {
  const go = useDo(),
    [open, setOpen] = useState<'edit' | 'move' | 'link' | 'delete' | null>(null);
  // Health files are linked to health records, on their Healthcare page.
  const linkable = canEdit && f.kind !== 'health';
  const unlink = (from: OwnerRef) => void go('documents.unlink', { id: f.id, from }, 'Link removed');
  return (
    <div>
      <Tile icon={KIND_ICON[f.kind] ?? FileText} />
      <span className="grow stack sm">
        <a href={fileHref(f.id)} target="_blank" rel="noreferrer">
          <span className="title">{f.name}</span>
          <span className="meta">
            {[
              f.kind !== 'other' && KIND_NAME[f.kind as FileKind],
              fileType(f.mime),
              fileSize(f.sizeBytes),
              f.addedBy && `Added by ${f.addedBy}`,
              added(f),
              f.expiresOn && `Expires ${fullDate(f.expiresOn)}`,
              f.kind === 'health' && 'Health record',
              WHO[f.visibility],
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </a>
        {f.linked && f.home && (
          <Link className="meta link" to={`/documents/${f.home.id}`}>
            <FolderOpen aria-hidden />
            Filed in {f.home.name}
          </Link>
        )}
        {f.links.length > 0 && (
          <span className="chips" aria-label={`${f.name} also shows on`}>
            {f.links.map((l) => (
              <Chip
                key={l.type + l.id}
                link={l}
                {...(linkable ? { onRemove: () => unlink({ type: l.type, id: l.id }) } : {})}
              />
            ))}
          </span>
        )}
      </span>
      {canEdit && (
        <>
          <button type="button" className="link" aria-label={`Edit ${f.name}`} onClick={() => setOpen('edit')}>
            Edit
          </button>
          {f.linked ? (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Stop showing ${f.name} here`}
              onClick={() => unlink(here)}
            >
              <Link2Off aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Delete ${f.name}`}
              onClick={() => setOpen('delete')}
            >
              <Trash2 aria-hidden />
            </button>
          )}
        </>
      )}
      {open === 'edit' && (
        <EditFile
          f={f}
          onClose={() => setOpen(null)}
          intro={
            <span className="row wrap">
              <button type="button" className="link" onClick={() => setOpen('move')}>
                <FolderInput aria-hidden />
                Move to another folder
              </button>
              {linkable && (
                <button type="button" className="link" onClick={() => setOpen('link')}>
                  <Link2 aria-hidden />
                  Show on another item
                </button>
              )}
            </span>
          }
        />
      )}
      {open === 'move' && <MoveFile f={f} onClose={() => setOpen(null)} />}
      {open === 'link' && <LinkFile f={f} onClose={() => setOpen(null)} />}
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
/** The files of one part of a car or a house. They live in its folder, and show here by a link. */
export function ItemFiles({
  of,
  folder,
  root,
  hint,
  title = 'Files',
}: {
  of: OwnerRef;
  folder: { id: string; name: string } | null;
  root: string;
  hint: string;
  title?: string;
}) {
  const { access } = useMe(),
    can = access.documents === 'all' || access.documents === 'own',
    { data } = useAction('documents.of_item', { for: of }, access.documents !== 'none'),
    [kind, setKind] = useState('other');
  if (access.documents === 'none') return null;
  const files = data?.files ?? [];
  return (
    <section className="card pad stack">
      <h2>{title}</h2>
      {folder && (
        <Link className="link" to={`/documents/${folder.id}`} style={{ fontSize: 14 }}>
          <FolderOpen aria-hidden />
          Documents › {root} › {folder.name}
        </Link>
      )}
      {files.length > 0 && (
        <div className="list flush" style={{ margin: '0 -16px' }}>
          {files.map((f) => (
            <FileRow key={f.id} f={f} canEdit={can} here={of} />
          ))}
        </div>
      )}
      {can && (
        <>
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
          <Dropzone text={hint} kind={kind} to={{ for: of }} />
        </>
      )}
    </section>
  );
}

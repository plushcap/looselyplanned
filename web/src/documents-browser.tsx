import type { Chip as ChipData } from '@lp/server/api';
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  Files,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  FolderPlus,
  HeartPulse,
  Inbox,
  Link2,
  Link2Off,
  Library,
  MoreHorizontal,
  Pencil,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { KIND_ICON, KIND_NAME, kindOptions, uploadAll, type FileKind } from './files.tsx';
import { send, useAct, type OwnerRef } from './lib/api.ts';
import { fileSize, fileType, plural, shortDate } from './lib/format.ts';
import { Menu } from './panes.tsx';
import { Choose, FindWindow } from './picker.tsx';
import {
  Chip,
  Confirm,
  Empty,
  FormDialog,
  Loading,
  SearchBox,
  TYPE_ICON,
  errorToast,
  fileHref,
  toast,
  useSettled,
} from './ui.tsx';
import { useQuery } from '@tanstack/react-query';
import { useMe } from './lib/api.ts';

export interface DocFolder {
  id: string;
  parentId: string | null;
  name: string;
  /** Files right in it. */
  files: number;
  /** A section the app makes: Purchases, Trips and the rest. */
  root: string | null;
  /** The item whose folder it is. */
  item: { type: string; id: string } | null;
}
export interface DocFile {
  id: string;
  name: string;
  kind: string;
  mime: string;
  sizeBytes: number;
  createdAt: string;
  addedBy: string | null;
  folderId: string | null;
  links: ChipData[];
  linked?: boolean;
}
interface Library {
  home: string | null;
  folders: DocFolder[];
  files: DocFile[];
}
const SECTION_ICON: Record<string, typeof Files | undefined> = {
  projects: TYPE_ICON['project'],
  trips: TYPE_ICON['trip'],
  contacts: TYPE_ICON['contact'],
  purchases: TYPE_ICON['purchase'],
  autos: TYPE_ICON['auto'],
  family: TYPE_ICON['person'],
  health: HeartPulse,
};
type Place = 'all' | 'loose' | 'elsewhere' | (string & {});
type Zone = 'before' | 'into' | 'after';
const FILES = 'application/x-lp-files',
  FOLDER = 'application/x-lp-folder',
  OPEN_AFTER = 600;
const carried = (e: DragEvent): 'files' | 'folder' | 'upload' | null => {
  const t = [...e.dataTransfer.types];
  return t.includes(FILES) ? 'files' : t.includes(FOLDER) ? 'folder' : t.includes('Files') ? 'upload' : null;
};
const zoneOf = (e: DragEvent): Zone => {
  const box = e.currentTarget.getBoundingClientRect(),
    at = (e.clientY - box.top) / box.height;
  return at < 0.28 ? 'before' : at > 0.72 ? 'after' : 'into';
};
interface Node {
  f: DocFolder;
  depth: number;
  total: number;
  path: string;
  kids: boolean;
}
/** Every folder below one, each followed by what is in it. */
function nodesOf(folders: DocFolder[], top: string | null): Node[] {
  const under = Map.groupBy(folders, (f) => f.parentId);
  const walk = (parent: string | null, depth: number, before: string): Node[] =>
    (under.get(parent) ?? []).flatMap((f) => {
      const path = before ? `${before} › ${f.name}` : f.name,
        inside = walk(f.id, depth + 1, path);
      return [
        {
          f,
          depth,
          path,
          kids: inside.length > 0,
          total: f.files + inside.filter((n) => n.depth === depth + 1).reduce((a, n) => a + n.total, 0),
        },
        ...inside,
      ];
    });
  return walk(top, 0, '');
}

export function DocumentBrowser({
  of,
  at,
  onAt,
  hint,
  property,
}: {
  /** An item's files. Without one, the whole library. */
  of?: OwnerRef;
  at: Place;
  onAt: (p: Place) => void;
  hint: string;
  property?: boolean;
}) {
  const act = useAct(),
    client = useQueryClient(),
    { today } = useMe(),
    { data } = useQuery({
      queryKey: ['documents.library', of ?? null],
      queryFn: () => send<Library>('POST', '/actions/documents.library', { body: of ? { for: of } : {}, read: true }),
      placeholderData: (o) => o,
    }),
    [q, setQ] = useState(''),
    search = useSettled(q.trim().toLowerCase(), 150),
    [ticked, setTicked] = useState<ReadonlySet<string>>(new Set()),
    [opened, setOpened] = useState<ReadonlySet<string>>(new Set()),
    [dragging, setDragging] = useState<string | null>(null),
    [over, setOver] = useState<{ key: string; zone: Zone } | null>(null),
    [busy, setBusy] = useState(''),
    [picked, setPicked] = useState<string | null>(null),
    [kind, setKind] = useState('other'),
    [open, setOpen] = useState<
      | { do: 'new'; in: string | null }
      | { do: 'rename'; f: DocFolder }
      | { do: 'delete-folder'; f: DocFolder }
      | { do: 'move-folder'; f: DocFolder }
      | { do: 'edit'; f: DocFile }
      | { do: 'move'; ids: string[] }
      | { do: 'delete'; ids: string[] }
      | { do: 'library' }
      | null
    >(null),
    pill = useRef<HTMLDivElement>(null),
    input = useId();
  const home = data?.home ?? null;
  const nodes = useMemo(() => nodesOf(data?.folders ?? [], home), [data, home]);
  const byId = new Map(nodes.map((n) => [n.f.id, n]));
  const above = (id: string | null): string[] => {
    const up: string[] = [];
    for (let n = id ? byId.get(id) : undefined; n; n = n.f.parentId ? byId.get(n.f.parentId) : undefined)
      up.unshift(n.f.id);
    return up;
  };
  const show = (more: string[]) => setOpened((o) => new Set([...o, ...more]));
  useEffect(() => {
    if (byId.has(at)) show(above(at));
  }, [at, data]); // oxlint-disable-line react-hooks/exhaustive-deps -- once for each place
  // A closed folder a drag rests on opens.
  const resting = over?.zone === 'into' && !opened.has(over.key) ? over.key : null;
  useEffect(() => {
    if (!resting) return;
    const t = setTimeout(() => show([resting]), OPEN_AFTER);
    return () => clearTimeout(t);
  }, [resting]);
  if (!data) return <Loading />;

  const files = data.files,
    elsewhere = files.filter((f) => f.linked).length,
    here = byId.get(at),
    folderName = (id: string | null) => (id && byId.get(id)?.path) || (of ? 'no folder' : 'Documents'),
    inside = new Set(here ? [at, ...nodes.filter((n) => above(n.f.id).includes(at)).map((n) => n.f.id)] : []);
  const shown = files
    .filter((f) =>
      search
        ? f.name.toLowerCase().includes(search) && (!here || inside.has(f.folderId ?? ''))
        : at === 'all'
          ? true
          : at === 'elsewhere'
            ? f.linked
            : at === 'loose'
              ? !f.linked && f.folderId === home
              : f.folderId === at,
    )
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || a.name.localeCompare(b.name));
  const subs = search || !here ? [] : nodes.filter((n) => n.f.parentId === at);
  const chosen = shown.filter((f) => ticked.has(f.id)).map((f) => f.id),
    loose = files.filter((f) => !f.linked && f.folderId === home).length;
  const section = here?.f.root ?? null;
  const target = picked ?? (here && !section ? at : (home ?? ''));

  const go = (p: Place) => {
    setPicked(null);
    setTicked(new Set());
    setQ('');
    onAt(p);
  };
  const run = async (name: string, body: object, done?: string): Promise<boolean> => {
    try {
      await act(name as never, body as never);
      if (done) toast(done);
      return true;
    } catch (e) {
      errorToast(e);
      return false;
    }
  };
  const move = async (ids: string[], to: string | null) => {
    if (
      await run(
        'documents.move',
        { ids, to: to ?? home },
        `${ids.length === 1 ? 'File' : plural(ids.length, 'file')} moved to ${folderName(to)}`,
      )
    )
      setTicked(new Set());
  };
  const moveFolder = (id: string, to: { parent: string | null; before?: string | null }) => {
    if (to.parent) show([to.parent]);
    return run('documents.move_folder', { id, parentId: to.parent ?? home, before: to.before ?? null });
  };
  const upload = async (list: Iterable<File>, to: string | null) => {
    const added = await uploadAll(list, { kind, ...(to ? { folderId: to } : of ? { for: of } : {}) }, (f) =>
      setBusy(`Adding ${f.name}…`),
    );
    setBusy('');
    if (added) {
      toast(`${added === 1 ? 'File' : plural(added, 'file')} added to ${folderName(to)}`);
      await client.invalidateQueries({ predicate: (x) => x.queryKey[0] !== 'session' });
    }
  };
  /** The section of the library a folder is in, which an item's own folder never leaves. */
  const sectionOf = (id: string | null) => above(id)[0];
  const mayGo = (id: string, parent: string | null): boolean => {
    const f = byId.get(id)?.f,
      p = parent ? byId.get(parent)?.f : null;
    if (!f || f.root || parent === id || above(parent).includes(id)) return false;
    return (
      !f.item ||
      (!!p && !p.item && sectionOf(parent) === sectionOf(id) && !above(parent).some((x) => byId.get(x)?.f.item))
    );
  };
  const placeOf = (key: string, zone: Zone): { parent: string | null; before?: string | null } | null => {
    if (!dragging) return null;
    if (key === 'loose') return mayGo(dragging, null) ? { parent: null } : null;
    const on = byId.get(key)?.f;
    if (!on || key === dragging) return null;
    if (zone === 'into' || on.root || on.item)
      return mayGo(dragging, key) && byId.get(dragging)?.f.parentId !== key ? { parent: key } : null;
    const parent = on.parentId === home ? null : on.parentId;
    if (!mayGo(dragging, parent)) return null;
    const row = nodes.filter((n) => n.f.parentId === on.parentId && n.f.id !== dragging);
    return { parent, before: zone === 'before' ? key : (row[row.findIndex((n) => n.f.id === key) + 1]?.f.id ?? null) };
  };
  const takes = (key: string) => key !== 'all' && key !== 'elsewhere' && !byId.get(key)?.f.root;
  const dropOn = (key: string) => ({
    onDragOver: (e: DragEvent) => {
      const what = carried(e);
      if (!what) return;
      e.stopPropagation();
      let zone: Zone = what === 'folder' && byId.has(key) ? zoneOf(e) : 'into';
      if (what === 'folder' && (byId.get(key)?.f.root || byId.get(key)?.f.item)) zone = 'into';
      if (what === 'folder' ? !placeOf(key, zone) : !takes(key)) {
        if (what === 'upload') e.preventDefault();
        // A closed section still opens, to reach what is in it.
        setOver(byId.has(key) && what !== 'folder' ? { key, zone: 'into' } : null);
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = what === 'upload' ? 'copy' : 'move';
      setOver((o) => (o?.key === key && o.zone === zone ? o : { key, zone }));
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null))
        setOver((o) => (o?.key === key ? null : o));
    },
    onDrop: (e: DragEvent) => {
      const what = carried(e);
      if (!what) return;
      e.preventDefault();
      e.stopPropagation();
      const zone = over?.key === key ? over.zone : 'into';
      setOver(null);
      const to = key === 'loose' ? null : key;
      if (what === 'folder') {
        const p = placeOf(key, zone);
        if (dragging && p) void moveFolder(dragging, p);
        setDragging(null);
      } else if (!takes(key)) return;
      else if (what === 'files') void move(JSON.parse(e.dataTransfer.getData(FILES)) as string[], to);
      else void upload([...e.dataTransfer.files], to);
    },
  });
  const mark = (key: string) =>
    over?.key !== key || (!dragging && !takes(key)) ? '' : over.zone === 'into' ? 'drop-into' : `drop-${over.zone}`;
  const dragFolder = (f: DocFolder) =>
    f.root
      ? {}
      : {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            e.dataTransfer.setData(FOLDER, f.id);
            e.dataTransfer.effectAllowed = 'move';
            setDragging(f.id);
          },
          onDragEnd: () => {
            setDragging(null);
            setOver(null);
          },
        };
  const newFolder = (
    <button type="button" className="link" onClick={() => setOpen({ do: 'new', in: here && !section ? at : home })}>
      <FolderPlus aria-hidden />
      New folder
    </button>
  );
  const folderMenu = (f: DocFolder) =>
    f.root && f.root !== 'family' && of ? null : (
      <Menu label={`${f.name}: more`} className="icon-btn slim" button={<MoreHorizontal aria-hidden />}>
        {(close) => {
          const item = (icon: ReactNode, text: string, then: () => void, bad = false) => (
            <button
              type="button"
              className={`menu-item ${bad ? 'danger' : ''}`}
              onClick={() => {
                close();
                then();
              }}
            >
              {icon}
              {text}
            </button>
          );
          return (
            <>
              {item(<FolderPlus aria-hidden />, 'New folder in it', () => setOpen({ do: 'new', in: f.id }))}
              {!f.root && item(<FolderInput aria-hidden />, 'Move to…', () => setOpen({ do: 'move-folder', f }))}
              {!f.root && !f.item && item(<Pencil aria-hidden />, 'Rename', () => setOpen({ do: 'rename', f }))}
              {!f.root &&
                !f.item &&
                item(<Trash2 aria-hidden />, 'Delete folder', () => setOpen({ do: 'delete-folder', f }), true)}
            </>
          );
        }}
      </Menu>
    );
  const iconOf = (f: DocFolder, on = false): ReactNode => {
    const I = (f.root && SECTION_ICON[f.root]) || (on ? FolderOpen : FolderIcon);
    return <I aria-hidden />;
  };
  const row = (key: string, name: string, count: number, icon: ReactNode, n?: Node) => (
    <li
      key={key}
      className={`${at === key ? 'on' : ''} ${mark(key)} ${dragging === key ? 'dragging' : ''}`}
      style={{ paddingLeft: `calc(${n?.depth ?? 0} * 16px)` }}
      {...dropOn(key)}
      {...(n ? dragFolder(n.f) : {})}
    >
      {n?.kids ? (
        <button
          type="button"
          className="twist"
          aria-expanded={opened.has(key)}
          aria-label={`Folders in ${name}`}
          onClick={() =>
            setOpened((o) => (o.has(key) ? new Set([...o].filter((x) => x !== key)) : new Set([...o, key])))
          }
        >
          <ChevronRight aria-hidden />
        </button>
      ) : (
        <span className="twist" />
      )}
      <button type="button" className="name" aria-current={at === key ? 'true' : undefined} onClick={() => go(key)}>
        {icon}
        <span>{name}</span>
        <i>{count}</i>
      </button>
      {n ? folderMenu(n.f) : <span className="no-menu" />}
    </li>
  );
  const seen = nodes.filter((n) =>
    above(n.f.id)
      .slice(0, -1)
      .every((x) => opened.has(x)),
  );
  const choices: [string, string][] = [
    [home ?? '', of ? 'No folder' : 'Documents, in no folder'],
    ...nodes.filter((n) => !n.f.root).map((n) => [n.f.id, n.path] as [string, string]),
  ];
  const everything = of ? 'All files' : 'All documents';
  const heading = search
    ? 'Search'
    : (here?.f.name ?? (at === 'loose' ? 'Not in a folder' : at === 'elsewhere' ? 'Kept elsewhere' : everything));
  const tickAll = chosen.length === shown.length && shown.length > 0;
  return (
    <div
      className={`docs ${over?.key === 'page' ? 'over' : ''}`}
      onDragOver={(e) => {
        if (carried(e) !== 'upload') return;
        e.preventDefault();
        setOver({ key: 'page', zone: 'into' });
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) setOver(null);
      }}
      onDrop={(e) => {
        if (carried(e) !== 'upload') return;
        e.preventDefault();
        setOver(null);
        void upload([...e.dataTransfer.files], target || null);
      }}
    >
      <aside>
        <nav className="card tree" aria-label="Folders">
          <ul>
            {row('all', everything, files.length, <Files aria-hidden />)}
            {row('loose', 'Not in a folder', loose, <Inbox aria-hidden />)}
            {seen.map((n) => row(n.f.id, n.f.name, n.total, iconOf(n.f, at === n.f.id), n))}
            {elsewhere > 0 && row('elsewhere', 'Kept elsewhere', elsewhere, <Link2 aria-hidden />)}
          </ul>
          {newFolder}
        </nav>
        <section className="card pad stack sm adding">
          <h2>Add files</h2>
          <div className="field">
            <span className="label">Folder</span>
            <Choose label="Folder the files go in" value={target} onChange={(v) => setPicked(v)} options={choices} />
          </div>
          <div className="field">
            <span className="label">What they are</span>
            <Choose label="What the files are" value={kind} onChange={setKind} options={kindOptions(property)} />
          </div>
          <div className={`drop ${over?.key === 'page' ? 'over' : ''}`}>
            <Upload aria-hidden />
            <p className="muted" role="status">
              {busy || hint}
            </p>
            <input
              id={input}
              className="sr"
              type="file"
              multiple
              onChange={(e) => {
                void upload([...(e.target.files ?? [])], target || null);
                e.target.value = '';
              }}
            />
            <label htmlFor={input} className="btn quiet">
              Choose files
            </label>
          </div>
          {of && (
            <button type="button" className="link" onClick={() => setOpen({ do: 'library' })}>
              <Library aria-hidden />
              Add one already in Documents
            </button>
          )}
        </section>
      </aside>
      <div className="stack sm">
        <div className="docs-pick">
          <Choose
            label="Folder"
            value={at}
            onChange={go}
            options={[
              ['all', `${everything} (${files.length})`],
              ['loose', `Not in a folder (${loose})`],
              ...nodes.map((n) => [n.f.id, `${n.path} (${n.total})`] as [string, string]),
              ...(elsewhere ? [['elsewhere', `Kept elsewhere (${elsewhere})`] as [string, string]] : []),
            ]}
          />
          <div className="row between">
            {newFolder}
            {here && folderMenu(here.f)}
          </div>
        </div>
        <div className="docs-head">
          {chosen.length > 0 ? (
            <div className="row wrap" role="toolbar" aria-label="Chosen files">
              <b>{chosen.length} chosen</b>
              <button type="button" className="btn" onClick={() => setOpen({ do: 'move', ids: chosen })}>
                <FolderInput aria-hidden />
                Move to…
              </button>
              <button type="button" className="btn" onClick={() => setOpen({ do: 'delete', ids: chosen })}>
                <Trash2 aria-hidden />
                Delete
              </button>
              <button type="button" className="icon-btn" aria-label="Choose none" onClick={() => setTicked(new Set())}>
                <X aria-hidden />
              </button>
            </div>
          ) : (
            <div className="grow">
              {here && above(at).length > 1 && (
                <nav aria-label="Folders above" className="meta">
                  {above(at)
                    .slice(0, -1)
                    .map((x) => (
                      <span key={x}>
                        <button type="button" className="crumb" onClick={() => go(x)}>
                          {byId.get(x)!.f.name}
                        </button>
                        {' › '}
                      </span>
                    ))}
                </nav>
              )}
              <h2>
                {heading} <span className="meta">{plural(shown.length, 'file')}</span>
              </h2>
            </div>
          )}
          <SearchBox label={here ? `Search ${here.f.name}` : 'Search by name'} value={q} onChange={setQ} />
        </div>
        <div className="card">
          {shown.length + subs.length ? (
            <table className="docs-table">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Choose every file shown"
                      checked={tickAll}
                      onChange={() => setTicked(tickAll ? new Set() : new Set(shown.map((f) => f.id)))}
                    />
                  </th>
                  <th>Name</th>
                  <th className="k">What it is</th>
                  <th className="w">Folder</th>
                  <th className="d">Added</th>
                  <th className="s num">Size</th>
                  <th>
                    <span className="sr">Change</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {subs.map((n) => (
                  <tr
                    key={n.f.id}
                    className={`${mark(n.f.id)} ${dragging === n.f.id ? 'dragging' : ''}`}
                    {...dropOn(n.f.id)}
                    {...dragFolder(n.f)}
                  >
                    <td aria-label="Not a file" />
                    <td className="lead" aria-label={n.f.name}>
                      <button type="button" className="doc-name" onClick={() => go(n.f.id)}>
                        <span className="tile sm t-amber">{iconOf(n.f)}</span>
                        <span className="title">{n.f.name}</span>
                      </button>
                    </td>
                    <td className="k muted">Folder</td>
                    <td className="w" aria-label="None" />
                    <td className="d muted">{plural(n.total, 'file')}</td>
                    <td className="s" aria-label="None" />
                    <td aria-label="Change">{folderMenu(n.f)}</td>
                  </tr>
                ))}
                {shown.map((f) => {
                  const I = KIND_ICON[f.kind] ?? KIND_ICON['other']!;
                  return (
                    <tr
                      key={f.id}
                      className={ticked.has(f.id) ? 'on' : ''}
                      draggable
                      onDragStart={(e) => {
                        const ids = ticked.has(f.id) ? chosen : [f.id];
                        e.dataTransfer.setData(FILES, JSON.stringify(ids));
                        e.dataTransfer.effectAllowed = 'move';
                        pill.current!.textContent = ids.length === 1 ? f.name : `${ids.length} files`;
                        e.dataTransfer.setDragImage(pill.current!, -8, 12);
                      }}
                      onDragEnd={() => setOver(null)}
                    >
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Choose ${f.name}`}
                          checked={ticked.has(f.id)}
                          onChange={() =>
                            setTicked((t) =>
                              t.has(f.id) ? new Set([...t].filter((x) => x !== f.id)) : new Set([...t, f.id]),
                            )
                          }
                        />
                      </td>
                      <td className="lead">
                        <a
                          className="doc-name"
                          href={fileHref(f.id)}
                          target="_blank"
                          rel="noreferrer"
                          draggable={false}
                        >
                          <span className="tile sm">
                            <I aria-hidden />
                          </span>
                          <span>
                            <span className="title">{f.name}</span>
                            <span className="meta small-only">
                              {[
                                f.kind === 'other' ? fileType(f.mime) : KIND_NAME[f.kind as FileKind],
                                shortDate(f.createdAt.slice(0, 10), today),
                                fileSize(f.sizeBytes),
                              ].join(' · ')}
                            </span>
                          </span>
                        </a>
                        {f.links.length > 0 && (
                          <span className="chips">
                            {f.links.map((l) => (
                              <Chip key={l.type + l.id} link={l} />
                            ))}
                          </span>
                        )}
                      </td>
                      <td className="k muted">
                        {f.kind === 'other' ? fileType(f.mime) : KIND_NAME[f.kind as FileKind]}
                      </td>
                      <td className="w muted">
                        {f.linked
                          ? 'Kept elsewhere'
                          : f.folderId && f.folderId !== home
                            ? byId.get(f.folderId)?.f.name
                            : ''}
                      </td>
                      <td className="d muted">{shortDate(f.createdAt.slice(0, 10), today)}</td>
                      <td className="s num muted">{fileSize(f.sizeBytes)}</td>
                      <td>
                        <Menu
                          label={`${f.name}: more`}
                          className="icon-btn slim"
                          button={<MoreHorizontal aria-hidden />}
                        >
                          {(close) => (
                            <>
                              {(
                                [
                                  [<Pencil key="i" aria-hidden />, 'Edit details', { do: 'edit', f }],
                                  [<FolderInput key="i" aria-hidden />, 'Move to…', { do: 'move', ids: [f.id] }],
                                ] as const
                              ).map(([icon, text, what]) => (
                                <button
                                  key={text}
                                  type="button"
                                  className="menu-item"
                                  onClick={() => {
                                    close();
                                    setOpen(what as never);
                                  }}
                                >
                                  {icon}
                                  {text}
                                </button>
                              ))}
                              <button type="button" className="menu-item" onClick={close}>
                                <Link2 aria-hidden />
                                Show on another item
                              </button>
                              {f.linked ? (
                                <button type="button" className="menu-item" onClick={close}>
                                  <Link2Off aria-hidden />
                                  Stop showing it here
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="menu-item danger"
                                  onClick={() => {
                                    close();
                                    setOpen({ do: 'delete', ids: [f.id] });
                                  }}
                                >
                                  <Trash2 aria-hidden />
                                  Delete
                                </button>
                              )}
                            </>
                          )}
                        </Menu>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <Empty icon={FolderIcon} title={search ? 'Nothing by that name' : 'Nothing here yet'}>
              {!search &&
                (section
                  ? 'Each item gets its folder here with its first file.'
                  : 'Drop files here, or drag some in from another folder.')}
            </Empty>
          )}
        </div>
      </div>
      <div className="drag-pill" ref={pill} aria-hidden />
      {open?.do === 'new' && (
        <FormDialog
          narrow
          title={open.in && byId.has(open.in) ? `New folder in ${byId.get(open.in)!.f.name}` : 'New folder'}
          submit="Add folder"
          onClose={() => setOpen(null)}
          fields={[{ name: 'name', label: 'Name', required: true, max: 200 }]}
          onSubmit={async (v) => {
            await act('documents.create_folder', {
              name: v['name'],
              ...(open.in ? { parentId: open.in } : of ? ({ for: of } as object) : {}),
            });
            if (open.in) show([open.in]);
          }}
        />
      )}
      {open?.do === 'rename' && (
        <FormDialog
          narrow
          title="Rename folder"
          submit="Save"
          initial={open.f}
          onClose={() => setOpen(null)}
          fields={[{ name: 'name', label: 'Name', required: true, max: 200 }]}
          onSubmit={(v) => act('documents.rename_folder', { id: open.f.id, name: v['name'] })}
        />
      )}
      {open?.do === 'edit' && (
        <FormDialog
          title="Edit file"
          submit="Save"
          initial={open.f}
          onClose={() => setOpen(null)}
          fields={[
            { name: 'name', label: 'Name', required: true, max: 200 },
            { name: 'kind', label: 'What it is', type: 'select', options: kindOptions(property), half: true },
            { name: 'expiresOn', label: 'Expires', type: 'date', half: true },
          ]}
          onSubmit={(v) => act('documents.update', { id: open.f.id, ...v })}
        />
      )}
      {(open?.do === 'move' || open?.do === 'move-folder') && (
        <FindWindow
          title={
            open.do === 'move'
              ? `Move ${open.ids.length === 1 ? files.find((f) => f.id === open.ids[0])?.name : plural(open.ids.length, 'file')}`
              : `Move ${open.f.name}`
          }
          label="Search folders"
          options={[
            { id: home ?? '-', name: of ? 'No folder' : 'Documents, in no folder' },
            ...nodes
              .filter((n) => (open.do === 'move' ? !n.f.root : mayGo(open.f.id, n.f.id)))
              .map((n) => ({ id: n.f.id, name: n.path })),
          ].filter((c) => open.do === 'move' || byId.has(c.id) || mayGo(open.f.id, null))}
          onPick={(c) => {
            const to = byId.has(c.id) ? c.id : null;
            void (open.do === 'move' ? move(open.ids, to) : moveFolder(open.f.id, { parent: to }));
            setOpen(null);
          }}
          onClose={() => setOpen(null)}
        />
      )}
      {open?.do === 'delete' && (
        <Confirm
          title={open.ids.length === 1 ? 'Delete this file' : `Delete ${open.ids.length} files`}
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await run(
              'documents.delete',
              { ids: open.ids },
              open.ids.length === 1 ? 'File deleted' : `${open.ids.length} files deleted`,
            );
          }}
        >
          {open.ids.length === 1 ? 'It is' : 'They are'} removed for everyone.
        </Confirm>
      )}
      {open?.do === 'delete-folder' && (
        <Confirm
          title={`Delete ${open.f.name}`}
          action="Delete folder"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            if (at === open.f.id) go(open.f.parentId && open.f.parentId !== home ? open.f.parentId : 'all');
            await run('documents.delete_folder', { id: open.f.id }, 'Folder deleted');
          }}
        >
          No file is deleted. What is in it moves up to{' '}
          {open.f.parentId && open.f.parentId !== home ? byId.get(open.f.parentId)?.f.name : 'the top'}.
        </Confirm>
      )}
      {open?.do === 'library' && (
        <FindWindow
          title="Add one already in Documents"
          options={[
            { id: 'l1', name: 'Homeowners policy 2026.pdf' },
            { id: 'l2', name: 'HOA rules.pdf' },
          ]}
          onPick={() => setOpen(null)}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

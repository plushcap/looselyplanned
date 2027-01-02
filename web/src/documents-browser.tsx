import {
  ArrowDown,
  ArrowUp,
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
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  DropArea,
  EditFile,
  KIND_ICON,
  KIND_NAME,
  LinkFile,
  added,
  kindOptions,
  uploadAll,
  type FileKind,
} from './files.tsx';
import {
  call,
  refresh,
  useAct,
  useAction,
  useActionPages,
  useDo,
  useMe,
  type ActionOutput,
  type OwnerRef,
} from './lib/api.ts';
import { filesToLink } from './lib/choices.ts';
import { fileSize, fileType, fullDate, plural } from './lib/format.ts';
import { Menu } from './panes.tsx';
import { Choose, FindWindow } from './picker.tsx';
import {
  Chip,
  Confirm,
  Empty,
  FormDialog,
  Loading,
  Problem,
  SearchBox,
  ShowMore,
  TYPE_ICON,
  errorToast,
  fileHref,
  pathOf,
  toast,
  usePeople,
  useSettled,
} from './ui.tsx';

type DocFolder = ActionOutput<'documents.tree'>['folders'][number];
type DocFile = ActionOutput<'documents.list'>['files'][number];
const SECTION_ICON: Record<string, typeof Files | undefined> = {
  projects: TYPE_ICON['project'],
  trips: TYPE_ICON['trip'],
  contacts: TYPE_ICON['contact'],
  purchases: TYPE_ICON['purchase'],
  autos: TYPE_ICON['auto'],
  house: TYPE_ICON['house'],
  stuff: TYPE_ICON['stuff'],
  family: TYPE_ICON['person'],
  health: HeartPulse,
};
type Place = 'all' | 'loose' | 'elsewhere' | (string & {});
const PLACES = ['all', 'loose', 'elsewhere'] as const;
type Zone = 'before' | 'into' | 'after';
const FILES = 'application/x-lp-files',
  FOLDER = 'application/x-lp-folder',
  OPEN_AFTER = 600;
const AT_ONCE = 100;
/** What an item is called on the button that opens it. */
const CALLED: Record<string, string | undefined> = {
  project: 'project',
  trip: 'trip',
  contact: 'contact',
  purchase: 'purchase',
  auto: 'car',
  house: 'house',
  stuff: 'page',
  person: 'person',
};
const whatIs = (f: DocFile): string =>
  f.kind === 'health' ? 'Health record' : f.kind === 'other' ? fileType(f.mime) : KIND_NAME[f.kind as FileKind];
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
  /** The folders it is in, from the top. */
  up: string[];
  total: number;
  path: string;
  kids: boolean;
  /** It is an item's own, or one is in it. */
  items: boolean;
}
/** Every folder below one, each followed by what is in it. */
function nodesOf(folders: DocFolder[], top: string | null): Node[] {
  const under = Map.groupBy(folders, (f) => f.parentId);
  const walk = (parent: string | null, up: string[], before: string): Node[] =>
    (under.get(parent) ?? []).flatMap((f) => {
      const path = before ? `${before} › ${f.name}` : f.name,
        inside = walk(f.id, [...up, f.id], path);
      return [
        {
          f,
          up,
          path,
          kids: inside.length > 0,
          items: !!f.item || inside.some((n) => n.f.item),
          total: f.files + inside.reduce((a, n) => a + n.f.files, 0),
        },
        ...inside,
      ];
    });
  return walk(top, [], '');
}

const menuItem = (close: () => void) =>
  function item(icon: ReactNode, text: string, then: () => void, bad = false) {
    return (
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
  };
interface BrowserProps {
  /** An item's files. Without one, the whole library. */
  of?: OwnerRef;
  /** The folder that is open, where the page's address says it. Otherwise this keeps it. */
  at?: Place;
  onAt?: (p: Place) => void;
  hint?: string;
  /** Offer a property's papers first when asking what a file is. */
  property?: boolean;
  /** A heading, where it isn't in a tab that says it. */
  title?: string;
  /** Off where the page lists what is linked itself, as a contact's Documents do. */
  showLinked?: boolean;
}
/** Files in their folders, to look through, add to and rearrange: of one item, in any tab, or the whole library. */
export function DocumentBrowser({ title, ...props }: BrowserProps) {
  const { access } = useMe();
  if (access.documents === 'none') return null;
  // Another item's folders are never shown, or added to, while this one's load.
  const body = <Browser key={props.of ? props.of.type + props.of.id : 'all'} {...props} />;
  return title ? (
    <section className="stack">
      <h2>{title}</h2>
      {body}
    </section>
  ) : (
    body
  );
}
function Browser({
  of,
  at: given,
  onAt,
  hint = 'Drop files here, or on a folder',
  property = false,
  showLinked = true,
}: Omit<BrowserProps, 'title'>) {
  const act = useAct(),
    tell = useDo(),
    me = useMe(),
    people = usePeople(),
    can = me.access.documents === 'all',
    ofItem = of ? { for: of } : {},
    { data, error } = useAction('documents.tree', ofItem),
    [kept, keep] = useState<Place>('all'),
    at = given ?? kept,
    [q, setQ] = useState(''),
    search = useSettled(q.trim()),
    [ticked, setTicked] = useState<ReadonlySet<string>>(new Set()),
    [opened, setOpened] = useState<ReadonlySet<string>>(new Set()),
    [dragging, setDragging] = useState<string | null>(null),
    [carrying, setCarrying] = useState<DocFile[]>([]),
    [over, setOver] = useState<{ key: string; zone: Zone } | null>(null),
    [busy, setBusy] = useState(''),
    [picked, setPicked] = useState<string | null>(null),
    [kind, setKind] = useState('other'),
    [open, setOpen] = useState<
      | { do: 'new'; in: string | null }
      | { do: 'rename' | 'delete-folder' | 'move-folder'; f: DocFolder }
      | { do: 'edit' | 'link'; f: DocFile }
      | { do: 'move'; files: DocFile[] }
      | { do: 'delete'; files: DocFile[] }
      | { do: 'leave' | 'enter'; files: DocFile[]; to: string | null }
      | { do: 'library' }
      | null
    >(null),
    pill = useRef<HTMLDivElement>(null);
  const home = data?.home ?? null;
  const nodes = useMemo(() => nodesOf(data?.folders ?? [], home), [data, home]);
  const byId = new Map(nodes.map((n) => [n.f.id, n]));
  /** A folder and those it is in, from the top. */
  const above = (id: string | null): string[] => {
    const n = id ? byId.get(id) : undefined;
    return n ? [...n.up, n.f.id] : [];
  };
  /** Where a drag is. It says so many times a second, and only a change is worth drawing. */
  const hover = (key: string, zone: Zone = 'into') =>
    setOver((o) => (o?.key === key && o.zone === zone ? o : { key, zone }));
  const show = (more: string[]) => setOpened((o) => new Set([...o, ...more]));
  const shownAt = useRef('');
  useEffect(() => {
    const there = byId.has(at) ? at : '';
    if (there && there !== shownAt.current) show(above(there));
    shownAt.current = there;
  }, [at, data]); // oxlint-disable-line react-hooks/exhaustive-deps -- once for each place
  // A closed folder a drag rests on opens.
  const resting = over?.zone === 'into' && !opened.has(over.key) ? over.key : null;
  useEffect(() => {
    if (!resting) return;
    const t = setTimeout(() => show([resting]), OPEN_AFTER);
    return () => clearTimeout(t);
  }, [resting]);
  const place = PLACES.find((p) => p === at),
    listed = useActionPages(
      'documents.list',
      {
        ...ofItem,
        ...(place ? { place: place === 'all' && !showLinked ? 'kept' : place } : { folderId: at }),
        ...(search && { search }),
      },
      (p) => p.files.length,
      { enabled: !!place || byId.has(at) },
    );
  if (!data) return error ? <Problem error={error} /> : <Loading />;

  const here = byId.get(at),
    gone = !here && !place,
    elsewhere = showLinked ? data.elsewhere : 0,
    all = showLinked ? data.all : data.all - data.elsewhere,
    loose = data.loose,
    folderName = (id: string | null) => (id && byId.get(id)?.path) || (of ? 'no folder' : 'Documents');
  const files = gone ? undefined : listed.pages?.flatMap((p) => p.files),
    shown = files ?? [],
    count = search ? shown.length : here ? here.f.files : at === 'loose' ? loose : at === 'elsewhere' ? elsewhere : all;
  const word = search.toLowerCase(),
    subs = search
      ? nodes.filter(
          (n) => (here || at === 'all') && n.f.name.toLowerCase().includes(word) && (!here || n.up.includes(at)),
        )
      : here
        ? nodes.filter((n) => n.f.parentId === at)
        : [];
  // What is only shown here is moved and deleted where it is kept.
  const mine = shown.filter((f) => !f.linked),
    chosen = mine.filter((f) => ticked.has(f.id));
  const section = here?.f.root ?? null;
  const target = picked !== null && (picked === '' || byId.has(picked)) ? picked : here && !section ? at : '';
  /** The item whose folder this is, or is in. */
  const itemOf = (id: string | null) =>
    above(id)
      .map((x) => byId.get(x)!.f.item)
      .findLast((x) => !!x) ?? null;
  /** Whose Health folder it is in: a file there is their health record. */
  const healthOf = (id: string | null): string | null => {
    const item = itemOf(id);
    return item?.type === 'health' ? item.id : null;
  };

  const go = (p: Place) => {
    setPicked(null);
    setTicked(new Set());
    setQ('');
    keep(p);
    onAt?.(p);
  };
  const move = async (list: DocFile[], to: string | null, sure = false) => {
    // Out of a person's Health folder, a file forgets which visits and results it was about.
    const from = list.map((f) => healthOf(f.folderId)).find((x) => x && x !== healthOf(to));
    if (from && !sure) {
      setOpen({ do: 'leave', files: list, to });
      return;
    }
    // Into one, it is no longer a warranty or a manual, and has no day it expires.
    if (!sure && healthOf(to) && list.some((f) => f.kind !== 'health' && (f.kind !== 'other' || f.expiresOn))) {
      setOpen({ do: 'enter', files: list, to });
      return;
    }
    const ids = list.filter((f) => f.folderId !== (to ?? home)).map((f) => f.id);
    if (!ids.length) return;
    try {
      for (let n = 0; n < ids.length; n += AT_ONCE)
        await call('documents.move', { ids: ids.slice(n, n + AT_ONCE), folderId: to ?? home });
      const what = ids.length === 1 ? 'File' : plural(ids.length, 'file');
      toast(
        of && !to
          ? `${what} moved out of ${ids.length === 1 ? 'its folder' : 'their folders'}`
          : `${what} moved to ${folderName(to)}`,
      );
      setTicked(new Set());
    } catch (e) {
      errorToast(e);
    }
    await refresh();
  };
  const remove = async (list: DocFile[]) => {
    let done = 0;
    try {
      for (const f of list) {
        await call('documents.delete', { id: f.id });
        done++;
      }
      toast(list.length === 1 ? 'File deleted' : `${list.length} files deleted`);
    } catch (e) {
      if (done) toast(`${done} of ${list.length} files deleted`);
      errorToast(e);
    }
    await refresh();
  };
  const moveFolder = (id: string, to: { parent: string | null; before?: string | null }) => {
    if (to.parent) show([to.parent]);
    return tell('documents.move_folder', {
      id,
      parentId: to.parent ?? home,
      ...(to.before === undefined ? {} : { before: to.before }),
    });
  };
  const upload = async (list: Iterable<File>, to: string | null) => {
    const done = await uploadAll(
      list,
      { ...(healthOf(to) ? {} : { kind }), ...(to ? { folderId: to } : of ? { for: of } : {}) },
      (f) => setBusy(`Adding ${f.name}…`),
    );
    setBusy('');
    if (done) {
      toast(`${done === 1 ? 'File' : plural(done, 'file')} added${of && !to ? '' : ` to ${folderName(to)}`}`);
      await refresh();
    }
  };
  /** The section of the library a folder is in, which an item's own folder never leaves. */
  const sectionOf = (id: string | null) => above(id)[0];
  const mayGo = (id: string, parent: string | null): boolean => {
    const f = byId.get(id)?.f,
      p = parent ? byId.get(parent)?.f : null;
    if (!f || f.root || parent === id || above(parent).includes(id)) return false;
    // Health folders stay with their person, and nothing else goes in one.
    if (f.item?.type === 'health' || p?.root === 'health' || healthOf(id) !== healthOf(parent)) return false;
    return (
      !byId.get(id)!.items ||
      (!!p && !p.item && sectionOf(parent) === sectionOf(id) && !above(parent).some((x) => byId.get(x)?.f.item))
    );
  };
  /** The folders next to one that people put in order, itself included. */
  const beside = (f: DocFolder) => nodes.filter((n) => n.f.parentId === f.parentId && !n.f.root && !n.f.item);
  /** The folder it is in, or none at the top. */
  const parentOf = (f: DocFolder) => (f.parentId === home ? null : f.parentId);
  const placeOf = (key: string, zone: Zone): { parent: string | null; before?: string | null } | null => {
    if (!dragging) return null;
    if (key === 'loose') return mayGo(dragging, null) && parentOf(byId.get(dragging)!.f) ? { parent: null } : null;
    const on = byId.get(key)?.f;
    if (!on || key === dragging) return null;
    if (zone === 'into') return mayGo(dragging, key) && byId.get(dragging)?.f.parentId !== key ? { parent: key } : null;
    const parent = parentOf(on);
    if (!mayGo(dragging, parent)) return null;
    const from = byId.get(dragging)!.f;
    // An item's folder keeps the app's order, wherever it is.
    if (from.item) return from.parentId === on.parentId ? null : { parent };
    const row = beside(on).filter((n) => n.f.id !== dragging);
    return { parent, before: zone === 'before' ? key : (row[row.findIndex((n) => n.f.id === key) + 1]?.f.id ?? null) };
  };
  /** Whether files can go there: a section holds folders, never a file. */
  const mayHold = (to: string | null): boolean => !(to && byId.get(to)?.f.root);
  /** A list of files, not a place to put one. */
  const isList = (key: string) => key === 'all' || key === 'elsewhere';
  const takes = (key: string, what: 'files' | 'upload') =>
    !isList(key) &&
    // Files from another window aren't known here.
    (what === 'upload' || carrying.length > 0) &&
    mayHold(key === 'loose' ? null : key);
  /** What isn't a folder leaves a file from the computer to the page, which puts it in the folder chosen there. */
  const passes = (key: string, what: string) => what === 'upload' && isList(key);
  const dropOn = (key: string) =>
    can && {
      onDragOver: (e: DragEvent) => {
        const what = carried(e);
        if (!what || passes(key, what)) return;
        e.stopPropagation();
        let zone: Zone = what === 'folder' && byId.has(key) ? zoneOf(e) : 'into';
        if (what === 'folder' && (byId.get(key)?.f.root || byId.get(key)?.f.item)) zone = 'into';
        if (what === 'folder' ? !placeOf(key, zone) : !takes(key, what)) {
          if (what === 'upload') e.preventDefault();
          // A closed section still opens, to reach what is in it.
          if (byId.has(key) && what !== 'folder') hover(key);
          else setOver(null);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = what === 'upload' ? 'copy' : 'move';
        hover(key, zone);
      },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null))
          setOver((o) => (o?.key === key ? null : o));
      },
      onDrop: (e: DragEvent) => {
        const what = carried(e);
        if (!what || passes(key, what)) return;
        e.preventDefault();
        e.stopPropagation();
        const zone = over?.key === key ? over.zone : 'into';
        setOver(null);
        const to = key === 'loose' ? null : key;
        if (what === 'folder') {
          const p = placeOf(key, zone);
          if (dragging && p) void moveFolder(dragging, p);
          setDragging(null);
        } else if (!takes(key, what)) {
          if (what === 'upload') toast('Open an item, or one of your own folders, to add a file there.', { bad: true });
        } else if (what === 'files') {
          void move(carrying, to);
          setCarrying([]);
        } else void upload([...e.dataTransfer.files], to);
      },
    };
  const mark = (key: string) =>
    over?.key !== key || (!dragging && !takes(key, carrying.length ? 'files' : 'upload')) ? '' : `drop-${over.zone}`;
  const dragFolder = (f: DocFolder) =>
    can &&
    !f.root &&
    f.item?.type !== 'health' && {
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
  const newFolder = can && section !== 'health' && (
    <button type="button" className="link" onClick={() => setOpen({ do: 'new', in: here ? at : null })}>
      <FolderPlus aria-hidden />
      New folder
    </button>
  );
  const folderMenu = (f: DocFolder) =>
    !can || f.root === 'health' ? null : (
      <Menu label={`${f.name}: more`} className="icon-btn slim" button={<MoreHorizontal aria-hidden />}>
        {(close) => {
          const item = menuItem(close),
            row = f.root || f.item ? [] : beside(f).map((n) => n.f.id),
            n = row.indexOf(f.id),
            put = (before: string | null) => () => void moveFolder(f.id, { parent: parentOf(f), before });
          return (
            <>
              {n > 0 && item(<ArrowUp aria-hidden />, 'Move up', put(row[n - 1]!))}
              {n >= 0 && n < row.length - 1 && item(<ArrowDown aria-hidden />, 'Move down', put(row[n + 2] ?? null))}
              {item(<FolderPlus aria-hidden />, 'New folder in it', () => setOpen({ do: 'new', in: f.id }))}
              {!f.root &&
                f.item?.type !== 'health' &&
                item(<FolderInput aria-hidden />, 'Move to…', () => setOpen({ do: 'move-folder', f }))}
              {!f.root && !f.item && item(<Pencil aria-hidden />, 'Rename', () => setOpen({ do: 'rename', f }))}
              {!f.root &&
                !f.item &&
                item(<Trash2 aria-hidden />, 'Delete folder', () => setOpen({ do: 'delete-folder', f }), true)}
            </>
          );
        }}
      </Menu>
    );
  const unlink = (f: DocFile, from: OwnerRef) => tell('documents.unlink', { id: f.id, from }, 'Link removed');
  const fileMenu = (f: DocFile) => (
    <Menu label={`${f.name}: more`} className="icon-btn slim" button={<MoreHorizontal aria-hidden />}>
      {(close) => {
        const item = menuItem(close);
        return (
          <>
            {item(<Pencil aria-hidden />, 'Edit details', () => setOpen({ do: 'edit', f }))}
            {!f.linked && item(<FolderInput aria-hidden />, 'Move to…', () => setOpen({ do: 'move', files: [f] }))}
            {item(<Link2 aria-hidden />, 'Show on another item', () => setOpen({ do: 'link', f }))}
            {f.linked && of
              ? item(<Link2Off aria-hidden />, 'Stop showing it here', () => void unlink(f, of))
              : item(<Trash2 aria-hidden />, 'Delete', () => setOpen({ do: 'delete', files: [f] }), true)}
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
      style={{ paddingLeft: `calc(${n?.up.length ?? 0} * 16px)` }}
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
      {(n && folderMenu(n.f)) || <span className="no-menu" />}
    </li>
  );
  const seen = nodes.filter((n) => n.up.every((x) => opened.has(x)));
  const choices: [string, string][] = [
    ['', of ? 'No folder' : 'Documents, in no folder'],
    ...nodes.filter((n) => !n.f.root).map((n) => [n.f.id, n.path] as [string, string]),
  ];
  const everything = of ? 'All files' : 'All documents';
  const heading = search
    ? 'Search'
    : (here?.f.name ?? (at === 'loose' ? 'Not in a folder' : at === 'elsewhere' ? 'Kept elsewhere' : everything));
  const tickAll = mine.length > 0 && chosen.length === mine.length;
  const whole = of ? null : itemOf(here ? at : null),
    called = whole && CALLED[whole.type],
    health = healthOf(target);
  /** Where what is in a folder that is deleted goes. */
  const into = open?.do === 'delete-folder' ? byId.get(byId.get(open.f.id)?.up.at(-1) ?? '')?.f : undefined;
  const openItem =
    whole?.type === 'health' ? (
      <Link className="btn" to={`/healthcare/documents?p=${whole.id}`}>
        Open in Healthcare
      </Link>
    ) : whole && called ? (
      <Link className="btn" to={pathOf(whole.type, whole.id)}>
        Open the {called}
      </Link>
    ) : null;
  return (
    <div
      className="docs-in"
      onDragOver={(e) => {
        if (!can || carried(e) !== 'upload') return;
        e.preventDefault();
        hover('page');
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) setOver(null);
      }}
      onDrop={(e) => {
        if (!can || carried(e) !== 'upload') return;
        e.preventDefault();
        setOver(null);
        void upload([...e.dataTransfer.files], target || null);
      }}
    >
      <div className="docs">
        <aside>
          <nav className="card tree" aria-label="Folders">
            <ul>
              {row('all', everything, all, <Files aria-hidden />)}
              {row('loose', 'Not in a folder', loose, <Inbox aria-hidden />)}
              {seen.map((n) => row(n.f.id, n.f.name, n.total, iconOf(n.f, at === n.f.id), n))}
              {elsewhere > 0 && row('elsewhere', 'Kept elsewhere', elsewhere, <Link2 aria-hidden />)}
            </ul>
            {newFolder}
          </nav>
          {can && (
            <section className="card pad stack sm">
              <h2>Add files</h2>
              {section === 'family' && (
                <div className="stack sm">
                  <p className="muted">A person’s papers go in their own folder.</p>
                  {people.map((p) => (
                    <Link key={p.id} className="btn" to={`/family/${p.id}`}>
                      {p.name}
                    </Link>
                  ))}
                </div>
              )}
              <div className="field">
                <span className="label">Folder</span>
                <Choose
                  label="Folder the files go in"
                  value={target}
                  onChange={(v) => setPicked(v)}
                  options={choices}
                />
              </div>
              {health ? (
                <p className="muted">
                  Files added here are health records, and show on the person’s Healthcare page too.
                </p>
              ) : (
                <div className="field">
                  <span className="label">What they are</span>
                  <Choose label="What the files are" value={kind} onChange={setKind} options={kindOptions(property)} />
                </div>
              )}
              <DropArea
                over={over?.key === 'page'}
                text={busy || hint}
                busy={!!busy}
                onFiles={(list) => void upload(list, target || null)}
              />
              {of && showLinked && (
                <button type="button" className="link" onClick={() => setOpen({ do: 'library' })}>
                  <Library aria-hidden />
                  Add one already in Documents
                </button>
              )}
              {home && (
                <Link className="link" to={`/documents/${home}`}>
                  <FolderOpen aria-hidden />
                  Open its folder in Documents
                </Link>
              )}
            </section>
          )}
        </aside>
        <div className="stack sm">
          <div className="docs-pick">
            <Choose
              label="Folder"
              value={at}
              onChange={go}
              options={[
                ['all', `${everything} (${all})`],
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
                <button type="button" className="btn" onClick={() => setOpen({ do: 'move', files: chosen })}>
                  <FolderInput aria-hidden />
                  Move to…
                </button>
                <button type="button" className="btn" onClick={() => setOpen({ do: 'delete', files: chosen })}>
                  <Trash2 aria-hidden />
                  Delete
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Choose none"
                  onClick={() => setTicked(new Set())}
                >
                  <X aria-hidden />
                </button>
              </div>
            ) : (
              <div className="grow">
                {here && here.up.length > 0 && (
                  <nav aria-label="Folders above" className="meta">
                    {here.up.map((x) => (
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
                  {heading}{' '}
                  <span className="meta">
                    {plural(count, 'file')}
                    {search && listed.more && ' so far'}
                  </span>
                </h2>
              </div>
            )}
            {openItem}
            <SearchBox label={here ? `Search ${here.f.name}` : 'Search by name'} value={q} onChange={setQ} />
          </div>
          <div className="card" inert={listed.stale}>
            {gone ? (
              <Empty icon={FolderIcon} title="That folder isn’t here any more">
                <button type="button" className="link" onClick={() => go('all')}>
                  {everything}
                </button>
              </Empty>
            ) : !files ? (
              listed.error ? (
                <Problem error={listed.error} />
              ) : (
                <Loading />
              )
            ) : shown.length + subs.length ? (
              <table className={`docs-table ${can ? 'ticks' : ''}`}>
                <thead>
                  <tr>
                    {can && (
                      <th>
                        <label className="tick-box">
                          <input
                            type="checkbox"
                            disabled={!mine.length}
                            aria-label="Choose every file shown"
                            checked={tickAll}
                            onChange={() => setTicked(tickAll ? new Set() : new Set(mine.map((f) => f.id)))}
                          />
                        </label>
                      </th>
                    )}
                    <th>Name</th>
                    <th className="k">What it is</th>
                    <th className="w">Folder</th>
                    <th className="d">Added</th>
                    <th className="s num">Size</th>
                    {can && (
                      <th>
                        <span className="sr">Change</span>
                      </th>
                    )}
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
                      {can && <td aria-label="Not a file" />}
                      <td className="lead" aria-label={n.f.name}>
                        <button type="button" className="doc-name" onClick={() => go(n.f.id)}>
                          <span className="tile sm t-amber">{iconOf(n.f)}</span>
                          <span>
                            <span className="title">{n.f.name}</span>
                            {search && n.path !== n.f.name && <span className="meta">{n.path}</span>}
                          </span>
                        </button>
                      </td>
                      <td className="k muted">Folder</td>
                      <td className="w" aria-label="None" />
                      <td className="d muted">{plural(n.total, 'file')}</td>
                      <td className="s" aria-label="None" />
                      {can && <td aria-label="Change">{folderMenu(n.f)}</td>}
                    </tr>
                  ))}
                  {shown.map((f) => {
                    const I = KIND_ICON[f.kind] ?? KIND_ICON['other']!,
                      more = f.expiresOn && `Expires ${fullDate(f.expiresOn)}`,
                      movable = can && !f.linked,
                      inFolder = !f.linked && f.folderId !== at && byId.get(f.folderId ?? '')?.f.name;
                    return (
                      <tr
                        key={f.id}
                        className={ticked.has(f.id) ? 'on' : ''}
                        draggable={movable}
                        onDragStart={(e) => {
                          const files = ticked.has(f.id) ? chosen : [f];
                          setCarrying(files);
                          e.dataTransfer.setData(FILES, files.map((x) => x.id).join(','));
                          e.dataTransfer.effectAllowed = 'move';
                          pill.current!.textContent = files.length === 1 ? f.name : `${files.length} files`;
                          e.dataTransfer.setDragImage(pill.current!, -8, 12);
                        }}
                        onDragEnd={() => {
                          setCarrying([]);
                          setOver(null);
                        }}
                      >
                        {can && (
                          <td aria-label={movable ? undefined : 'Kept elsewhere'}>
                            {movable && (
                              <label className="tick-box">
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
                              </label>
                            )}
                          </td>
                        )}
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
                                {[whatIs(f), added(f), fileSize(f.sizeBytes).replace(' ', '\u00a0')].join(' · ')}
                              </span>
                              {more && <span className="meta">{more}</span>}
                              {inFolder && <span className="meta where">In {inFolder}</span>}
                            </span>
                          </a>

                          {f.linked && f.home && (
                            <Link className="meta link filed" to={`/documents/${f.home.id}`}>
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
                                  {...(can ? { onRemove: () => void unlink(f, { type: l.type, id: l.id }) } : {})}
                                />
                              ))}
                            </span>
                          )}
                        </td>
                        <td className="k muted">{whatIs(f)}</td>
                        <td className="w muted">
                          {inFolder && (
                            <button type="button" className="crumb" title={inFolder} onClick={() => go(f.folderId!)}>
                              {inFolder}
                            </button>
                          )}
                        </td>
                        <td className="d muted" title={f.addedBy ? `Added by ${f.addedBy}` : undefined}>
                          {added(f)}
                        </td>
                        <td className="s num muted">{fileSize(f.sizeBytes)}</td>
                        {can && <td>{fileMenu(f)}</td>}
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
                    : can && 'Add files, or move some here from another folder.')}
              </Empty>
            )}
          </div>
          <ShowMore more={gone ? undefined : listed.more} />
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
              name: String(v['name']),
              ...(open.in ? { parentId: open.in } : ofItem),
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
          onSubmit={(v) => act('documents.rename_folder', { id: open.f.id, name: String(v['name']) })}
        />
      )}
      {open?.do === 'edit' && (
        <EditFile
          f={open.f}
          property={property}
          onClose={() => setOpen(null)}
          intro={
            <span className="meta">
              Added {added(open.f)}
              {open.f.addedBy && ` by ${open.f.addedBy}`}
            </span>
          }
        />
      )}
      {open?.do === 'link' && <LinkFile f={open.f} onClose={() => setOpen(null)} />}
      {(open?.do === 'move' || open?.do === 'move-folder') && (
        <FindWindow
          title={
            open.do === 'move'
              ? `Move ${open.files.length === 1 ? open.files[0]!.name : plural(open.files.length, 'file')}`
              : `Move ${open.f.name}`
          }
          label="Search folders"
          options={[
            ...(open.do === 'move' || (mayGo(open.f.id, null) && parentOf(open.f))
              ? [{ id: '-', name: of ? 'No folder' : 'Documents, in no folder' }]
              : []),
            ...nodes
              .filter((n) =>
                open.do === 'move' ? mayHold(n.f.id) : n.f.id !== open.f.parentId && mayGo(open.f.id, n.f.id),
              )
              .map((n) => ({ id: n.f.id, name: n.path })),
          ]}
          onPick={(c) => {
            const to = byId.has(c.id) ? c.id : null;
            setOpen(null);
            void (open.do === 'move' ? move(open.files, to) : moveFolder(open.f.id, { parent: to }));
          }}
          onClose={() => setOpen(null)}
        />
      )}
      {open?.do === 'leave' && (
        <Confirm
          title="Move out of Health"
          action="Move"
          onClose={() => setOpen(null)}
          onConfirm={() => move(open.files, open.to, true)}
        >
          {open.files.length === 1 ? 'It stops' : 'They stop'} being a health record of this person, and the links to
          their visits and results are removed.
        </Confirm>
      )}
      {open?.do === 'enter' && (
        <Confirm
          title="Move into Health"
          action="Move"
          onClose={() => setOpen(null)}
          onConfirm={() => move(open.files, open.to, true)}
        >
          {open.files.length === 1 ? 'It becomes a health record' : 'They become health records'} of this person. What
          kind of file{' '}
          {open.files.length === 1 ? 'it was, and the day it expires, are' : 'each was, and the day it expires, are'}{' '}
          removed.
        </Confirm>
      )}
      {open?.do === 'delete' && (
        <Confirm
          title={open.files.length === 1 ? 'Delete this file' : `Delete ${open.files.length} files`}
          action="Delete"
          onClose={() => setOpen(null)}
          onConfirm={() => remove(open.files)}
        >
          {open.files.length === 1
            ? `“${open.files[0]!.name}” is removed for everyone.`
            : 'They are removed for everyone.'}
        </Confirm>
      )}
      {open?.do === 'delete-folder' && (
        <Confirm
          title={`Delete ${open.f.name}`}
          action="Delete folder"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            if (at === open.f.id) go(byId.get(at)?.up.at(-1) ?? 'all');
            await tell('documents.delete_folder', { id: open.f.id }, 'Folder deleted');
          }}
        >
          {/* A section of the app holds folders, never a file. */}
          {into?.root
            ? `No file is deleted. The files in it are then in no folder, and the folders in it move up to ${into.name}.`
            : `No file is deleted. What is in it moves up to ${into?.name ?? 'the top'}.`}
        </Confirm>
      )}
      {open?.do === 'library' && of && (
        <FindWindow
          title="Add one already in Documents"
          find={filesToLink(of)}
          onPick={(c) => {
            void tell('documents.link', { id: c.id, to: of }, `${c.name} shows here too`);
            setOpen(null);
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

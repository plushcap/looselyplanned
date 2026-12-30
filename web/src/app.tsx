import { ago } from './lib/format.ts';
import {
  Bell,
  Calendar,
  Car,
  ChevronDown,
  Download,
  EllipsisVertical,
  FileText,
  HeartPulse,
  House,
  Layers,
  LogOut,
  Map as MapIcon,
  Receipt,
  Search,
  Settings,
  SquareCheck,
  User,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { Area } from '@lp/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Component, Suspense, lazy, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router';
import { call, errorText, useAction, useDo, useMe, useSessionQuery, type SignedIn } from './lib/api.ts';
import { badge, keepPush, useInstall } from './lib/device.ts';
import { signOut } from './lib/offline.ts';
import { Menu } from './panes.tsx';
import { Gate, ReauthHost, SecuritySetup } from './pages/sign-in.tsx';
import { Avatar, Empty, Loading, Modal, Problem, Toasts, askToLog, toast } from './ui.tsx';
import { Home } from './pages/home.tsx';
import { Tasks } from './pages/tasks.tsx';

const CalendarPage = lazy(() => import('./pages/calendar.tsx')),
  Projects = lazy(() => import('./pages/projects.tsx')),
  Trips = lazy(() => import('./pages/trips.tsx')),
  Purchases = lazy(() => import('./pages/purchases.tsx')),
  Autos = lazy(() => import('./pages/autos.tsx')),
  LogAfter = lazy(() => import('./pages/auto-jobs.tsx').then((m) => ({ default: m.LogAfter }))),
  Health = lazy(() => import('./pages/health.tsx'));
const Contacts = lazy(() => import('./pages/contacts.tsx')),
  Documents = lazy(() => import('./pages/documents.tsx')),
  Family = lazy(() => import('./pages/family.tsx')),
  SettingsPage = lazy(() => import('./pages/settings.tsx'));
const SearchPage = lazy(() => import('./pages/search.tsx')),
  Authorize = lazy(() => import('./pages/authorize.tsx'));

export function Mark() {
  const id = useId();
  return (
    <svg viewBox="10 0 50 64" aria-hidden>
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="36" y1="58" x2="54" y2="22">
          <stop className="mark-a" offset="0" />
          <stop className="mark-b" offset="0.45" />
          <stop className="mark-c" offset="1" />
        </linearGradient>
      </defs>
      <g fill="none" strokeWidth="7" strokeLinecap="round">
        <path className="mark-l" d="M16 6 V40 a10 10 0 0 0 10 10" />
        <path d="M36 58 V31" stroke={`url(#${id})`} />
        <circle cx="45" cy="31" r="9" stroke={`url(#${id})`} />
      </g>
    </svg>
  );
}
export const Brand = () => (
  <span className="brand">
    <Mark />
    <span>
      Loosely <b>Planned</b>
    </span>
  </span>
);

interface NavItem {
  to: string;
  name: string;
  icon: LucideIcon;
  areas?: Area[];
}
const NAV: NavItem[] = [
  { to: '/', name: 'Home', icon: House },
  { to: '/calendar', name: 'Calendar', icon: Calendar },
  { to: '/tasks', name: 'Tasks', icon: SquareCheck, areas: ['tasks'] },
  { to: '/projects', name: 'Projects', icon: Layers, areas: ['projects'] },
  { to: '/trips', name: 'Trips', icon: MapIcon, areas: ['trips'] },
  { to: '/purchases', name: 'Purchases', icon: Receipt, areas: ['purchases'] },
  { to: '/autos', name: 'Autos', icon: Car, areas: ['autos'] },
  { to: '/contacts', name: 'Contacts', icon: Users, areas: ['shared_contacts', 'private_contacts'] },
  { to: '/documents', name: 'Documents', icon: FileText, areas: ['documents'] },
  { to: '/family', name: 'Family', icon: User, areas: ['family'] },
  { to: '/wellness', name: 'Health', icon: HeartPulse, areas: ['health'] },
  { to: '/settings', name: 'Settings', icon: Settings },
];
const navFor = (me: SignedIn): NavItem[] => NAV.filter((n) => !n.areas || n.areas.some((a) => me.access[a] !== 'none'));

function applyTheme(theme: string): void {
  if (theme === 'system') delete document.documentElement.dataset['theme'];
  else document.documentElement.dataset['theme'] = theme;
  try {
    if (theme === 'system') localStorage.removeItem('lp-theme');
    else localStorage.setItem('lp-theme', theme);
  } catch {
    /* Storage is off: the choice still comes from the account. */
  }
}
class Boundary extends Component<{ children: ReactNode }, { error: unknown }> {
  override state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    return this.state.error ? (
      <div className="stack">
        <Problem error={new Error('This page could not be shown. Reload to try again.')} />
        <button type="button" className="btn" onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}
function SearchForm() {
  const [params] = useSearchParams(),
    go = useNavigate(),
    { pathname } = useLocation(),
    [q, setQ] = useState('');
  useEffect(() => {
    setQ(pathname === '/search' ? (params.get('q') ?? '') : '');
  }, [pathname, params]);
  return (
    <form
      role="search"
      className="only-wide"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (q.trim()) void go(`/search?q=${encodeURIComponent(q.trim())}`);
      }}
    >
      <label className="search">
        <span className="sr">Search everything</span>
        <Search aria-hidden />
        <input
          className="input"
          type="search"
          placeholder="Search tasks, projects, trips, contacts, documents"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </label>
    </form>
  );
}
/** Opened from a phone's notification: that notice has been read, and the address goes back to the page's own. */
function useOpenedNotice(): void {
  const [params, setParams] = useSearchParams(),
    client = useQueryClient(),
    notice = params.get('notice');
  useEffect(() => {
    if (!notice) return;
    setParams(
      (now) => {
        now.delete('notice');
        return now;
      },
      { replace: true },
    );
    void call('notifications.mark_read', { ids: [notice] })
      .then(() => client.invalidateQueries({ queryKey: ['notifications.list'] }))
      .catch(() => undefined);
  }, [notice, setParams, client]);
}
/** A notification tapped while the app is open: the service worker says where it leads. */
function useNotificationTaps(): void {
  const go = useNavigate();
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const opened = ({ data }: MessageEvent<{ open?: string }>): void => {
      if (!data.open) return;
      // A form is open: what is typed in it matters more, and the notice stays unread.
      if (document.querySelector('dialog[open]')) {
        toast('Finish here first. What you tapped is in Notifications.');
        return;
      }
      const { pathname, search } = new URL(data.open);
      void go(pathname + search);
    };
    navigator.serviceWorker.addEventListener('message', opened);
    return () => navigator.serviceWorker.removeEventListener('message', opened);
  }, [go]);
}
/** The newest notices, asked for when the menu opens. */
function Notices({ close, waiting }: { close: () => void; waiting: number }) {
  const { data, error } = useAction('notifications.list', { limit: 6 }),
    go = useDo(),
    nav = useNavigate();
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  return (
    <>
      {data.notifications.map((n) => (
        <button
          type="button"
          className="menu-item"
          key={n.id}
          onClick={() => {
            close();
            if (!n.readAt) void go('notifications.mark_read', { ids: [n.id] });
            void nav(n.link || '/notifications');
          }}
        >
          <span className="grow">
            <span className={n.readAt ? '' : 'strong'}>{n.title}</span>
            <span className="meta">{[n.body, ago(n.createdAt)].filter(Boolean).join(' · ')}</span>
          </span>
          {!n.readAt && <span className="sr">New</span>}
        </button>
      ))}
      {!data.notifications.length && !waiting && <p className="menu-item muted">Nothing yet.</p>}
    </>
  );
}
const BellMenu = ({ dot, waiting }: { dot: number; waiting: number }) => (
  <Menu
    label={dot ? `Notifications, ${dot} new` : 'Notifications'}
    className="icon-btn"
    button={
      <>
        <Bell aria-hidden />
        {dot > 0 && (
          <span className="dot" aria-hidden>
            {dot > 99 ? '99+' : dot}
          </span>
        )}
      </>
    }
  >
    {(close) => (
      <>
        <h2>Notifications</h2>
        {waiting > 0 && (
          <Link className="menu-item strong" to="/notifications" onClick={close}>
            {waiting === 1 ? 'An agent is waiting on you' : `Agents are waiting on you for ${waiting} things`}
          </Link>
        )}
        <Notices close={close} waiting={waiting} />
        <Link className="menu-item link" to="/notifications" onClick={close}>
          See all notifications
        </Link>
      </>
    )}
  </Menu>
);
const ProfileMenu = ({ me }: { me: SignedIn }) => (
  <Menu
    label={`${me.member.name}, your account`}
    className="profile"
    button={
      <>
        <Avatar name={me.member.name} tint={me.member.tint} size="md" />
        <span className="strong">{me.member.name}</span>
        <ChevronDown aria-hidden />
      </>
    }
  >
    {(close) => (
      <>
        <Link className="menu-item" to="/settings/account" onClick={close}>
          <User aria-hidden />
          Your account
        </Link>
        {me.member.role !== 'kid' && (
          <Link className="menu-item" to="/settings" onClick={close}>
            <Settings aria-hidden />
            Settings
          </Link>
        )}
        <button
          type="button"
          className="menu-item"
          onClick={() =>
            void signOut().catch((e: unknown) => toast(`You’re still signed in. ${errorText(e)}`, { bad: true }))
          }
        >
          <LogOut aria-hidden />
          Sign out
        </button>
      </>
    )}
  </Menu>
);
/** A task for a car's job was ticked: ask what was done, over whatever page it was ticked on. */
function LogHost() {
  const [job, setJob] = useState<{ autoId: string; jobId: string } | null>(null);
  useEffect(() => {
    askToLog.open = setJob;
    return () => {
      delete askToLog.open;
    };
  }, []);
  return (
    job && (
      <Suspense>
        <LogAfter {...job} onClose={() => setJob(null)} />
      </Suspense>
    )
  );
}
function Shell({ me }: { me: SignedIn }) {
  const { pathname } = useLocation(),
    main = useRef<HTMLElement>(null),
    first = useRef(true),
    [more, setMore] = useState(false);
  const items = navFor(me),
    tabs = items.filter((n) => ['/', '/tasks', '/projects', '/trips'].includes(n.to)),
    rest = items.filter((n) => !tabs.includes(n));
  const notices = useAction('notifications.list', { limit: 1 }).data,
    unread = notices?.unread ?? 0,
    waiting = useAction('approvals.list', {}).data?.length ?? 0,
    dot = unread + waiting,
    installable = !['installed', 'none'].includes(useInstall());
  useOpenedNotice();
  useNotificationTaps();
  useEffect(() => {
    if (notices) badge(notices.unread);
  }, [notices]);
  useEffect(() => {
    if (!me.savedAt) void keepPush().catch(() => undefined);
  }, [me.member.id, me.savedAt]);
  const section = pathname.split('/')[1];
  // A new page starts at its top, with the keyboard there too.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
    setMore(false);
  }, [section]);
  const bell = (
    <Link
      to="/notifications"
      className="icon-btn only-phone"
      aria-label={dot ? `Notifications, ${dot} new` : 'Notifications'}
    >
      <Bell aria-hidden />
      {dot > 0 && (
        <span className="dot" aria-hidden>
          {dot > 99 ? '99+' : dot}
        </span>
      )}
    </Link>
  );
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to the page
      </a>
      <header className="header">
        <Link to="/" className="only-phone" aria-label="Loosely Planned, home">
          <Brand />
        </Link>
        <SearchForm />
        <div className="row header-end">
          <Link to="/search" className="icon-btn only-phone" aria-label="Search">
            <Search aria-hidden />
          </Link>
          {bell}
          <Link to="/settings/account" className="row only-phone" style={{ minHeight: 44 }}>
            <Avatar name={me.member.name} tint={me.member.tint} size="md" />
            <span className="sr">, your account</span>
          </Link>
          <div className="row only-wide">
            <BellMenu dot={dot} waiting={waiting} />
            <ProfileMenu me={me} />
          </div>
        </div>
      </header>
      <div className="frame">
        <nav className="sidebar" aria-label="Main">
          <Link to="/" className="home" aria-label="Loosely Planned, home">
            <Mark />
          </Link>
          {items.map(({ to, name, icon: I }) => (
            <NavLink key={to} to={to} end={to === '/'}>
              <I aria-hidden />
              {name}
            </NavLink>
          ))}
        </nav>
        <main id="main" ref={main} tabIndex={-1}>
          <div className="content">
            {me.savedAt && (
              <p className="note" role="status">
                You’re offline. This is what was open here {ago(new Date(me.savedAt).toISOString()).toLowerCase()}, and
                changes have to wait.
              </p>
            )}
            <Boundary key={section}>
              <Suspense fallback={<Loading />}>
                <Routes>
                  <Route path="/" element={<Home />} />
                  <Route path="/calendar" element={<CalendarPage />} />
                  <Route path="/tasks/:id?" element={<Tasks />} />
                  <Route path="/projects/:id?" element={<Projects />} />
                  <Route path="/trips/:id?" element={<Trips />} />
                  <Route path="/purchases/:id?" element={<Purchases />} />
                  <Route path="/autos/:id?/:tab?/:part?" element={<Autos />} />
                  <Route path="/contacts/:id?" element={<Contacts />} />
                  <Route path="/documents/:id?" element={<Documents />} />
                  <Route path="/family/:id?" element={<Family />} />
                  <Route path="/wellness/:tab?/:id?" element={<Health />} />
                  <Route path="/settings/:tab?" element={<SettingsPage />} />
                  <Route path="/search" element={<SearchPage />} />
                  <Route path="/approvals" element={<Navigate replace to="/notifications" />} />
                  <Route path="/notifications" element={<SettingsPage notices />} />
                  <Route
                    path="*"
                    element={
                      <Empty icon={Search} title="There is nothing here">
                        <Link className="link" to="/">
                          Go home
                        </Link>
                      </Empty>
                    }
                  />
                </Routes>
              </Suspense>
            </Boundary>
          </div>
        </main>
      </div>
      <nav className="tabs" aria-label="Main">
        {tabs.map(({ to, name, icon: I }) => (
          <NavLink key={to} to={to} end={to === '/'}>
            <span className="pill">
              <I aria-hidden />
            </span>
            {name}
          </NavLink>
        ))}
        <button
          type="button"
          aria-current={rest.some((r) => pathname.startsWith(r.to)) ? 'page' : undefined}
          aria-haspopup="dialog"
          onClick={() => setMore(true)}
        >
          <span className="pill">
            <EllipsisVertical aria-hidden />
          </span>
          More
        </button>
      </nav>
      <LogHost />
      {more && (
        <Modal title="More" narrow onClose={() => setMore(false)}>
          <nav className="list" aria-label="More">
            {rest.map(({ to, name, icon: I }) => (
              <Link key={to} to={to} className="item" onClick={() => setMore(false)}>
                <I aria-hidden />
                <span className="title grow">{name}</span>
              </Link>
            ))}
            {installable && (
              <Link to="/notifications" className="item" onClick={() => setMore(false)}>
                <Download aria-hidden />
                <span className="title grow">Install the app</span>
              </Link>
            )}
          </nav>
        </Modal>
      )}
    </div>
  );
}
export function App() {
  const { data, error } = useSessionQuery(),
    { pathname } = useLocation();
  const theme = data?.signedIn ? data.member.theme : null;
  useEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);
  let page: ReactNode;
  if (!data)
    page = (
      <div className="gate">
        <div>
          {error ? (
            <>
              <Problem error={error} />
              <button type="button" className="btn" onClick={() => location.reload()}>
                Try again
              </button>
            </>
          ) : (
            <Loading />
          )}
        </div>
      </div>
    );
  else if (!data.signedIn) page = <Gate session={data} />;
  else if (data.mfaSetupRequired) page = <SecuritySetup />;
  else if (pathname === '/oauth/authorize')
    page = (
      <Suspense fallback={<Loading />}>
        <Authorize />
      </Suspense>
    );
  else page = <Shell me={data} />;
  return (
    <>
      {page}
      {data?.signedIn && <ReauthHost />}
      <Toasts />
    </>
  );
}
export const useCanEdit = (area: Area): boolean => {
  const { access } = useMe();
  return access[area] === 'all' || access[area] === 'own';
};

import type { ActionOutput } from '@lp/server/api';
import { menuOrder, PRIORITIES, type AccessLevel } from '@lp/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  Bot,
  Check,
  Copy,
  DatabaseBackup,
  HousePlug,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  Minus,
  Plug,
  Plus,
  Receipt,
  ScrollText,
  Tag,
  TriangleAlert,
  User,
  Users,
  Watch,
  Weight,
  type LucideIcon,
} from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ApiError, errorText, send, useAct, useAction, useDo, useMe } from '../lib/api.ts';
import { ago, moment, plural } from '../lib/format.ts';
import { menuFor } from '../lib/menu.ts';
import { signOutHere } from '../lib/offline.ts';
import {
  Avatar,
  Badge,
  Confirm,
  Empty,
  Form,
  Folder,
  FormDialog,
  Loading,
  Modal,
  PRIORITY,
  PageHead,
  Problem,
  moved,
  Ranked,
  RankedList,
  SectionHead,
  Segmented,
  toast,
  type FieldSpec,
} from '../ui.tsx';
import Backups from './backups.tsx';
import { S3GuidePage } from './s3.tsx';
import { ThisDevice } from './device.tsx';
import EmailSettings, { useEmailStatus } from './email.tsx';
import PurchaseCategories from './purchase-categories.tsx';
import HomeAssistantSettings from './home-assistant.tsx';
import WhoopSettings from './whoop-settings.tsx';
import WithingsSettings from './withings-settings.tsx';
import { ClientAccess, ClientSetup, daysLeft, ENDING_DAYS, NewToken } from './mcp-tokens.tsx';
import { ROLE_NAME } from './family.tsx';
import { Factors, useSecurity } from './sign-in.tsx';

export const copy = (text: string): void => {
  navigator.clipboard.writeText(text).then(
    () => toast('Copied'),
    () => toast('This browser didn’t allow copying.', { bad: true }),
  );
};
const LEVEL: Record<AccessLevel, string> = {
  all: 'Yes',
  view: 'View only',
  own: 'Own only',
  asks: 'Asks an adult',
  none: 'No',
};
type Settings = ActionOutput<'settings.get'>;
type Member = Settings['members'][number];

// ── Roles and agents ─────────────────────────────────────────────────────────────────
function InviteDialog({ member, onClose }: { member: Member; onClose: () => void }) {
  // Someone who already signs in is asked about first: the link would replace how they sign in.
  const [replace, setReplace] = useState(false),
    confirmed = useRef(false);
  const { data, error } = useQuery({
    queryKey: ['invite', member.id, replace],
    queryFn: () =>
      send<{ url: string; expiresAt: string }>('POST', `/members/${member.id}/invite`, { body: { replace } }),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  if (error instanceof ApiError && error.code === 'REPLACES_SIGN_IN' && !replace)
    return (
      <Confirm
        title={`Replace how ${member.name} signs in`}
        action="Make a new invitation"
        onClose={() => {
          if (!confirmed.current) onClose();
        }}
        onConfirm={async () => {
          confirmed.current = true;
          setReplace(true);
        }}
      >
        {member.name} has signed in before. When the new link is used, it replaces their password, passkeys and
        authenticator app, and signs them out everywhere. They’re told, and it goes in the security log.
      </Confirm>
    );
  return (
    <Modal narrow title={`Invite ${member.name}`} onClose={onClose}>
      {error ? (
        <Problem error={error} />
      ) : !data ? (
        <Loading />
      ) : (
        <>
          <p>
            Send this link to {member.name}, by email below or yourself. It works once, until {moment(data.expiresAt)}.
            A new link replaces it.
          </p>
          <p className="note mono">{data.url}</p>
          <div className="dlg-foot">
            <button type="button" className="btn" onClick={() => copy(data.url)}>
              <Copy aria-hidden />
              Copy link
            </button>
          </div>
          <EmailInvite member={member} url={data.url} />
        </>
      )}
    </Modal>
  );
}
/** Sends the invitation just made by email, when the Owner has set email up. */
function EmailInvite({ member, url }: { member: Member; url: string }) {
  const { data: status, error } = useEmailStatus(),
    { data: profile, error: profileError } = useAction('family.get', { id: member.id });
  if (error) return <Problem error={error} />;
  // Without the profile, the address starts empty.
  if (!status || (status.configured && !profile && !profileError)) return <Loading />;
  if (!status.configured)
    return (
      <p className="muted">
        To send invitations by email, set it up in <Link to="/settings/email">Settings › Email</Link>.
      </p>
    );
  return (
    <Form
      submit="Send by email"
      initial={{ email: profile?.email ?? '' }}
      fields={[{ name: 'email', label: 'Email address', type: 'email', required: true, max: 320 }]}
      onSubmit={async (v) => {
        const email = String(v['email']).trim();
        // The token is the link's fragment: only this page has it.
        await send('POST', `/members/${member.id}/invite/email`, {
          body: { token: new URL(url).hash.slice(1), email },
        });
        toast(`Sent to ${email}`);
      }}
    />
  );
}
const pinField: FieldSpec = {
  name: 'pin',
  label: 'Six-digit PIN',
  type: 'code',
  required: true,
  max: 6,
  help: 'They use it on devices an adult has approved, in Settings › Account.',
};
function MemberCard({ m, s }: { m: Member; s: Settings }) {
  const me = useMe(),
    act = useAct(),
    [open, setOpen] = useState<'agent' | 'invite' | 'pin' | 'role' | 'remove' | null>(null),
    mine = m.id === me.member.id,
    asks = s.matrix.find((r) => r.area === 'agent')?.byRole[m.role] === 'asks',
    mayAgent = m.role !== 'kid' && (mine || s.mayEdit);
  return (
    <div className="card pad stack sm">
      <div className="row" style={{ gap: 14 }}>
        <Avatar name={m.name} tint={m.tint} size="md" />
        <div>
          <div className="row">
            <span className="strong">{m.name}</span>
            {mine && <Badge tint="rose">You</Badge>}
          </div>
          <span className="meta">{ROLE_NAME[m.role]}</span>
        </div>
      </div>
      <hr className="hr" />
      <div className="row">
        <Bot aria-hidden />
        <span className={m.agentName ? 'strong' : 'muted'}>{m.agentName ?? 'No agent'}</span>
        {m.agentName && !m.agentEnabled && <Badge>Off</Badge>}
      </div>
      <p className="meta">
        {m.role === 'kid'
          ? 'Kids can’t have an agent'
          : asks
            ? 'Asks an adult before changing shared items'
            : 'Can do what its person can, minus the agent rules'}
      </p>
      <div className="row wrap" style={{ columnGap: 16 }}>
        {mayAgent && (
          <button type="button" className="link" onClick={() => setOpen('agent')}>
            {m.agentName ? 'Edit agent' : 'Set up an agent'}
          </button>
        )}
        {s.mayEdit && m.role !== 'owner' && (
          <>
            {m.role === 'kid' ? (
              <button type="button" className="link" onClick={() => setOpen('pin')}>
                Set PIN
              </button>
            ) : (
              <button type="button" className="link" onClick={() => setOpen('invite')}>
                Invite
              </button>
            )}
            <button type="button" className="link" onClick={() => setOpen('role')}>
              Role
            </button>
            <button type="button" className="link danger" onClick={() => setOpen('remove')}>
              Remove
            </button>
          </>
        )}
      </div>
      {open === 'agent' && (
        <FormDialog
          narrow
          title={`${m.name}’s agent`}
          submit="Save"
          onClose={() => setOpen(null)}
          initial={{ name: m.agentName, enabled: m.agentEnabled ?? true }}
          fields={[
            { name: 'name', label: 'Name', required: true, max: 40, placeholder: 'Atlas' },
            { name: 'enabled', label: 'On', type: 'check', help: 'Off stops every client connected to it at once.' },
          ]}
          onSubmit={(v) => act('agents.save', { memberId: m.id, name: v['name'], enabled: v['enabled'] })}
        />
      )}
      {open === 'invite' && <InviteDialog member={m} onClose={() => setOpen(null)} />}
      {open === 'pin' && (
        <FormDialog
          narrow
          title={`${m.name}’s PIN`}
          submit="Save PIN"
          onClose={() => setOpen(null)}
          fields={[pinField]}
          onSubmit={async (v) => {
            await send('POST', `/members/${m.id}/pin`, { body: v });
            toast('PIN saved');
          }}
        />
      )}
      {open === 'role' && (
        <FormDialog
          narrow
          title={`${m.name}’s role`}
          intro="Changing to or from Kid ends how they sign in now. When an Adult becomes a Teen or a Kid, the devices they approved for kids stop working."
          submit="Save"
          onClose={() => setOpen(null)}
          initial={m}
          fields={[
            {
              name: 'role',
              label: 'Role',
              type: 'select',
              options: [
                ['adult', 'Adult'],
                ['teen', 'Teen'],
                ['kid', 'Kid'],
              ],
            },
          ]}
          onSubmit={(v) => act('members.set_role', { id: m.id, role: v['role'] })}
        />
      )}
      {open === 'remove' && (
        <Confirm
          title={`Remove ${m.name}`}
          action="Remove"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await act('members.remove', { id: m.id });
          }}
        >
          Their sign-ins and agent stop at once, and so do the devices they approved for kids. What they added stays.
        </Confirm>
      )}
    </div>
  );
}
function Roles({ s }: { s: Settings }) {
  const act = useAct(),
    go = useDo(),
    [open, setOpen] = useState<'add' | 'household' | null>(null),
    [editing, setEditing] = useState(false);
  return (
    <>
      <SectionHead title={s.name} sub={`Time zone: ${s.timeZone}`}>
        {s.mayEdit && (
          <button type="button" className="link" onClick={() => setOpen('household')}>
            Edit household
          </button>
        )}
      </SectionHead>
      <section className="stack">
        <SectionHead
          title="Roles and agents"
          sub="Each person can have a named agent. It can never see or do more than its person."
        >
          {s.mayEdit && (
            <button type="button" className="btn primary" onClick={() => setOpen('add')}>
              <Plus aria-hidden />
              Add someone
            </button>
          )}
        </SectionHead>
        <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 240px), 1fr))' }}>
          {s.members.map((m) => (
            <MemberCard key={m.id} m={m} s={s} />
          ))}
        </div>
      </section>
      <section className="stack">
        <SectionHead
          title="What each role can see"
          sub="Private contacts stay with the person who added them, whatever their role. Agents follow the same rules."
        >
          {s.mayEdit && (
            <button type="button" className="btn" aria-pressed={editing} onClick={() => setEditing(!editing)}>
              {editing ? 'Finish editing' : 'Edit roles'}
            </button>
          )}
        </SectionHead>
        <div className="card clip">
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Access by role">
            <table>
              <thead>
                <tr>
                  <th scope="col">Area</th>
                  {(['owner', 'adult', 'teen', 'kid'] as const).map((r) => (
                    <th scope="col" key={r}>
                      {ROLE_NAME[r]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {s.matrix.map((row) => (
                  <tr key={row.area}>
                    <th
                      scope="row"
                      style={{
                        background: 'none',
                        color: 'inherit',
                        borderTop: '1px solid var(--hairline)',
                        whiteSpace: 'normal',
                      }}
                    >
                      {row.label}
                    </th>
                    {(['owner', 'adult', 'teen', 'kid'] as const).map((r) => {
                      const level = row.byRole[r],
                        fixed = r === 'owner' || row.area === 'settings' || (row.area === 'agent' && r === 'kid');
                      return (
                        <td key={r}>
                          {editing && !fixed ? (
                            <select
                              className="input slim"
                              aria-label={`${row.label}, ${ROLE_NAME[r]}`}
                              value={level}
                              onChange={(e) =>
                                void go(
                                  'settings.set_access',
                                  { role: r, area: row.area, level: e.target.value as AccessLevel },
                                  'Saved',
                                )
                              }
                            >
                              {row.levels.map((l) => (
                                <option key={l} value={l}>
                                  {LEVEL[l]}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className={`row ${level === 'all' ? 'success' : level === 'none' ? 'muted' : ''}`}>
                              {level === 'all' ? (
                                <Check aria-hidden />
                              ) : level === 'none' ? (
                                <Minus aria-hidden />
                              ) : null}
                              {LEVEL[level]}
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
      {open === 'household' && (
        <FormDialog
          narrow
          title="Household"
          submit="Save"
          onClose={() => setOpen(null)}
          initial={s}
          fields={[
            { name: 'name', label: 'Name', required: true, max: 100 },
            {
              name: 'timeZone',
              label: 'Time zone',
              type: 'select',
              options: [...new Set([s.timeZone, ...Intl.supportedValuesOf('timeZone')])].map((z) => [
                z,
                z.replaceAll('_', ' '),
              ]),
            },
          ]}
          onSubmit={(v) => act('settings.update', v)}
        />
      )}
      {open === 'add' && (
        <FormDialog
          narrow
          title="Add someone"
          submit="Add"
          onClose={() => setOpen(null)}
          initial={{ tint: String(s.members.length % 5) }}
          fields={[
            { name: 'name', label: 'First name', required: true, max: 60 },
            {
              name: 'role',
              label: 'Role',
              type: 'select',
              options: [
                ['adult', 'Adult'],
                ['teen', 'Teen'],
                ['kid', 'Kid'],
              ],
            },
            {
              name: 'tint',
              label: 'Color',
              type: 'select',
              options: [
                ['0', 'Plum'],
                ['1', 'Rose'],
                ['2', 'Amber'],
                ['3', 'Green'],
                ['4', 'Coral'],
              ],
            },
          ]}
          onSubmit={(v) => act('members.create', { name: v['name'], role: v['role'], tint: Number(v['tint']) })}
        />
      )}
    </>
  );
}

// ── MCP ──────────────────────────────────────────────────────────────────────────────
const areaWords = (scopes: string[]): string => {
  const writes = scopes.filter((x) => x.endsWith(':write')).map((x) => x.split(':')[0]!),
    reads = scopes
      .filter((x) => x.endsWith(':read'))
      .map((x) => x.split(':')[0]!)
      .filter((a) => !writes.includes(a)),
    words = (a: string[]) => a.join(', ').replaceAll('_', ' ');
  return [writes.length && `Change ${words(writes)}`, reads.length && `See ${words(reads)}`].filter(Boolean).join('. ');
};
export function Approvals() {
  const { data } = useAction('approvals.list', {}),
    client = useQueryClient(),
    [busy, setBusy] = useState(false);
  if (!data?.length) return null;
  const decide = (id: string, approve: boolean) => {
    setBusy(true);
    send('POST', `/approvals/${id}`, { body: { approve } })
      .then(
        () => toast(approve ? 'Approved' : 'Declined'),
        (e: unknown) => toast(errorText(e), { bad: true }),
      )
      .finally(() => {
        setBusy(false);
        void client.invalidateQueries();
      });
  };
  return (
    <section className="stack">
      <SectionHead title="Waiting for you" sub="Nothing happens until you answer. A request ends after 24 hours." />
      {data.map((a) => (
        <div key={a.id} className="card pad stack sm">
          <div className="row">
            <Bot aria-hidden />
            <span>
              <span className="strong">{a.agentName ?? 'An agent'}</span>{' '}
              <span className="muted">for {a.memberName}</span> wants to{' '}
              <span className="strong">{a.operation.replace('.', ': ').replaceAll('_', ' ')}</span>
            </span>
          </div>
          {/* The agent's words are only ever inside the list, each kept to its own line and its own direction. */}
          <p>{a.does}.</p>
          {a.reason && (
            <p className="note">
              <TriangleAlert aria-hidden />
              <span>{a.reason}</span>
            </p>
          )}
          {a.details.length > 0 && (
            <dl className="asked">
              {a.details.map(([label, value]) => (
                <div key={`${label}: ${value}`}>
                  <dt>{label}</dt>
                  <dd>
                    <bdi>{value}</bdi>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <p className="meta">Asked {ago(a.createdAt).toLowerCase()}</p>
          <div className="row wrap">
            <button type="button" className="btn primary" disabled={busy} onClick={() => decide(a.id, true)}>
              Approve
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => decide(a.id, false)}>
              Decline
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
function Mcp({ s }: { s: Settings }) {
  const me = useMe(),
    go = useDo(),
    clients = useAction('agents.clients', {}).data,
    [limit, setLimit] = useState(10),
    activity = useAction('agents.activity', { limit }).data,
    [off, setOff] = useState<{ id: string; clientName: string } | null>(null),
    [help, setHelp] = useState(false),
    [making, setMaking] = useState(false),
    [editing, setEditing] = useState<NonNullable<typeof clients>[number] | null>(null),
    [setupShown, setSetupShown] = useState(false),
    myAgent = s.members.find((m) => m.id === me.member.id)?.agentName ?? null,
    mayAgent = me.member.role !== 'kid' && me.access.agent !== 'none';
  const rule = (key: 'agentsAskBeforeDelete' | 'agentsAskBeforeSharing', title: string, sub: string) => (
    <div>
      <label className="grow" htmlFor={key}>
        <span className="title">{title}</span>
        <span className="meta">{sub}</span>
      </label>
      <input
        id={key}
        type="checkbox"
        role="switch"
        className="switch"
        disabled={!s.mayEdit}
        checked={s.rules[key]}
        onChange={(e) => void go('settings.update', { rules: { [key]: e.target.checked } }, 'Saved')}
      />
    </div>
  );
  return (
    <>
      <Approvals />
      <section className="card pad stack">
        <div>
          <h2>Loosely Planned MCP server</h2>
          <p className="meta">
            Lets AI clients read and change your household’s data. Every connection signs in as one person’s agent.
          </p>
        </div>
        <div className="row wrap">
          <button type="button" className="btn" onClick={() => copy(me.mcpUrl)}>
            <Copy aria-hidden />
            Copy endpoint
          </button>
          <button type="button" className="btn primary" onClick={() => setHelp(true)}>
            <Plus aria-hidden />
            Connect a client
          </button>
          {mayAgent && (
            <button type="button" className="btn" onClick={() => setMaking(true)}>
              <KeyRound aria-hidden />
              Create a token
            </button>
          )}
        </div>
        <hr className="hr" />
        <dl className="facts-grid">
          <div>
            <dt>Endpoint</dt>
            <dd className="mono">{me.mcpUrl}</dd>
          </div>
          <div>
            <dt>Transport</dt>
            <dd>Streamable HTTP</dd>
          </div>
          <div>
            <dt>Sign-in</dt>
            <dd>OAuth, or a token made here</dd>
          </div>
        </dl>
      </section>
      <section className="stack">
        <SectionHead title="Connected clients" sub="Disconnecting one leaves the others working." />
        <div className="card clip">
          {clients?.length ? (
            <table className="adapt">
              <thead>
                <tr>
                  <th>Client</th>
                  <th>Acting as</th>
                  <th>Access</th>
                  <th>Sign-in</th>
                  <th>Last used</th>
                  <th>
                    <span className="sr">Change</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {clients.map((c) => (
                  <tr key={c.id}>
                    <td data-label="" className="lead strong">
                      {c.clientName}
                    </td>
                    <td data-label="Acting as">
                      {c.agentName} <span className="muted">for {c.memberName}</span>
                    </td>
                    <td data-label="Access" className="small muted">
                      {areaWords(c.scopes)}
                    </td>
                    <td data-label="Sign-in">
                      {c.kind === 'token' && c.expiresAt ? (
                        <>
                          Token{' '}
                          {(daysLeft(c.expiresAt) ?? 0) <= ENDING_DAYS ? (
                            <Badge tint="amber">Ends in {plural(Math.max(daysLeft(c.expiresAt) ?? 0, 1), 'day')}</Badge>
                          ) : (
                            <span className="muted">until {moment(c.expiresAt)}</span>
                          )}
                        </>
                      ) : (
                        'OAuth'
                      )}
                    </td>
                    <td data-label="Last used">{ago(c.lastUsedAt)}</td>
                    <td data-label="" className="row wrap">
                      <button
                        type="button"
                        className="link"
                        aria-label={`Change what ${c.clientName} may reach`}
                        onClick={() => setEditing(c)}
                      >
                        Change access
                      </button>
                      <button
                        type="button"
                        className="link danger"
                        aria-label={`Disconnect ${c.clientName} from ${c.agentName}`}
                        onClick={() => setOff(c)}
                      >
                        Disconnect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty icon={Plug} title="No clients connected">
              Connect Claude or another MCP client to your agent.
            </Empty>
          )}
        </div>
      </section>
      {mayAgent && (
        <section className="stack">
          <SectionHead
            title="Set up a client with a token"
            sub="What to paste into Claude Code, Claude Desktop or another client. Create a token first: it’s filled in for you then."
          />
          <div className="card pad">
            {setupShown ? (
              <ClientSetup />
            ) : (
              <button type="button" className="btn" onClick={() => setSetupShown(true)}>
                Show the setup
              </button>
            )}
          </div>
        </section>
      )}
      <section className="stack">
        <SectionHead title="Agent rules" sub="These apply to every agent, on top of its person’s role." />
        <div className="card list flush">
          {rule(
            'agentsAskBeforeDelete',
            'Ask the person before an agent deletes anything',
            'They approve it in Notifications, behind the bell',
          )}
          {rule(
            'agentsAskBeforeSharing',
            'Ask before an agent shares a private item',
            'Covers private contacts, and documents only one person sees',
          )}
          <div className="t-quiet" style={{ background: 'var(--sunken)' }}>
            <span className="grow">
              <span className="title row">
                <Lock aria-hidden />
                Always blocked for agents
              </span>
              <span className="meta">
                Social Security records, ID numbers, scans and birth places, passwords and tokens. Agents see only ID
                type, holder and expiry.
              </span>
            </span>
            <span className="meta strong">Not a setting</span>
          </div>
        </div>
      </section>
      <section className="stack">
        <SectionHead title="Agent activity" sub="Everything an agent does is recorded and kept for 90 days." />
        <div className="card clip">
          {activity?.length ? (
            <table className="adapt">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Agent</th>
                  <th>What it did</th>
                  <th>Through</th>
                </tr>
              </thead>
              <tbody>
                {activity.map((a) => (
                  <tr key={a.id}>
                    <td data-label="When" className="muted">
                      {ago(a.createdAt)}
                    </td>
                    <td data-label="Agent">
                      <span className="strong">{a.agentName}</span> <span className="muted">for {a.memberName}</span>
                    </td>
                    <td data-label="Did">
                      {a.summary}
                      {a.outcome !== 'done' && (
                        <>
                          {' '}
                          <Badge tint={['refused', 'failed', 'declined'].includes(a.outcome) ? 'rose' : 'amber'}>
                            {a.outcome.replaceAll('_', ' ')}
                          </Badge>
                        </>
                      )}
                    </td>
                    <td data-label="Through" className="muted">
                      {a.clientName ?? 'A removed client'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty icon={ScrollText} title="No activity yet" />
          )}
        </div>
        {activity && activity.length >= limit && limit < 200 && (
          <button type="button" className="btn" onClick={() => setLimit(200)}>
            See more activity
          </button>
        )}
      </section>
      {help && (
        <Modal narrow title="Connect a client" onClose={() => setHelp(false)}>
          <div className="stack">
            <div className="stack sm">
              <h3>With a token</h3>
              <p className="muted">
                For a server on your home network, which hosted connectors can’t reach. Make a token here, then paste
                the setup it shows into Claude Code, Claude Desktop or another client.
              </p>
              {mayAgent && (
                <div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => {
                      setHelp(false);
                      setMaking(true);
                    }}
                  >
                    <KeyRound aria-hidden />
                    Create a token
                  </button>
                </div>
              )}
            </div>
            <hr className="hr" />
            <div className="stack sm">
              <h3>With OAuth</h3>
              <ol className="stack sm">
                <li>
                  1. Copy the endpoint: <span className="mono">{me.mcpUrl}</span>
                </li>
                <li>2. In the client, add a custom connector or remote MCP server with that address.</li>
                <li>3. It opens a page here, where you name your agent and choose what that client may reach.</li>
              </ol>
              <p className="meta">A hosted client can only reach a server on the internet with a public certificate.</p>
            </div>
          </div>
          <div className="dlg-foot">
            <button type="button" className="btn" onClick={() => copy(me.mcpUrl)}>
              <Copy aria-hidden />
              Copy endpoint
            </button>
          </div>
        </Modal>
      )}
      {making && <NewToken agentName={myAgent} onClose={() => setMaking(false)} />}
      {editing && <ClientAccess client={editing} onClose={() => setEditing(null)} />}
      {off && (
        <Confirm
          title={`Disconnect ${off.clientName}`}
          action="Disconnect"
          onClose={() => setOff(null)}
          onConfirm={async () => {
            await go('agents.disconnect', { id: off.id }, 'Disconnected');
          }}
        >
          It stops working at once. You can connect it again later.
        </Confirm>
      )}
    </>
  );
}

// ── Categories ───────────────────────────────────────────────────────────────────────
function Categories({ s }: { s: Settings }) {
  const { data, error } = useAction('categories.list', {}),
    me = useMe(),
    act = useAct(),
    go = useDo(),
    [open, setOpen] = useState<'add' | { id: string; mode: 'edit' | 'delete' } | null>(null);
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  const r = me.member.role,
    can =
      r === 'owner' ||
      (r === 'adult' && s.rules.categoryEditors !== 'owner') ||
      (r === 'teen' && s.rules.categoryEditors === 'teens'),
    it = open && typeof open === 'object' ? data.find((c) => c.id === open.id) : undefined;
  const fields: FieldSpec[] = [
    { name: 'name', label: 'Name', required: true, max: 40 },
    {
      name: 'defaultPriority',
      label: 'Default priority',
      type: 'select',
      options: PRIORITIES.map((p) => [p, PRIORITY[p]!.name]),
    },
    {
      name: 'visibility',
      label: 'Who sees its tasks',
      type: 'select',
      options: [
        ['everyone', 'Everyone'],
        ['owner', 'Only who made them and who does them'],
      ],
    },
  ];
  return (
    <>
      <section className="stack">
        <SectionHead title="Task categories" sub="Their order here is their order everywhere.">
          {can && (
            <button type="button" className="btn primary" onClick={() => setOpen('add')}>
              <Plus aria-hidden />
              Add category
            </button>
          )}
        </SectionHead>
        <RankedList
          items={data}
          can={can}
          meta={(c) =>
            `${plural(c.openTasks, 'open task')} · ${PRIORITY[c.defaultPriority]!.name} by default${
              c.visibility === 'owner' ? ' · Hidden from others' : ''
            }`
          }
          onMove={(id, after) => void go('categories.rank', { id, after })}
          onEdit={(id) => setOpen({ id, mode: 'edit' })}
          onDelete={(id) => setOpen({ id, mode: 'delete' })}
        />
      </section>
      {s.mayEdit && (
        <section className="stack">
          <h2>Who can change categories</h2>
          <div className="card list flush">
            <div className="wrap">
              <Segmented
                label="Who can change categories"
                value={s.rules.categoryEditors}
                onChange={(categoryEditors) => void go('settings.update', { rules: { categoryEditors } }, 'Saved')}
                options={[
                  ['owner', 'Owner'],
                  ['adults', 'Adults'],
                  ['teens', 'Adults and teens'],
                ]}
              />
            </div>
            <div>
              <label className="grow title" htmlFor="agent-cat">
                Agents may add categories
              </label>
              <input
                id="agent-cat"
                type="checkbox"
                role="switch"
                className="switch"
                checked={s.rules.agentsMayCreateCategories}
                onChange={(e) =>
                  void go('settings.update', { rules: { agentsMayCreateCategories: e.target.checked } }, 'Saved')
                }
              />
            </div>
          </div>
        </section>
      )}
      {open === 'add' && (
        <FormDialog
          narrow
          title="Add a category"
          submit="Add"
          initial={{ defaultPriority: 'medium' }}
          onClose={() => setOpen(null)}
          fields={fields}
          onSubmit={(v) => act('categories.create', v as { name: string })}
        />
      )}
      {it && typeof open === 'object' && open?.mode === 'edit' && (
        <FormDialog
          narrow
          title="Edit category"
          submit="Save"
          initial={it}
          onClose={() => setOpen(null)}
          fields={fields}
          onSubmit={(v) => act('categories.update', { id: it.id, ...v })}
        />
      )}
      {it && typeof open === 'object' && open?.mode === 'delete' && (
        <FormDialog
          narrow
          title={`Delete ${it.name}`}
          submit="Delete"
          onClose={() => setOpen(null)}
          fields={[
            {
              name: 'moveTo',
              label: 'Move its tasks to',
              type: 'select',
              options: data.filter((c) => c.id !== it.id).map((c) => [c.id, c.name]),
            },
          ]}
          onSubmit={(v) => act('categories.delete', { id: it.id, moveTo: v['moveTo'] })}
        />
      )}
    </>
  );
}

// ── Notifications ────────────────────────────────────────────────────────────────────
function Notices() {
  const { data, error } = useAction('notifications.list', { limit: 50 }),
    go = useDo(),
    nav = useNavigate();
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  return (
    <>
      <Approvals />
      <ThisDevice />
      <section className="stack">
        <SectionHead title="Notifications" sub={data.unread ? `${data.unread} unread` : 'All read'}>
          {data.unread > 0 && (
            <button type="button" className="link" onClick={() => void go('notifications.mark_read', {})}>
              Mark all read
            </button>
          )}
        </SectionHead>
        <div className="card">
          {data.notifications.length ? (
            <div className="list flush">
              {data.notifications.map((n) => (
                <button
                  type="button"
                  key={n.id}
                  className="item"
                  style={{ width: '100%', textAlign: 'left' }}
                  onClick={() => {
                    if (!n.readAt) void go('notifications.mark_read', { ids: [n.id] });
                    if (n.link) void nav(n.link);
                  }}
                >
                  <span className="grow">
                    <span className="title">{n.title}</span>
                    <span className="meta">{[n.body, ago(n.createdAt)].filter(Boolean).join(' · ')}</span>
                  </span>
                  {!n.readAt && <Badge tint="rose">New</Badge>}
                </button>
              ))}
            </div>
          ) : (
            <Empty icon={Bell} title="Nothing yet">
              Reminders and agents’ requests show here.
            </Empty>
          )}
        </div>
      </section>
    </>
  );
}

// ── Account ──────────────────────────────────────────────────────────────────────────
function Account() {
  const me = useMe(),
    { data } = useSecurity(),
    client = useQueryClient(),
    [open, setOpen] = useState<'menu' | 'password' | 'device' | null>(null),
    adult = me.member.role === 'owner' || me.member.role === 'adult';
  const end = (path: string, done: string) =>
    void send('DELETE', path)
      .then(
        () => toast(done),
        (e: unknown) => toast(errorText(e), { bad: true }),
      )
      .finally(() => void client.invalidateQueries({ queryKey: ['security'] }));
  return (
    <>
      <section className="stack">
        <h2>Appearance</h2>
        <Segmented
          label="Appearance"
          value={me.member.theme}
          options={[
            ['light', 'Light'],
            ['dark', 'Dark'],
            ['system', 'Match the device'],
          ]}
          onChange={(theme) =>
            void send('POST', '/actions/account.set_theme', { body: { theme } }).then(
              () => client.invalidateQueries({ queryKey: ['session'] }),
              (e: unknown) => toast(errorText(e), { bad: true }),
            )
          }
        />
      </section>
      <section className="stack">
        <SectionHead title="Menu" sub="Put its pages in the order you like. Nobody else’s menu changes.">
          <button type="button" className="btn" onClick={() => setOpen('menu')}>
            Change the order
          </button>
        </SectionHead>
      </section>
      {me.member.role !== 'kid' && (
        <section className="stack">
          <SectionHead title="How you sign in" sub={data?.username ? `Username: ${data.username}` : undefined}>
            <button type="button" className="btn" onClick={() => setOpen('password')}>
              Change password
            </button>
          </SectionHead>
          <Factors />
        </section>
      )}
      {data && (
        <section className="stack">
          <h2>Where you are signed in</h2>
          <div className="card list flush">
            {data.sessions.map((s) => (
              <div key={s.id}>
                <span className="grow">
                  <span className="title">{browserName(s.userAgent)}</span>
                  <span className="meta">
                    By {s.method} · last used {ago(s.lastUsedAt).toLowerCase()}
                  </span>
                </span>
                {s.current ? (
                  <Badge tint="green" icon={Check}>
                    This one
                  </Badge>
                ) : (
                  <button
                    type="button"
                    className="link danger"
                    onClick={() => end(`/security/sessions/${s.id}`, 'Signed out there')}
                  >
                    Sign out
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
      {adult && data && (
        <section className="stack">
          <SectionHead title="Devices kids can use" sub="Kids sign in with a PIN, only on devices listed here.">
            <button type="button" className="btn" onClick={() => setOpen('device')}>
              Approve this device
            </button>
          </SectionHead>
          {data.devices.length > 0 && (
            <div className="card list flush">
              {data.devices.map((d) => (
                <div key={d.id}>
                  <span className="grow">
                    <span className="title">{d.label}</span>
                    <span className="meta">Last used {ago(d.lastUsedAt).toLowerCase()}</span>
                  </span>
                  <button
                    type="button"
                    className="link danger"
                    onClick={() => end(`/devices/${d.id}`, 'Device removed')}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      <button type="button" className="btn" style={{ justifySelf: 'start' }} onClick={signOutHere}>
        <LogOut aria-hidden />
        Sign out
      </button>
      {open === 'menu' && <MenuOrder onClose={() => setOpen(null)} />}
      {open === 'password' && (
        <FormDialog
          narrow
          title="Change your password"
          submit="Change it"
          onClose={() => setOpen(null)}
          intro="You are signed out everywhere else, and your agent’s clients have to connect again."
          fields={[
            {
              name: 'password',
              label: 'New password',
              type: 'password',
              required: true,
              autoComplete: 'new-password',
              help: 'At least 12 characters.',
            },
          ]}
          onSubmit={async (v) => {
            await send('POST', '/security/password', { body: v });
            toast('Password changed');
            await client.invalidateQueries();
          }}
        />
      )}
      {open === 'device' && (
        <FormDialog
          narrow
          title="Approve this device"
          submit="Approve"
          onClose={() => setOpen(null)}
          intro="Kids with a PIN can sign in on this browser."
          fields={[{ name: 'label', label: 'Name it', required: true, max: 60, placeholder: 'Kitchen tablet' }]}
          onSubmit={async (v) => {
            await send('POST', '/devices', { body: v });
            await client.invalidateQueries({ queryKey: ['security'] });
          }}
        />
      )}
    </>
  );
}
/** The menu's pages to drag into order. Nothing changes until it is saved. */
function MenuOrder({ onClose }: { onClose: () => void }) {
  const me = useMe(),
    go = useDo(),
    [order, setOrder] = useState<string[]>(() => menuOrder(me.member.menuOrder)),
    [busy, setBusy] = useState(false),
    items = menuFor(me, order),
    // By what they see: a page they can't open may be left between two they moved and moved back.
    usual = menuFor(me, []).every((p, i) => p.id === items[i]?.id);
  return (
    <Modal title="Menu order" narrow onClose={onClose}>
      <p className="muted">
        Drag a page by its handle<span className="only-wide">, or use the arrow keys on it</span>.
      </p>
      <Ranked
        items={items}
        name={(p) => p.name}
        move={(id, to) =>
          // The whole order moves on, so a page this person can't open keeps its place for when they can.
          setOrder((now) => moved(now, (p) => p, id, to))
        }
      >
        {({ id, name, icon: I }, handle, className) => (
          <div key={id} className={`line menu-page ${className}`} data-rank={id}>
            {handle}
            <I aria-hidden />
            <span className="grow">{name}</span>
          </div>
        )}
      </Ranked>
      <div className="dlg-foot">
        {!usual && (
          <button type="button" className="btn" onClick={() => setOrder(menuOrder([]))}>
            Usual order
          </button>
        )}
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void go('account.set_menu_order', { order: usual ? [] : menuOrder(order) }, 'Menu order saved').then((r) =>
              r === undefined ? setBusy(false) : onClose(),
            );
          }}
        >
          {busy ? 'One moment…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
const browserName = (ua: string | null): string => {
  if (!ua) return 'Unknown browser';
  const b = /Edg\//.test(ua)
      ? 'Edge'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'A browser',
    o = /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS/.test(ua)
            ? 'macOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  return o ? `${b} on ${o}` : b;
};
function SecurityLog() {
  const { data, error } = useAction('audit.list', { limit: 200 });
  if (!data) return error ? <Problem error={error} /> : <Loading />;
  return (
    <section className="stack">
      <SectionHead title="Security log" sub="Sign-ins, ID views, role and backup changes. Kept for two years." />
      <div className="card clip">
        <table className="adapt">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>What</th>
            </tr>
          </thead>
          <tbody>
            {data.map((l) => (
              <tr key={l.id}>
                <td data-label="When" className="muted">
                  {moment(l.createdAt)}
                </td>
                <td data-label="Who">{l.memberName ?? 'Nobody signed in'}</td>
                <td data-label="What">{l.event.replaceAll(/[._]/g, ' ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const TABS: { id: string; name: string; icon: LucideIcon; owner?: boolean }[] = [
  { id: 'roles', name: 'Roles and agents', icon: Users },
  { id: 'mcp', name: 'MCP connections', icon: Plug },
  { id: 'categories', name: 'Task categories', icon: Tag },
  { id: 'purchase-categories', name: 'Purchase categories', icon: Receipt, owner: true },
  { id: 'notifications', name: 'Notifications', icon: Bell },
  { id: 'account', name: 'Account', icon: User },
  { id: 'email', name: 'Email', icon: Mail, owner: true },
  { id: 'backups', name: 'Backups', icon: DatabaseBackup, owner: true },
  { id: 'whoop', name: 'Whoop', icon: Watch, owner: true },
  { id: 'home-assistant', name: 'Home Assistant', icon: HousePlug, owner: true },
  { id: 'withings', name: 'Withings', icon: Weight, owner: true },
  { id: 'security', name: 'Security log', icon: ScrollText, owner: true },
];
export default function SettingsPage({ notices }: { notices?: boolean }) {
  const me = useMe(),
    kid = me.member.role === 'kid',
    owner = me.access.settings === 'all',
    { tab = kid ? 'account' : 'roles' } = useParams(),
    { data: s, error } = useAction('settings.get', {}),
    // The guide is a page under Backups, not a tab of its own.
    guide = tab === 's3-guide',
    at = notices ? 'notifications' : guide ? 'backups' : tab,
    tabs = TABS.filter((t) => (!t.owner || owner) && (!kid || ['notifications', 'account'].includes(t.id)));
  let page: ReactNode;
  if (!tabs.some((t) => t.id === at)) page = <Problem error={new Error('Your role doesn’t have these settings.')} />;
  else if (at === 'account') page = <Account />;
  else if (at === 'notifications') page = <Notices />;
  else if (at === 'backups') page = guide ? <S3GuidePage /> : <Backups />;
  else if (at === 'email') page = <EmailSettings />;
  else if (at === 'purchase-categories') page = <PurchaseCategories />;
  else if (at === 'whoop') page = <WhoopSettings />;
  else if (at === 'home-assistant') page = <HomeAssistantSettings />;
  else if (at === 'withings') page = <WithingsSettings />;
  else if (at === 'security') page = <SecurityLog />;
  else if (!s) page = error ? <Problem error={error} /> : <Loading />;
  else page = at === 'mcp' ? <Mcp s={s} /> : at === 'categories' ? <Categories s={s} /> : <Roles s={s} />;
  return (
    <>
      <PageHead title={notices ? 'Notifications' : 'Settings'} sub="Household, agents and connections" />
      <Folder
        label="Settings"
        className="stack lg"
        value={at}
        tabs={tabs.map(({ id, name, icon: I }) => ({
          id,
          to: `/settings/${id}`,
          name,
          icon: <I aria-hidden />,
        }))}
      >
        {page}
      </Folder>
    </>
  );
}

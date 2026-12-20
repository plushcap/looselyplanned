import type { ActionOutput } from '@lp/server/api';
import { AREAS, type Area } from '@lp/shared';
import { Copy, KeyRound, Lock } from 'lucide-react';
import { useState } from 'react';
import { errorText, useAct, useMe } from '../lib/api.ts';
import { moment } from '../lib/format.ts';
import {
  claudeCodeCommand,
  claudeCodeProjectJson,
  claudeDesktopJson,
  otherClient,
  reachOf,
  scopesOf,
  TOKEN_ENV,
  TOKEN_PLACEHOLDER,
  type Reach,
} from '../lib/mcp-setup.ts';
import { Modal, Problem, Segmented } from '../ui.tsx';
import { copy } from './settings.tsx';

type Client = ActionOutput<'agents.clients'>[number];
type Made = ActionOutput<'agents.create_token'>;

/** The areas a client can be given: everything but the agent itself and settings, which stay with people. */
const CLIENT_AREAS = (Object.keys(AREAS) as Area[]).filter((a) => a !== 'agent' && a !== 'settings');
const REACH_WORDS: Record<Reach, string> = { none: 'Nothing', read: 'See', write: 'See and change' };
const LIFETIMES = [
  [30, '30 days'],
  [90, '90 days'],
  [365, '1 year'],
] as const;
/** A token this close to its end is marked. */
export const ENDING_DAYS = 14;
export const daysLeft = (iso: string | null): number | null =>
  iso === null ? null : Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);

/** A block of text to paste, with its own copy button. */
function Snippet({ title, children, text }: { title: string; children?: React.ReactNode; text: string }) {
  return (
    <div className="stack sm">
      <div className="row between">
        <span className="strong">{title}</span>
        <button type="button" className="btn quiet" onClick={() => copy(text)} aria-label={`Copy ${title}`}>
          <Copy aria-hidden />
          Copy
        </button>
      </div>
      {children && <p className="meta">{children}</p>}
      <pre className="snippet" tabIndex={0}>
        {text}
      </pre>
    </div>
  );
}

/** How to set up each client, with a token in place or the placeholder: one client at a time. */
export function ClientSetup({ token }: { token?: string }) {
  const { mcpUrl } = useMe(),
    t = token ?? TOKEN_PLACEHOLDER,
    [which, setWhich] = useState<'code' | 'desktop' | 'project' | 'other'>('code');
  return (
    <div className="stack">
      <Segmented
        label="Client"
        value={which}
        onChange={setWhich}
        options={[
          ['code', 'Claude Code'],
          ['desktop', 'Claude Desktop'],
          ['project', '.mcp.json'],
          ['other', 'Other'],
        ]}
      />
      {which === 'code' && (
        <Snippet title="Claude Code" text={claudeCodeCommand(mcpUrl, t)}>
          Run once in a terminal on the computer that connects. Claude Code speaks HTTP itself, so it needs nothing
          else. Check it with <span className="mono">claude mcp list</span>.
        </Snippet>
      )}
      {which === 'desktop' && (
        <Snippet title="Claude Desktop" text={claudeDesktopJson(mcpUrl, t)}>
          Add the <span className="mono">looselyplanned</span> entry to <span className="mono">mcpServers</span> in{' '}
          <span className="mono">claude_desktop_config.json</span> (Settings › Developer › Edit config), then restart
          Claude. It runs the <span className="mono">mcp-remote</span> bridge, so that computer needs Node.js.
        </Snippet>
      )}
      {which === 'project' && (
        <Snippet title="A project’s .mcp.json" text={claudeCodeProjectJson(mcpUrl)}>
          For Claude Code in one folder. The token comes from <span className="mono">{TOKEN_ENV}</span> in the
          environment, so the file can be shared without it.
        </Snippet>
      )}
      {which === 'other' && <Snippet title="Any other MCP client" text={otherClient(mcpUrl, t)} />}
    </div>
  );
}

/** A choice of reach for each area this person can give, capped at `cap` when changing someone else's. */
function AreaChoices({
  levels,
  onChange,
  cap,
}: {
  levels: Record<string, Reach>;
  onChange: (next: Record<string, Reach>) => void;
  cap?: Record<string, Reach>;
}) {
  const { access } = useMe(),
    order: Reach[] = ['none', 'read', 'write'],
    offered = (a: Area): Reach[] =>
      cap
        ? order.slice(0, order.indexOf(cap[a] ?? 'none') + 1)
        : access[a] === 'none'
          ? ['none']
          : access[a] === 'view'
            ? ['none', 'read']
            : order;
  const shown = CLIENT_AREAS.filter((a) => offered(a).length > 1 || levels[a] !== 'none');
  return (
    <div>
      {shown.map((a) => (
        <div className="row between area-choice" key={a}>
          <label htmlFor={`reach-${a}`}>{AREAS[a].label}</label>
          <select
            id={`reach-${a}`}
            className="input slim"
            value={levels[a] ?? 'none'}
            onChange={(e) => onChange({ ...levels, [a]: e.target.value as Reach })}
          >
            {offered(a).map((r) => (
              <option key={r} value={r}>
                {REACH_WORDS[r]}
              </option>
            ))}
          </select>
        </div>
      ))}
    </div>
  );
}
const NeverShown = () => (
  <div className="note">
    <Lock aria-hidden />
    <div className="small">
      ID numbers, scans, birth places, Social Security records and passwords are never shown to agents, whatever you
      choose here.
    </div>
  </div>
);

/** Make a token: name it, choose its areas and how long it lasts. Then show it, once, with the setup. */
export function NewToken({ agentName, onClose }: { agentName: string | null; onClose: () => void }) {
  const act = useAct(),
    [clientName, setClientName] = useState(''),
    [agent, setAgent] = useState(agentName ?? ''),
    [days, setDays] = useState<30 | 90 | 365>(90),
    [levels, setLevels] = useState<Record<string, Reach>>({ tasks: 'read' }),
    [problem, setProblem] = useState(''),
    [busy, setBusy] = useState(false),
    [made, setMade] = useState<Made | null>(null);
  if (made)
    return (
      <Modal title="Your new token" onClose={onClose}>
        <div className="stack">
          <div className="note">
            <KeyRound aria-hidden />
            <div className="small">
              Copy it now: it isn’t shown again. It works until {moment(made.expiresAt)}, or until you disconnect it.
              Keep it like a password.
            </div>
          </div>
          <Snippet title="Token" text={made.token} />
          <ClientSetup token={made.token} />
          <div className="dlg-foot">
            <button type="button" className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </Modal>
    );
  return (
    <Modal title="Create a token" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setProblem('');
          act('agents.create_token', {
            clientName: clientName.trim(),
            agentName: agent.trim(),
            scopes: scopesOf(levels),
            days,
          }).then(setMade, (err: unknown) => {
            setProblem(errorText(err));
            setBusy(false);
          });
        }}
      >
        <p className="muted">
          For a client that can’t sign in here with OAuth, such as Claude Code or Claude Desktop reaching this server on
          your home network. It acts as your agent, with no more access than you.
        </p>
        <div className="field">
          <label htmlFor="token-client">Where you’ll use it</label>
          <input
            id="token-client"
            className="input"
            required
            maxLength={60}
            placeholder="Claude Code on my laptop"
            value={clientName}
            onChange={(e) => setClientName(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="token-agent">Your agent’s name</label>
          <input
            id="token-agent"
            className="input"
            required
            maxLength={40}
            placeholder="Atlas"
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="token-days">Ends after</label>
          <select
            id="token-days"
            className="input"
            value={days}
            onChange={(e) => setDays(Number(e.target.value) as 30 | 90 | 365)}
          >
            {LIFETIMES.map(([d, words]) => (
              <option key={d} value={d}>
                {words}
              </option>
            ))}
          </select>
        </div>
        <h3>What it may reach</h3>
        <AreaChoices levels={levels} onChange={setLevels} />
        <p className="meta">
          Give it the least that works. You can change this later; giving more asks you to confirm.
        </p>
        <NeverShown />
        {problem && <Problem error={new Error(problem)} />}
        <div className="dlg-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !scopesOf(levels).length}>
            <KeyRound aria-hidden />
            Create token
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Change what one client may reach: its own person may give more, anyone who sees it may give less. */
export function ClientAccess({ client, onClose }: { client: Client; onClose: () => void }) {
  const me = useMe(),
    act = useAct(),
    mine = client.memberId === me.member.id,
    current = Object.fromEntries(CLIENT_AREAS.map((a) => [a, reachOf(client.scopes, a)])) as Record<string, Reach>,
    [levels, setLevels] = useState(current),
    [problem, setProblem] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <Modal narrow title={`What ${client.clientName} may reach`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setProblem('');
          act('agents.set_client_access', { id: client.id, scopes: scopesOf(levels) }).then(onClose, (err: unknown) => {
            setProblem(errorText(err));
            setBusy(false);
          });
        }}
      >
        <p className="muted">
          It follows the change on its next call, without connecting again.{' '}
          {mine ? 'Giving it more asks you to confirm it’s you.' : `Only ${client.memberName} can give it more.`}
        </p>
        <AreaChoices levels={levels} onChange={setLevels} {...(mine ? {} : { cap: current })} />
        {problem && <Problem error={new Error(problem)} />}
        <div className="dlg-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !scopesOf(levels).length}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

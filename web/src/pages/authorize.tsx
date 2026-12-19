import { useQuery } from '@tanstack/react-query';
import { AREAS, type Area } from '@lp/shared';
import { Bot, Lock } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { Brand } from '../app.tsx';
import { errorText, send, useMe } from '../lib/api.ts';
import { Loading, Problem } from '../ui.tsx';

interface Described {
  clientName: string;
  returnsTo: string;
  agentName: string | null;
  agentEnabled: boolean;
  asksAnAdult: boolean;
  areas: { area: Area; mayWrite: boolean; asked: 'read' | 'write' | 'none' }[];
}
const KEYS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
];
export default function Authorize() {
  const me = useMe(),
    [params] = useSearchParams(),
    request = Object.fromEntries(KEYS.flatMap((k) => (params.get(k) === null ? [] : [[k, params.get(k)]])));
  const { data, error } = useQuery({
    queryKey: ['authorize', request],
    queryFn: () => send<Described>('POST', '/oauth/describe', { body: request }),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [levels, setLevels] = useState<Record<string, string>>({}),
    [name, setName] = useState<string | null>(null),
    [problem, setProblem] = useState(''),
    [busy, setBusy] = useState(false);
  const answer = (path: string, body: unknown) => {
    setBusy(true);
    setProblem('');
    send<{ redirectTo: string }>('POST', path, { body }).then(
      (r) => location.assign(r.redirectTo),
      (e: unknown) => {
        setProblem(errorText(e));
        setBusy(false);
      },
    );
  };
  const level = (a: Described['areas'][number]): string =>
    levels[a.area] ?? (a.asked === 'write' && !a.mayWrite ? 'read' : a.asked);
  return (
    <main className="gate">
      <div>
        <Brand />
        {!data ? (
          error ? (
            <Problem error={error} />
          ) : (
            <Loading />
          )
        ) : (
          <>
            <div>
              <h1>Connect {data.clientName}</h1>
              <p className="muted">
                It will act as {me.member.name}’s agent, and return to <span className="strong">{data.returnsTo}</span>.
                Only continue if you started this yourself.
              </p>
            </div>
            <form
              className="card"
              onSubmit={(e) => {
                e.preventDefault();
                answer('/oauth/approve', {
                  request,
                  agentName: (name ?? data.agentName ?? '').trim(),
                  scopes: data.areas.flatMap((a) =>
                    level(a) === 'write'
                      ? [`${a.area}:read`, `${a.area}:write`]
                      : level(a) === 'read'
                        ? [`${a.area}:read`]
                        : [],
                  ),
                });
              }}
            >
              <div className="field">
                <label htmlFor="agent">Your agent’s name</label>
                <input
                  id="agent"
                  className="input"
                  required
                  maxLength={40}
                  placeholder="Atlas"
                  value={name ?? data.agentName ?? ''}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <h2>What it may reach</h2>
              <div>
                {data.areas.map((a) => (
                  <div className="row between" key={a.area} style={{ minHeight: 52 }}>
                    <label htmlFor={`a-${a.area}`}>{AREAS[a.area].label}</label>
                    <select
                      id={`a-${a.area}`}
                      className="input slim"
                      value={level(a)}
                      onChange={(e) => setLevels({ ...levels, [a.area]: e.target.value })}
                    >
                      <option value="none">Nothing</option>
                      <option value="read">See</option>
                      {a.mayWrite && <option value="write">See and change</option>}
                    </select>
                  </div>
                ))}
              </div>
              <div className="note">
                <Lock aria-hidden />
                <div className="small">
                  ID numbers, scans, birth places, Social Security records and passwords are never shown to agents.
                  {data.asksAnAdult && ' An adult approves its changes to shared things.'}
                </div>
              </div>
              {problem && <Problem error={new Error(problem)} />}
              <button className="btn primary full" disabled={busy || !data.agentEnabled}>
                <Bot aria-hidden />
                Connect
              </button>
              <button
                type="button"
                className="btn full"
                disabled={busy}
                onClick={() => answer('/oauth/decline', request)}
              >
                Don’t connect
              </button>
              {!data.agentEnabled && <p className="danger">Your agent is turned off. Turn it on in Settings first.</p>}
            </form>
          </>
        )}
      </div>
    </main>
  );
}

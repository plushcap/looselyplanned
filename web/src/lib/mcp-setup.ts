/**
 * What a person pastes into an MCP client to connect it with a token. The server's address is the
 * endpoint from the session; the token stands in as a placeholder until there is one to show.
 */
export const TOKEN_PLACEHOLDER = '<token>';
/** The name each client knows the server by. */
export const SERVER_KEY = 'looselyplanned';
/** The bridge Claude Desktop runs, pinned so an update can't change what reads the token. */
export const MCP_REMOTE = 'mcp-remote@0.19.0';
/** The environment variable that keeps the token out of a checked-in .mcp.json. */
export const TOKEN_ENV = 'LOOSELY_PLANNED_TOKEN';

const plainHttp = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
};

/** Claude Code speaks streamable HTTP itself: one command, run once on the computer that connects. */
export const claudeCodeCommand = (url: string, token = TOKEN_PLACEHOLDER): string =>
  `claude mcp add --transport http --scope user ${SERVER_KEY} ${url} \\\n  --header "Authorization: Bearer ${token}"`;

/**
 * Claude Code's .mcp.json, for a project folder: the token comes from the environment, so the file
 * can be shared or committed without it.
 */
export const claudeCodeProjectJson = (url: string): string =>
  JSON.stringify(
    {
      mcpServers: {
        [SERVER_KEY]: { type: 'http', url, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } },
      },
    },
    null,
    2,
  );

/**
 * Claude Desktop loads local servers from claude_desktop_config.json, so the HTTP endpoint is
 * reached through the mcp-remote bridge. The token is in `env`, not the arguments, so other users of
 * the computer can't read it in the process list. A plain-HTTP address on the home network needs
 * the bridge's --allow-http; https or this computer doesn't.
 */
export const claudeDesktopJson = (url: string, token = TOKEN_PLACEHOLDER): string =>
  JSON.stringify(
    {
      mcpServers: {
        [SERVER_KEY]: {
          command: 'npx',
          args: [
            '-y',
            MCP_REMOTE,
            url,
            '--transport',
            'http-only',
            '--no-oauth',
            '--header',
            'Authorization:${AUTH_HEADER}',
            ...(plainHttp(url) ? ['--allow-http'] : []),
          ],
          env: { AUTH_HEADER: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );

/** Any other client that sends a bearer token over streamable HTTP. */
export const otherClient = (url: string, token = TOKEN_PLACEHOLDER): string =>
  `URL:       ${url}\nTransport: Streamable HTTP\nHeader:    Authorization: Bearer ${token}`;

/** How far a client reaches into one area. */
export type Reach = 'none' | 'read' | 'write';
export const reachOf = (scopes: readonly string[], area: string): Reach =>
  scopes.includes(`${area}:write`) ? 'write' : scopes.includes(`${area}:read`) ? 'read' : 'none';
/** The scopes for a choice per area: changing an area includes seeing it. */
export const scopesOf = (levels: Readonly<Record<string, Reach>>): string[] =>
  Object.entries(levels).flatMap(([area, l]) =>
    l === 'write' ? [`${area}:read`, `${area}:write`] : l === 'read' ? [`${area}:read`] : [],
  );

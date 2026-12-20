import { describe, expect, it } from 'vitest';
import {
  claudeCodeCommand,
  claudeCodeProjectJson,
  claudeDesktopJson,
  otherClient,
  reachOf,
  scopesOf,
} from './mcp-setup.ts';

const LAN = 'http://192.168.1.20:8080/mcp',
  TLS = 'https://planner.home.example/mcp';

describe('MCP setup snippets', () => {
  it('gives Claude Code one command with the token as a header', () => {
    expect(claudeCodeCommand(TLS, 'lppat_x')).toBe(
      'claude mcp add --transport http --scope user looselyplanned https://planner.home.example/mcp \\\n  --header "Authorization: Bearer lppat_x"',
    );
    expect(claudeCodeCommand(TLS)).toContain('Bearer <token>');
  });
  it('keeps the token out of a project file', () => {
    const file = JSON.parse(claudeCodeProjectJson(TLS));
    expect(file.mcpServers.looselyplanned).toEqual({
      type: 'http',
      url: TLS,
      headers: { Authorization: 'Bearer ${LOOSELY_PLANNED_TOKEN}' },
    });
  });
  it('runs Claude Desktop through the bridge, with the token in env and plain HTTP allowed only off this computer', () => {
    const lan = JSON.parse(claudeDesktopJson(LAN, 'lppat_x')).mcpServers.looselyplanned;
    expect(lan.command).toBe('npx');
    expect(lan.args).toContain('--allow-http');
    expect(lan.args).toContain('Authorization:${AUTH_HEADER}');
    expect(JSON.stringify(lan.args)).not.toContain('lppat_x');
    expect(lan.env).toEqual({ AUTH_HEADER: 'Bearer lppat_x' });
    expect(JSON.parse(claudeDesktopJson(TLS)).mcpServers.looselyplanned.args).not.toContain('--allow-http');
    expect(JSON.parse(claudeDesktopJson('http://localhost:8080/mcp')).mcpServers.looselyplanned.args).not.toContain(
      '--allow-http',
    );
    expect(JSON.parse(claudeDesktopJson('not a url')).mcpServers.looselyplanned.args).not.toContain('--allow-http');
  });
  it('names the URL, transport and header for any other client', () => {
    expect(otherClient(TLS, 't')).toContain('Authorization: Bearer t');
  });
  it('turns a choice per area into scopes and back', () => {
    const scopes = scopesOf({ tasks: 'write', trips: 'read', family: 'none' });
    expect(scopes).toEqual(['tasks:read', 'tasks:write', 'trips:read']);
    expect(['tasks', 'trips', 'family'].map((a) => reachOf(scopes, a))).toEqual(['write', 'read', 'none']);
  });
});

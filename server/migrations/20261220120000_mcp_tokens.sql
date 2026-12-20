-- Tokens for MCP clients that can't sign in with OAuth: a server on a home network, which a hosted client can't reach and
-- a local one reaches without a public certificate. A person makes one in Settings, choosing the areas and how long it
-- lasts; it is a connection like any other (its agent, its areas, its activity), with a long-lived bearer token stored
-- as a keyed hash beside the OAuth ones. Only an OAuth connection has an OAuth client, and only a token has an end.
ALTER TABLE mcp_clients
  ALTER COLUMN oauth_client_id DROP NOT NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'oauth' CHECK (kind IN ('oauth', 'token')),
  ADD COLUMN expires_at timestamptz,
  ADD CONSTRAINT mcp_clients_kind_shape CHECK (
    CASE kind
      WHEN 'oauth' THEN oauth_client_id IS NOT NULL AND expires_at IS NULL
      ELSE oauth_client_id IS NULL AND expires_at IS NOT NULL
    END);

ALTER TABLE oauth_tokens
  DROP CONSTRAINT oauth_tokens_kind_check,
  ADD CONSTRAINT oauth_tokens_kind_check CHECK (kind IN ('access', 'refresh', 'personal'));

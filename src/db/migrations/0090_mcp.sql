-- Seller MCP server (ADR-044, PR-36…PR-44, T-62). Additive only.
--
-- The store host is its own OAuth authorization server, so every MCP record
-- lives in the tenant store: a client registered on store A does not exist on
-- store B. Nothing here goes to KV (ADR-021). Per-minute and per-month call
-- counters reuse `rate_limits`.
--
-- `stores.mcp_enabled` is the owner's switch, off until the owner turns it on.
-- `stores.mcp_permissions` lists the permissions a client may request and a
-- grant may use. Publishing is left out by default (Q-10).
ALTER TABLE `stores` ADD COLUMN `mcp_enabled` integer DEFAULT 0 NOT NULL;
ALTER TABLE `stores` ADD COLUMN `mcp_permissions` text DEFAULT 'mcp:read,mcp:landing:write,mcp:tracking:write' NOT NULL;

-- A client from dynamic client registration (RFC 7591). `id` is opaque and
-- random, `redirect_uris` a JSON array checked byte for byte at authorize.
CREATE TABLE `mcp_clients` (
  `id` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `redirect_uris` text NOT NULL,
  `created_at` text NOT NULL
);

-- One approved client for one seller user. The user's role is never stored:
-- every call joins `admin_credentials`, so a removed user or a lowered role
-- takes effect on the next call. One live grant per (client, user), and a
-- second consent updates its permissions in place.
CREATE TABLE `mcp_grants` (
  `id` text PRIMARY KEY NOT NULL,
  `client_id` text NOT NULL REFERENCES `mcp_clients` (`id`),
  `username` text NOT NULL,
  `permissions` text NOT NULL,
  `created_at` text NOT NULL,
  `last_used_at` text,
  `revoked_at` text,
  `revoked_by` text
);
CREATE UNIQUE INDEX `mcp_grants_live_client_user_unique` ON `mcp_grants` (`client_id`, `username`) WHERE `revoked_at` IS NULL;
CREATE INDEX `mcp_grants_username_idx` ON `mcp_grants` (`username`);

-- Authorization codes, access tokens and refresh tokens, stored as SHA-256
-- hashes only. A code or refresh token is spent by one UPDATE … WHERE
-- `consumed_at` IS NULL RETURNING, so two concurrent redemptions cannot both
-- succeed (the defect T-60 found in the library). The PKCE challenge,
-- redirect URI and resource are kept on the code row.
CREATE TABLE `mcp_tokens` (
  `token_hash` text PRIMARY KEY NOT NULL,
  `kind` text NOT NULL CHECK (`kind` IN ('code', 'access', 'refresh')),
  `grant_id` text NOT NULL REFERENCES `mcp_grants` (`id`),
  `expires_at` text NOT NULL,
  `created_at` text NOT NULL,
  `consumed_at` text,
  `code_challenge` text,
  `redirect_uri` text,
  `resource` text
);
CREATE INDEX `mcp_tokens_grant_idx` ON `mcp_tokens` (`grant_id`);
CREATE INDEX `mcp_tokens_expires_idx` ON `mcp_tokens` (`expires_at`);

-- One row per tool call, kept 90 days (PR-43). Names and outcomes only, never
-- tool arguments or results.
CREATE TABLE `mcp_audit` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `at` text NOT NULL,
  `grant_id` text NOT NULL,
  `username` text NOT NULL,
  `tool` text NOT NULL,
  `outcome` text NOT NULL
);
CREATE INDEX `mcp_audit_at_idx` ON `mcp_audit` (`at`);

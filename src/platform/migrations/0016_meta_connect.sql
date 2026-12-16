-- Connect Meta with Meta login (PR-49, PR-50, T-81). Additive: two new tables.
--
-- meta_connect_sessions: one attempt, from the store admin's click to the
-- chosen Pixel. Ticket, browser cookie and OAuth state are kept as SHA-256
-- only. `sealed_token` is Meta's token under the tenant's credential key
-- (ADR-040), present only while the seller picks a Pixel. `datasets_json` is
-- the list Meta returned for that token; a choice outside it is refused.
-- Never written to a backup (EPHEMERAL_TABLES).
CREATE TABLE meta_connect_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  return_origin TEXT NOT NULL,
  credential_id INTEGER NOT NULL,
  credential_updated_at TEXT NOT NULL,
  ticket_hash TEXT NOT NULL UNIQUE,
  browser_hash TEXT UNIQUE,
  state_hash TEXT,
  stage TEXT NOT NULL CHECK (stage IN ('ticket', 'confirm', 'meta', 'exchange', 'choose', 'done')),
  sealed_token TEXT,
  token_expires_at TEXT,
  client_business_id TEXT,
  app_scoped_id TEXT,
  datasets_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX meta_connect_sessions_expires ON meta_connect_sessions (expires_at);
--> statement-breakpoint
CREATE INDEX meta_connect_sessions_tenant ON meta_connect_sessions (tenant_id);
--> statement-breakpoint
-- Which store uses which Meta business: revoking at Meta cuts off every store
-- of that business, so a disconnect asks this table first. No token here.
CREATE TABLE meta_connections (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants (id),
  client_business_id TEXT NOT NULL,
  app_scoped_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  connected_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX meta_connections_business ON meta_connections (client_business_id);

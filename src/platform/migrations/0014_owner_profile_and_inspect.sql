-- Personal owner profile fields on tenants (owner-only edit in seller admin;
-- deleted automatically with the tenant row on purge, PRIV-4) and widened
-- handoff_tokens purpose ('inspect') + operator_id for audited platform_owner
-- read-only store admin inspection.
ALTER TABLE tenants ADD COLUMN owner_first_name TEXT;
ALTER TABLE tenants ADD COLUMN owner_last_name TEXT;
ALTER TABLE tenants ADD COLUMN owner_gender TEXT CHECK (owner_gender IS NULL OR owner_gender IN ('male', 'female'));
ALTER TABLE tenants ADD COLUMN owner_birth_place TEXT;
ALTER TABLE tenants ADD COLUMN owner_birth_date TEXT;
ALTER TABLE tenants ADD COLUMN owner_city TEXT;

CREATE TABLE handoff_tokens_new (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'owner_recovery', 'login', 'inspect')),
  host TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  username TEXT,
  credential_id INTEGER,
  credential_updated_at TEXT,
  operator_id TEXT
);
INSERT INTO handoff_tokens_new (
  token_hash, tenant_id, purpose, host, expires_at, used_at, username, credential_id, credential_updated_at
)
  SELECT token_hash, tenant_id, purpose, host, expires_at, used_at, username, credential_id, credential_updated_at
  FROM handoff_tokens;
DROP TABLE handoff_tokens;
ALTER TABLE handoff_tokens_new RENAME TO handoff_tokens;
CREATE INDEX handoff_tokens_expires ON handoff_tokens (expires_at);

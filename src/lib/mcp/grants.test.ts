// T-62 (PR-38): a tool runs only when the store, the user's current role and
// the grant all allow it. Runs against the real tenant migration chain.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { createSqliteD1, type SqliteD1 } from "../../platform/testing/sqlite-d1.ts";
import { splitMigrationStatements } from "../schema-version.ts";
import { authorizeMcpCall, parseMcpPermissions, revokeGrant, upsertGrant, listLiveGrants } from "./grants.ts";

const NOW = "2026-12-09T00:00:00.000Z";
const DIR = new URL("../../db/migrations/", import.meta.url);
const FILES = readdirSync(DIR).filter((name) => name.endsWith(".sql")).sort();

function migrate(db: SqliteD1, files: string[]) {
  for (const name of files) {
    for (const statement of splitMigrationStatements(readFileSync(new URL(name, DIR), "utf8"))) db.sqlite.exec(statement);
  }
}

function tenant(slug: string): SqliteD1 {
  const db = createSqliteD1();
  migrate(db, FILES);
  db.sqlite.exec(`
    INSERT INTO stores (id, name, slug, created_at, mcp_enabled) VALUES (1, '${slug}', '${slug}', '${NOW}', 1);
    INSERT INTO admin_credentials (id, username, password_hash, must_change_password, updated_at, role) VALUES
      (101, 'owner@${slug}.test', 'x', 0, '${NOW}', 'owner'),
      (102, 'ads@${slug}.test', 'x', 0, '${NOW}', 'advertiser'),
      (103, 'cs@${slug}.test', 'x', 0, '${NOW}', 'customer_service');
    INSERT INTO mcp_clients (id, name, redirect_uris, created_at) VALUES ('client-1', 'Claude Code', '["http://127.0.0.1:1/cb"]', '${NOW}');
  `);
  return db;
}

async function grant(db: SqliteD1, username: string, permissions: string[]) {
  const result = await upsertGrant(db, { clientId: "client-1", username, permissions, now: NOW });
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { grantId: string }).grantId;
}

test("the migration adds MCP off, publish not offered, on a store that already has data", () => {
  const db = createSqliteD1();
  migrate(db, FILES.filter((name) => name < "0090"));
  db.sqlite.exec(`INSERT INTO stores (id, name, slug, created_at) VALUES (1, 'Lama', 'lama', '${NOW}')`);
  migrate(db, FILES.filter((name) => name >= "0090"));
  const store = db.sqlite.prepare("SELECT mcp_enabled, mcp_permissions FROM stores").get() as Record<string, unknown>;
  assert.equal(store.mcp_enabled, 0);
  assert.deepEqual(parseMcpPermissions(store.mcp_permissions), ["mcp:read", "mcp:landing:write", "mcp:tracking:write"]);
});

test("permission lists are strict: one unknown entry voids the list", () => {
  assert.deepEqual(parseMcpPermissions("mcp:tracking:write mcp:read"), ["mcp:read", "mcp:tracking:write"]);
  assert.deepEqual(parseMcpPermissions("mcp:read,ops:orders:read_pii"), []);
  assert.deepEqual(parseMcpPermissions(""), []);
  assert.deepEqual(parseMcpPermissions(null), []);
});

test("PR-38 acceptance: an advertiser grant without publish cannot publish, and revoke ends access", async () => {
  const db = tenant("toko-a");
  db.sqlite.exec("UPDATE stores SET mcp_permissions = 'mcp:read,mcp:landing:write,mcp:landing:publish,mcp:tracking:write'");
  const id = await grant(db, "ads@toko-a.test", ["mcp:read", "mcp:landing:write"]);
  db.sqlite.exec(`INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, created_at) VALUES ('h1', 'access', '${id}', '2026-12-09T01:00:00.000Z', '${NOW}')`);

  assert.equal((await authorizeMcpCall(db, id, "mcp:landing:write")).ok, true);
  assert.deepEqual(await authorizeMcpCall(db, id, "mcp:landing:publish"), { ok: false, reason: "permission_missing" });

  assert.equal(await revokeGrant(db, id, "owner@toko-a.test", NOW), true);
  assert.deepEqual(await authorizeMcpCall(db, id, "mcp:read"), { ok: false, reason: "unauthorized" });
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_tokens").get()?.n, 0);
  assert.equal(await revokeGrant(db, id, "owner@toko-a.test", NOW), false);
});

test("customer service may hold read only, at consent and at call time", async () => {
  const db = tenant("toko-a");
  assert.deepEqual(
    await upsertGrant(db, { clientId: "client-1", username: "cs@toko-a.test", permissions: ["mcp:landing:write"], now: NOW }),
    { ok: false, error: "not_offered" },
  );
  const id = await grant(db, "cs@toko-a.test", ["mcp:read"]);
  assert.equal((await authorizeMcpCall(db, id, "mcp:read")).ok, true);
  // A grant row widened behind the API's back still cannot exceed the role.
  db.sqlite.exec(`UPDATE mcp_grants SET permissions = 'mcp:read,mcp:landing:write' WHERE id = '${id}'`);
  assert.deepEqual(await authorizeMcpCall(db, id, "mcp:landing:write"), { ok: false, reason: "role_forbids" });
});

test("a role downgrade and a removed user end access on the next call", async () => {
  const db = tenant("toko-a");
  const ads = await grant(db, "ads@toko-a.test", ["mcp:read", "mcp:landing:write"]);
  const owner = await grant(db, "owner@toko-a.test", ["mcp:read"]);

  db.sqlite.exec("UPDATE admin_credentials SET role = 'customer_service' WHERE username = 'ads@toko-a.test'");
  assert.deepEqual(await authorizeMcpCall(db, ads, "mcp:landing:write"), { ok: false, reason: "role_forbids" });
  const read = await authorizeMcpCall(db, ads, "mcp:read");
  assert.equal(read.ok && read.role, "customer_service");
  assert.deepEqual(read.ok && read.permissions, ["mcp:read"]);

  db.sqlite.exec("DELETE FROM admin_credentials WHERE username = 'owner@toko-a.test'");
  assert.deepEqual(await authorizeMcpCall(db, owner, "mcp:read"), { ok: false, reason: "unauthorized" });
});

test("the store switch and the offered list override every grant", async () => {
  const db = tenant("toko-a");
  db.sqlite.exec("UPDATE stores SET mcp_permissions = 'mcp:read,mcp:landing:write,mcp:landing:publish'");
  const id = await grant(db, "owner@toko-a.test", ["mcp:read", "mcp:landing:publish"]);
  assert.equal((await authorizeMcpCall(db, id, "mcp:landing:publish")).ok, true);

  db.sqlite.exec("UPDATE stores SET mcp_permissions = 'mcp:read,mcp:landing:write'");
  assert.deepEqual(await authorizeMcpCall(db, id, "mcp:landing:publish"), { ok: false, reason: "permission_missing" });
  assert.deepEqual(
    await upsertGrant(db, { clientId: "client-1", username: "owner@toko-a.test", permissions: ["mcp:landing:publish"], now: NOW }),
    { ok: false, error: "not_offered" },
  );

  db.sqlite.exec("UPDATE stores SET mcp_enabled = 0");
  assert.deepEqual(await authorizeMcpCall(db, id, "mcp:read"), { ok: false, reason: "mcp_disabled" });
});

test("a second consent keeps one live grant and replaces its permissions", async () => {
  const db = tenant("toko-a");
  const first = await grant(db, "owner@toko-a.test", ["mcp:read", "mcp:tracking:write"]);
  const second = await grant(db, "owner@toko-a.test", ["mcp:read"]);
  assert.equal(second, first);
  assert.deepEqual(await authorizeMcpCall(db, first, "mcp:tracking:write"), { ok: false, reason: "permission_missing" });
  const live = await listLiveGrants(db);
  assert.equal(live.length, 1);
  assert.equal(live[0]?.client_name, "Claude Code");

  await revokeGrant(db, first, "owner@toko-a.test", NOW);
  const fresh = await grant(db, "owner@toko-a.test", ["mcp:read"]);
  assert.notEqual(fresh, first);
});

test("unknown client and unknown user are refused at consent", async () => {
  const db = tenant("toko-a");
  assert.deepEqual(
    await upsertGrant(db, { clientId: "nope", username: "owner@toko-a.test", permissions: ["mcp:read"], now: NOW }),
    { ok: false, error: "unknown_client" },
  );
  assert.deepEqual(
    await upsertGrant(db, { clientId: "client-1", username: "ghost@toko-a.test", permissions: ["mcp:read"], now: NOW }),
    { ok: false, error: "unknown_user" },
  );
});

test("ISO: a grant of tenant A is unknown in tenant B, even for the same username", async () => {
  const a = tenant("toko-a");
  const b = tenant("toko-b");
  b.sqlite.exec("INSERT INTO admin_credentials (id, username, password_hash, must_change_password, updated_at, role) VALUES (201, 'owner@toko-a.test', 'x', 0, '2026-12-09', 'owner')");
  const id = await grant(a, "owner@toko-a.test", ["mcp:read"]);
  assert.equal((await authorizeMcpCall(a, id, "mcp:read")).ok, true);
  assert.deepEqual(await authorizeMcpCall(b, id, "mcp:read"), { ok: false, reason: "unauthorized" });
});

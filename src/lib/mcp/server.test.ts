// T-63 (PR-36) transport rules and T-69 (PR-43) limits and audit, through the real handler.
import assert from "node:assert/strict";
import test from "node:test";

import { purgeMcpRecords } from "./audit.ts";
import { revokeGrant } from "./grants.ts";
import { MCP_CALLS_PER_MONTH, wibMonthBounds } from "./limits.ts";
import { handleMcpRequest, MCP_TOOLS } from "./server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW, rpc } from "./testing.ts";

const A = hostOf("toko-a");

function handlerFor(db: ReturnType<typeof mcpTenant>, slug = "toko-a", nowMs = NOW) {
  return (request: Request) => handleMcpRequest({ locals: localsFor(db, slug), db, request, nowMs });
}

test("initialize then tools/list with a valid token (2025-06-18 and 2026-07-28)", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const handle = handlerFor(db);
  const init = await rpc(handle, A, access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "0.174.0" } });
  assert.equal(init.status, 200);
  assert.equal(init.message.result.protocolVersion, "2025-06-18");
  const list = await rpc(handle, A, access, "tools/list");
  assert.deepEqual(list.message.result.tools.map((tool: { name: string }) => tool.name).sort(), MCP_TOOLS.map((tool) => tool.name).sort());
  assert.equal(list.response.headers.get("cache-control"), "no-store");

  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.339" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const modern = await rpc(handle, A, access, "tools/list", { _meta: meta }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
  assert.equal(modern.status, 200);
  assert.ok(modern.message.result.tools.length > 0);
  // The 2026-07-28 revision without its required envelope header is refused.
  const bare = await rpc(handle, A, access, "tools/list", { _meta: meta }, { "mcp-protocol-version": "2026-07-28" });
  assert.equal(bare.status, 400);
});

test("transport: GET/DELETE 405, a foreign Origin 403 before any tool runs, switch off 403", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const handle = handlerFor(db);
  for (const method of ["GET", "DELETE"]) {
    const response = await handle(new Request(`${A}/api/mcp`, { method, headers: { authorization: `Bearer ${access}` } }));
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  }
  const evil = await rpc(handle, A, access, "tools/call", { name: "store_get_overview", arguments: {} }, { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_audit").get()?.n, 0, "no tool ran");
  const same = await rpc(handle, A, access, "tools/list", {}, { origin: A });
  assert.equal(same.status, 200);

  db.sqlite.exec("UPDATE stores SET mcp_enabled = 0");
  assert.equal((await rpc(handle, A, access, "tools/list")).status, 403);
});

test("PR-38 acceptance end to end: publish refused without permission, revoke → 401", async () => {
  const db = mcpTenant("toko-a", { publishOffered: true });
  const { access } = await connect(db, "toko-a", "ads@toko-a.test", "advertiser", ["mcp:read", "mcp:landing:write"]);
  const handle = handlerFor(db);
  const draft = await callTool(handle, A, access, "landing_pages_create_draft", { slug: "promo-madu", title: "Promo Madu", product_id: "10001" });
  assert.equal(draft.isError, false, draft.text);
  const publish = await callTool(handle, A, access, "landing_pages_publish", { id: draft.json.id });
  assert.equal(publish.isError, true);
  assert.match(publish.text, /mcp:landing:publish/);
  assert.equal(db.sqlite.prepare("SELECT is_active FROM landing_pages WHERE id = ?").get(draft.json.id)?.is_active, 0, "page stays draft");

  const grant = db.sqlite.prepare("SELECT id FROM mcp_grants").get() as { id: string };
  await revokeGrant(db, grant.id, "owner@toko-a.test", new Date(NOW).toISOString());
  assert.equal((await rpc(handle, A, access, "tools/list")).status, 401);
});

test("a role downgrade answers a permission error on the next call; a removed user gets 401", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "ads@toko-a.test", "advertiser", ["mcp:read", "mcp:landing:write"]);
  const handle = handlerFor(db);
  db.sqlite.exec("UPDATE admin_credentials SET role = 'customer_service' WHERE username = 'ads@toko-a.test'");
  const refused = await callTool(handle, A, access, "landing_pages_create_draft", { slug: "x-page", title: "X", product_id: "10001" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Peran Anda/);
  db.sqlite.exec("DELETE FROM admin_credentials WHERE username = 'ads@toko-a.test'");
  assert.equal((await rpc(handle, A, access, "tools/list")).status, 401);
});

test("T-69: the 61st call in a minute is refused with its reset time and writes nothing", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const handle = handlerFor(db);
  for (let index = 0; index < 60; index += 1) {
    const ok = await callTool(handle, A, access, "landing_pages_section_guide");
    assert.equal(ok.isError, false, `call ${index + 1}`);
  }
  const rows = () => Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_audit").get()?.n);
  assert.equal(rows(), 60, "one audit row per call");
  const refused = await callTool(handle, A, access, "landing_pages_section_guide");
  assert.equal(refused.isError, true);
  assert.match(refused.text, /60 per menit.*\d{4}-\d{2}-\d{2}T/);
  assert.equal(rows(), 60, "the refused call wrote nothing");
});

test("T-69: monthly quota (WIB) refuses until the month turns", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const { start, next } = wibMonthBounds(NOW);
  assert.equal(new Date(start).toISOString(), "2026-11-30T17:00:00.000Z", "1 Dec 00:00 WIB");
  assert.equal(new Date(next).toISOString(), "2026-12-31T17:00:00.000Z");
  const insert = db.sqlite.prepare("INSERT INTO mcp_audit (at, grant_id, username, tool, outcome) VALUES (?, 'g', 'u', 't', 'ok')");
  db.sqlite.exec("BEGIN");
  for (let index = 0; index < MCP_CALLS_PER_MONTH; index += 1) insert.run(new Date(start + index).toISOString());
  db.sqlite.exec("COMMIT");
  const refused = await callTool(handlerFor(db), A, access, "landing_pages_section_guide");
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Kuota bulan ini.*2026-12-31T17:00:00\.000Z/);
  // A row from before the WIB month does not count: 30 Nov 23:59 WIB is last month.
  db.sqlite.exec(`UPDATE mcp_audit SET at = '2026-11-30T16:59:59.000Z' WHERE id = (SELECT MIN(id) FROM mcp_audit)`);
  const allowed = await callTool(handlerFor(db), A, access, "landing_pages_section_guide");
  assert.equal(allowed.isError, false);
});

test("T-69: the hourly purge drops audit rows past 90 days, expired tokens and unused clients", async () => {
  const db = mcpTenant("toko-a");
  await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  db.sqlite.exec(`
    INSERT INTO mcp_audit (at, grant_id, username, tool, outcome) VALUES ('2026-09-10T00:00:00.000Z', 'g', 'u', 'old', 'ok'), ('2026-09-12T04:00:00.000Z', 'g', 'u', 'kept', 'ok');
    INSERT INTO mcp_clients (id, name, redirect_uris, created_at) VALUES ('orphan', 'x', '[]', '2026-12-01T00:00:00.000Z');
  `);
  // 11 Dec minus 90 days is 12 Sep 03:00 UTC.
  await purgeMcpRecords(db, new Date(NOW + 2 * 24 * 60 * 60 * 1000));
  assert.deepEqual(db.sqlite.prepare("SELECT tool FROM mcp_audit").all().map((row: any) => row.tool), ["kept"]);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_clients WHERE id = 'orphan'").get()?.n, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_clients").get()?.n, 1, "a client with a grant stays");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_tokens WHERE kind = 'access'").get()?.n, 0, "expired access token gone");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_tokens WHERE kind = 'refresh'").get()?.n, 1, "30-day refresh token kept");
});

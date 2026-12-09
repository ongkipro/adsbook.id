// T-66 (PR-42) admin MCP tab API and T-70 (PR-44) personal token, through the real route.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { validateHeadlessApiKey } from "../headless-api.ts";
import { verifyAccessToken } from "./oauth.ts";
import { handleMcpRequest } from "./server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW, rpc } from "./testing.ts";

const extensionResolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || /\.[a-z0-9]+$/i.test(specifier)) throw error;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});
const route = await import("../../pages/api/admin/settings/mcp.ts");
extensionResolver.deregister();

const A = hostOf("toko-a");
type Db = ReturnType<typeof mcpTenant>;

function context(db: Db, role: string, username: string, body?: unknown) {
  const locals = { ...localsFor(db, "toko-a"), admin: { username, role, mustChangePassword: false } } as unknown as App.Locals;
  const request = new Request(`${A}/api/admin/settings/mcp`, body === undefined ? {} : { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { locals, request, url: new URL(request.url) } as never;
}
const get = async (db: Db, role = "owner", username = "owner@toko-a.test") => (await (await route.GET(context(db, role, username))).json()) as any;
const put = async (db: Db, body: unknown, role = "owner", username = "owner@toko-a.test") => {
  const response = await route.PUT(context(db, role, username, body));
  return { status: response.status, body: (await response.json()) as any };
};

test("GET shows the URL, usage, grants with current role, audit; never a token", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "ads@toko-a.test", "advertiser", ["mcp:read", "mcp:landing:write"]);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: NOW });
  await callTool(handle, A, access, "store_get_overview");
  const view = await get(db);
  assert.equal(view.data.server_url, `${A}/api/mcp`);
  assert.equal(view.data.can_manage, true);
  assert.equal(view.data.usage.limit, 5000);
  assert.equal(view.data.grants[0].role, "advertiser");
  assert.deepEqual(view.data.grants[0].permissions, ["mcp:read", "mcp:landing:write"]);
  assert.ok(view.data.grants[0].last_used_at, "last used is stamped by a call");
  assert.equal(view.data.audit[0].tool, "store_get_overview");
  assert.equal(JSON.stringify(view).includes(access), false);
  assert.equal((await get(db, "admin", "x@toko-a.test")).data.can_manage, false);
});

test("only the owner switches MCP and the offered permissions; read is always offered", async () => {
  const db = mcpTenant("toko-a");
  assert.equal((await put(db, { action: "set-enabled", enabled: false }, "admin", "x@toko-a.test")).status, 403);
  assert.equal((await put(db, { action: "set-enabled", enabled: false })).status, 200);
  assert.equal(db.sqlite.prepare("SELECT mcp_enabled FROM stores").get()?.mcp_enabled, 0);
  const saved = await put(db, { action: "set-permissions", permissions: ["mcp:landing:publish"] });
  assert.deepEqual(saved.body.data.offered, ["mcp:read", "mcp:landing:publish"]);
  assert.equal((await put(db, { action: "set-permissions", permissions: ["ops:orders:read_pii"] })).status, 400);
});

test("Revoke: the client disappears and its next call gets 401; an admin may revoke only their own", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "ads@toko-a.test", "advertiser", ["mcp:read"]);
  const grantId = (await get(db)).data.grants[0].id;
  assert.equal((await put(db, { action: "revoke", grant_id: grantId }, "admin", "other@toko-a.test")).status, 403);
  assert.equal((await put(db, { action: "revoke", grant_id: grantId })).status, 200);
  assert.equal((await get(db)).data.grants.length, 0);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: NOW });
  assert.equal((await rpc(handle, A, access, "tools/list")).status, 401);
});

test("T-70: a personal token is MCP-only, shown once, stored hashed, limited by its permissions", async () => {
  const db = mcpTenant("toko-a");
  assert.equal((await put(db, { action: "create-token", name: "CI", permissions: ["mcp:read"] }, "admin", "x@toko-a.test")).status, 403);
  const created = await put(db, { action: "create-token", name: "CI", permissions: ["mcp:read"] });
  assert.equal(created.status, 201);
  const token: string = created.body.data.token;
  assert.match(token, /^mcppt_/);
  const stored = JSON.stringify(db.sqlite.prepare("SELECT * FROM mcp_tokens").all());
  assert.equal(stored.includes(token), false, "only the hash is stored");
  assert.equal(JSON.stringify(await get(db)).includes(token), false, "never shown again");

  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: Date.now() });
  const read = await callTool(handle, A, token, "store_get_overview");
  assert.equal(read.isError, false, read.text);
  const write = await callTool(handle, A, token, "landing_pages_create_draft", { slug: "ci-page", title: "x", product_id: "10001" });
  assert.equal(write.isError, true, "PR-44 acceptance: a read-only token cannot write");

  // Not a headless/ops key: the API-key check refuses it.
  const headless = new Request(`${A}/api/v1/catalog`, { headers: { authorization: `Bearer ${token}` } });
  const auth = await validateHeadlessApiKey(headless, localsFor(db, "toko-a"), {}, "catalog.list", "catalog:read");
  assert.equal(auth.allowed, false);
  assert.equal((auth as { errorResponse: Response }).errorResponse.status, 401);
});

test("T-70: a headless/ops API key is refused at /api/mcp", async () => {
  const db = mcpTenant("toko-a");
  const secret = "adsbook_live_" + "k".repeat(43);
  const request = new Request(`${A}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  assert.equal(await verifyAccessToken(db, request, A, NOW), null);
});

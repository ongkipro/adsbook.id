// The demo store serves MCP read-only (Paduka 2026-12-09, "B"): AI clients can sign in
// and read, nothing they do changes the store or reaches a provider (PR-26).
import assert from "node:assert/strict";
import test from "node:test";

import { demoRefusal } from "../../platform/demo.ts";
import { handleAuthorize } from "./consent.ts";
import { readMcpSettings } from "./grants.ts";
import { registerClient } from "./oauth.ts";
import { handleMcpRequest } from "./server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW, REDIRECT, rpc } from "./testing.ts";

const D = hostOf("demo");
const demoLocals = (db: ReturnType<typeof mcpTenant>) => {
  const locals = localsFor(db, "demo") as unknown as { tenantContext: Record<string, unknown> };
  locals.tenantContext.isDemo = true;
  return locals as unknown as App.Locals;
};

test("demo gate lets the MCP sign-in and endpoint through, and still refuses every other write", () => {
  for (const path of ["/oauth/register", "/oauth/authorize", "/oauth/token", "/oauth/revoke", "/api/mcp"]) {
    assert.equal(demoRefusal(path, "POST"), null, path);
  }
  for (const [path, method] of [["/api/admin/settings/mcp", "PUT"], ["/api/submit-order", "POST"], ["/api/admin/settings", "PUT"], ["/api/mcp/x", "POST"]] as const) {
    assert.equal(demoRefusal(path, method)?.status, 403, path);
  }
});

test("demo: MCP is on with read only, even though its row says off; consent offers read alone", async () => {
  const db = mcpTenant("demo", { publishOffered: true });
  db.sqlite.exec("UPDATE stores SET mcp_enabled = 0");
  assert.deepEqual(await readMcpSettings(db, true), { enabled: true, offered: ["mcp:read"] });
  const { client_id } = (await (await registerClient(db, { client_name: "Claude Code", redirect_uris: [REDIRECT] }, NOW)).json()) as { client_id: string };
  const view = (await handleAuthorize({
    db,
    request: new Request(`${D}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: "a".repeat(43), code_challenge_method: "S256" })}`),
    session: { username: "owner@demo.test", role: "owner", mustChangePassword: false },
    settings: await readMcpSettings(db, true),
    storeName: "Demo",
    nowMs: NOW,
  })) as { options: Array<{ permission: string }> };
  assert.deepEqual(view.options.map((option) => option.permission), ["mcp:read"]);
});

test("demo: read tools answer, write tools are refused even for a grant that asked for them, no outbound request", async () => {
  const db = mcpTenant("demo", { publishOffered: true });
  db.sqlite.exec("UPDATE stores SET mcp_enabled = 0");
  // A grant stored with write permissions (as if consented elsewhere) still gets read only.
  const { access } = await connect(db, "demo", "owner@demo.test", "owner", ["mcp:read"], true);
  db.sqlite.exec(`UPDATE mcp_grants SET permissions = 'mcp:read,mcp:landing:write,mcp:landing:publish,mcp:tracking:write'`);
  const handle = (request: Request) => handleMcpRequest({ locals: demoLocals(db), db, request, nowMs: NOW });
  const realFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = (async () => {
    outbound += 1;
    throw new Error("no outbound request from the demo");
  }) as typeof fetch;
  try {
    assert.equal((await rpc(handle, D, access, "tools/list")).status, 200);
    assert.equal((await callTool(handle, D, access, "store_get_overview")).isError, false);
    assert.equal((await callTool(handle, D, access, "products_list")).isError, false);
    for (const [name, args] of [
      ["landing_pages_create_draft", { slug: "demo-x", title: "x", product_id: "10001" }],
      ["tracking_send_test_event", { test_event_code: "TEST12345" }],
      ["media_upload_image", { filename: "a.webp", data_base64: "AAAA" }],
    ] as const) {
      const refused = await callTool(handle, D, access, name, args);
      assert.equal(refused.isError, true, name);
    }
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM landing_pages WHERE slug = 'demo-x'").get()?.n, 0);
    assert.equal(outbound, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  // An ordinary store with the same row stays off.
  const plain = (request: Request) => handleMcpRequest({ locals: localsFor(db, "demo"), db, request, nowMs: NOW });
  assert.equal((await rpc(plain, D, access, "tools/list")).status, 403);
});

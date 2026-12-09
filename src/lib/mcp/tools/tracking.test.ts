// T-68 (PR-41): Meta tracking tools go through the admin's own logic, and the token never leaves.
import assert from "node:assert/strict";
import test from "node:test";

import { handleMcpRequest } from "../server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW } from "../testing.ts";

const A = hostOf("toko-a");
const TOKEN = "EAAB-secret-capi-token-toko-a";

function mockGraph(answer: (url: string, body: string) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; body: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, body });
    const reply = answer(url, body);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

async function setup(permissions = ["mcp:read", "mcp:tracking:write"]) {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "ads@toko-a.test", "advertiser", permissions);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: NOW });
  return { db, call: (name: string, args: Record<string, unknown> = {}) => callTool(handle, A, access, name, args) };
}

test("pixel ID: same validation as save-meta, Meta's identity check, the token untouched", async () => {
  const { db, call } = await setup();
  const graph = mockGraph((url) => (url.includes("/999888777") ? { status: 200, body: { id: "999888777", name: "Toko A BM" } } : { status: 200, body: { id: "555444333", name: "Pixel Toko A", code: "<script>" } }));
  try {
    assert.match((await call("tracking_set_meta_pixel", { pixel_id: "12ab" })).text, /5–25 digit/);
    const saved = await call("tracking_set_meta_pixel", { pixel_id: "555444333" });
    assert.equal(saved.isError, false, saved.text);
    const row = db.sqlite.prepare("SELECT meta_pixel_id, meta_capi_token FROM stores").get() as Record<string, string>;
    assert.equal(row.meta_pixel_id, "555444333");
    assert.equal(row.meta_capi_token, TOKEN, "the token is not changed by MCP");
    assert.ok(graph.calls.length >= 1, "Meta was asked what the ID is");
  } finally {
    graph.restore();
  }
});

test("test event goes through the existing CAPI path with the test code; nothing echoes the token", async () => {
  const { call } = await setup();
  const logged: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  const graph = mockGraph(() => ({ status: 200, body: { events_received: 1, fbtrace_id: "AbC" } }));
  try {
    assert.match((await call("tracking_send_test_event", { test_event_code: "nope" })).text, /TEST diikuti/);
    const sent = await call("tracking_send_test_event", { test_event_code: "test12345" });
    assert.equal(sent.isError, false, sent.text);
    assert.equal(sent.json.accepted, true);
    const event = graph.calls.find((entry) => entry.url.includes("/1234567890/events"));
    assert.ok(event, "sent to the store's pixel");
    assert.match(event!.body, /"test_event_code":"TEST12345"/);
    const status = await call("tracking_get_status");
    const requeue = await call("tracking_requeue_capi");
    for (const text of [sent.text, status.text, requeue.text, ...logged]) assert.equal(text.includes(TOKEN), false);
  } finally {
    graph.restore();
    console.error = originalError;
    console.log = originalLog;
  }
});

test("a Meta refusal is reported as Meta's answer, not a crash", async () => {
  const { call } = await setup();
  const graph = mockGraph(() => ({ status: 400, body: { error: { message: "Invalid OAuth access token", code: 190, fbtrace_id: "x" } } }));
  try {
    const sent = await call("tracking_send_test_event", { test_event_code: "TEST999" });
    assert.equal(sent.isError, false);
    assert.equal(sent.json.accepted, false);
    assert.ok(sent.json.message.length > 0);
  } finally {
    graph.restore();
  }
});

test("without mcp:tracking:write the write tools are refused", async () => {
  const { call } = await setup(["mcp:read"]);
  assert.match((await call("tracking_set_meta_pixel", { pixel_id: "555444333" })).text, /mcp:tracking:write/);
});

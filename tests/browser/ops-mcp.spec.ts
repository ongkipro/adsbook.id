// A0 (product knowledge §14): an AI client reaches one store's orders through
// the read-only MCP door on the real Worker (workerd, tenant Durable Object),
// with an owner-issued ops key, and the owner reads how in Panduan.
import { expect, test } from "@playwright/test";
import { origin, owner, TENANTS } from "./tenants.ts";

const store = TENANTS[0];

test("an ops key opens the MCP door to this store's orders only, read-only", async ({ page, playwright }) => {
  const creds = owner(store.slug);
  await page.goto(`${origin(store.slug)}/hello`);
  await page.getByLabel("Email atau username").fill(creds.username);
  await page.getByLabel("Password", { exact: true }).fill(creds.password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);

  const secret = await page.evaluate(async () => {
    const response = await fetch("/api/admin/settings/developer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Asisten AI", scopes: ["ops:orders:read"] }),
    });
    const body = (await response.json()) as { data?: { secret?: string } };
    return body.data?.secret ?? "";
  });
  expect(secret).toMatch(/^adsbook_live_/);

  // A server-side client: no browser, no Origin header.
  const client = await playwright.request.newContext();
  const rpc = (base: string, body: unknown, key = secret) =>
    client.post(`${base}/api/ops/v1/mcp`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      data: body,
    });

  const init = await rpc(origin(store.slug), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "spec", version: "1" } } });
  expect(init.status()).toBe(200);
  expect((await init.json()).result.serverInfo.name).toBe("adsbook-ops");

  const tools = await (await rpc(origin(store.slug), { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["list_orders", "get_order"]);

  const listed = await (await rpc(origin(store.slug), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_orders", arguments: { kind: "all" } } })).json();
  expect(listed.result.isError).toBe(false);
  expect(listed.result.structuredContent.orders.length).toBeGreaterThan(0);

  // The same key is nobody at the other store.
  expect((await rpc(origin(TENANTS[1].slug), { jsonrpc: "2.0", id: 4, method: "tools/list" })).status()).toBe(401);
  // A browser page on another origin is refused.
  const foreign = await client.post(`${origin(store.slug)}/api/ops/v1/mcp`, {
    headers: { authorization: `Bearer ${secret}`, origin: "https://evil.example" },
    data: { jsonrpc: "2.0", id: 5, method: "ping" },
  });
  expect(foreign.status()).toBe(403);
  await client.dispose();

  await page.goto(`${origin(store.slug)}/admin/docs/ops-api`);
  await expect(page.getByRole("heading", { name: "Asisten AI (MCP)" })).toBeVisible();
  await expect(page.getByText("claude mcp add --transport http adsbook")).toBeVisible();
});
